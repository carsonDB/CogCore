import { z } from 'zod'

import type { AgentConfig } from './agent.js'
import type { AgentSkillDraft, AgentSkillItem, AgentSkillMode } from './agentSkillStore.js'
import { searchAgentSkills } from './agentSkillStore.js'
import {
	buildSkillDistillPrompt,
	type AgentSkillDistillInput,
	type DistilledSkillResponse,
	distilledSkillSchema,
	normalizeDistilledSkillItem,
} from './agentSkillDistill.js'
import { WorkerAgent } from './workerAgent.js'

export type AgentSkillLoadInput = {
	instruction: string
	entryPoint?: string
	mode?: AgentSkillMode
	preferredAgentType?: string
	includeAgentTypes?: string[]
	limit?: number
}

const skillAgentReturnSchema = z.object({
	items: distilledSkillSchema.shape.items.optional(),
	points: z.array(z.string().trim().min(1)).max(6).optional(),
	summary: z.string().trim().optional(),
}).passthrough()

type SkillAgentReturnValue = z.infer<typeof skillAgentReturnSchema>

const SKILL_AGENT_SYSTEM_PROMPT = [
	'You are SkillAgent, a strict helper for reusable agent skills.',
	'For distill tasks, return compact query/skill pairs and zero items when there is no reusable skill.',
	'For load tasks, split hybrid questions into atomic search points or summarize only the supplied candidate skills.',
	'Keep summaries concise, factual, and directly usable as initial context.',
].join('\n')

function normalizeText(value: unknown): string {
	return String(value ?? '').trim()
}

function uniqueTexts(values: unknown[], limit: number): string[] {
	const out: string[] = []
	const seen = new Set<string>()
	for (const value of values) {
		const text = normalizeText(value).replace(/\s+/g, ' ')
		if (!text) continue
		const key = text.toLowerCase()
		if (seen.has(key)) continue
		seen.add(key)
		out.push(text)
		if (out.length >= limit) break
	}
	return out
}

function buildSkillPointPrompt(instruction: string): string {
	return [
		'Split this request into atomic semantic search keys for loading learned skills.',
		'Return 1-6 short points. Keep exact API names, object names, modes, or error phrases when present.',
		'If the request is already atomic, return one point.',
		`Request:\n${instruction}`,
	].join('\n\n')
}

function buildSkillSummaryPrompt(args: {
	instruction: string
	points: string[]
	candidates: AgentSkillItem[]
}): string {
	return [
		'Summarize the candidate learned skills that are relevant to the current request.',
		'Return only a concise summary string. Preserve exact paths, API names, commands, and constraints.',
		'Ignore candidates that do not help the request.',
		'Use this format when at least one candidate is useful:',
		'Learned shortcuts from successful prior runs. Prefer these when the current request matches:',
		'- ...',
		'Return an empty summary if no candidate is useful.',
		`Request:\n${args.instruction}`,
		`Search points:\n${args.points.map((point) => `- ${point}`).join('\n')}`,
		`Candidate skills:\n${JSON.stringify(args.candidates.map((item) => ({
			id: item.id,
			agentType: item.agentType,
			entryPoint: item.entryPoint,
			mode: item.mode,
			query: item.query,
			skill: item.skill,
		})), null, 2)}`,
	].join('\n\n')
}

export class SkillAgent extends WorkerAgent {
	constructor(args: Pick<AgentConfig, 'cog' | 'session' | 'llm'> = {}) {
		super({
			llm: args.llm ?? args.cog?.llm('text'),
			cog: args.cog,
			session: args.session,
			systemPrompt: SKILL_AGENT_SYSTEM_PROMPT,
			persistence: false,
			media: false,
			debug: false,
		})
		this.onReturn({
			parameters: skillAgentReturnSchema,
			callback: (response) => ({
				accepted: true,
				forUser: 'Skills processed.',
				forAI: { ok: true, kind: 'return', response },
			}),
		})
	}

	async distill(args: AgentSkillDistillInput): Promise<AgentSkillDraft[]> {
		this.clear()
		await this.sendInstruction(buildSkillDistillPrompt(args))
		const response = this.getReturnedValue<DistilledSkillResponse>()
		const items = Array.isArray(response?.items) ? response.items : []
		return items.map((item) => normalizeDistilledSkillItem(args, item))
	}

	async load(args: AgentSkillLoadInput): Promise<string | undefined> {
		const instruction = normalizeText(args.instruction)
		if (!instruction) return undefined

		const points = await this.loadSearchPoints(instruction)
		const candidates = await this.loadCandidates({ ...args, instruction, points })
		if (candidates.length === 0) return undefined

		return await this.summarizeCandidates({ instruction, points, candidates })
	}

	private async loadSearchPoints(instruction: string): Promise<string[]> {
		try {
			this.clear()
			await this.sendInstruction(buildSkillPointPrompt(instruction))
			const response = this.getReturnedValue<SkillAgentReturnValue>()
			const points = uniqueTexts(response?.points ?? [], 6)
			return points.length > 0 ? points : [instruction]
		} catch {
			return [instruction]
		}
	}

	private async loadCandidates(args: AgentSkillLoadInput & { points: string[] }): Promise<AgentSkillItem[]> {
		const limit = Math.max(1, Math.min(8, Math.floor(Number(args.limit ?? 4))))
		const byId = new Map<string, AgentSkillItem>()
		for (const point of args.points) {
			const matches = await searchAgentSkills({
				query: point,
				entryPoint: args.entryPoint,
				mode: args.mode,
				preferredAgentType: args.preferredAgentType,
				includeAgentTypes: args.includeAgentTypes,
				limit,
				cog: this.cog,
			})
			for (const item of matches) {
				if (!byId.has(item.id)) byId.set(item.id, item)
			}
		}
		return [...byId.values()]
			.sort((left, right) => right.updatedAt - left.updatedAt)
			.slice(0, limit)
	}

	private async summarizeCandidates(args: {
		instruction: string
		points: string[]
		candidates: AgentSkillItem[]
	}): Promise<string | undefined> {
		try {
			this.clear()
			await this.sendInstruction(buildSkillSummaryPrompt(args))
			const response = this.getReturnedValue<SkillAgentReturnValue>()
			const summary = normalizeText(response?.summary)
			return summary || this.formatCandidateFallback(args.candidates)
		} catch {
			return this.formatCandidateFallback(args.candidates)
		}
	}

	private formatCandidateFallback(candidates: AgentSkillItem[]): string | undefined {
		const lines = candidates.map((item) => `- When the request is like "${item.query}": ${item.skill}`)
		return lines.length > 0
			? ['Learned shortcuts from successful prior runs. Prefer these when the current request matches:', ...lines].join('\n')
			: undefined
	}
}

export class DistillAgent extends SkillAgent {}
