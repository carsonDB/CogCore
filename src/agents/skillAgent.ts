import { z } from 'zod'

import type { AgentConfig } from './agent.js'
import type { AgentSkillDraft, AgentSkillItem, AgentSkillMode, AgentSkillMutation } from './agentSkillStore.js'
import { searchAgentSkills } from './agentSkillStore.js'
import {
	buildSkillDistillPrompt,
	type AgentSkillDistillInput,
	type DistilledSkillResponse,
	distilledSkillSchema,
	normalizeDistilledSkillItem,
	normalizeDistilledSkillMutation,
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
}).passthrough()

type SkillAgentReturnValue = z.infer<typeof skillAgentReturnSchema>

const SKILL_AGENT_SYSTEM_PROMPT = [
	'You are SkillAgent, a strict helper for reusable agent skills.',
	'For distill tasks, return compact skill mutations and zero items when there is no reusable store change.',
	'For load tasks, call search_skill with one or more atomic semantic queries, then return a concise summary string.',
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

function buildSkillLoadPrompt(args: {
	instruction: string
	limit: number
}): string {
	return [
		'Load reusable learned skills for this request.',
		'First call search_skill with 1-6 short queries. Split hybrid requests into separate semantic queries.',
		'Keep exact API names, object names, modes, paths, commands, and error phrases when present.',
		`Each query returns up to ${args.limit} related stored skills.`,
		'Then return only a concise summary string. Ignore candidates that do not help the request.',
		'Use this format when at least one candidate is useful, and return an empty string if none are useful:',
		'Learned shortcuts from successful prior runs. Prefer these when the current request matches:',
		'- ...',
		`Request:\n${args.instruction}`,
	].join('\n\n')
}

export class SkillAgent extends WorkerAgent {
	#loadContext?: {
		entryPoint?: string
		mode?: AgentSkillMode
		preferredAgentType?: string
		includeAgentTypes?: string[]
		limit: number
	}

	constructor(args: Pick<AgentConfig, 'cog' | 'session' | 'llm'> = {}) {
		super({
			llm: args.llm ?? args.cog?.llm('text'),
			cog: args.cog,
			session: args.session,
			systemPrompt: SKILL_AGENT_SYSTEM_PROMPT,
			persistence: false,
			media: false,
			debug: true,
		})
		this.onReturn({
			parameters: z.union([z.string().trim(), skillAgentReturnSchema]),
			callback: (response) => ({
				accepted: true,
				forUser: 'Skills processed.',
				forAI: { ok: true, kind: 'return', response },
			}),
		})
		this.addTool({
			name: 'search_skill',
			description: 'Search stored learned skills with one or more semantic queries and return related candidate items.',
			parameters: z.object({
				queries: z.array(z.string().trim().min(1)).min(1).max(6),
			}).strict(),
			callback: async ({ queries }) => {
				const candidates = await this.searchSkillQueries(queries)
				return {
					forUser: candidates.length > 0
						? `Found ${candidates.length} learned skill candidate${candidates.length === 1 ? '' : 's'}.`
						: 'No learned skill candidates found.',
					forAI: {
						items: candidates.map((item) => ({
							id: item.id,
							agentType: item.agentType,
							entryPoint: item.entryPoint,
							mode: item.mode,
							query: item.query,
							skill: item.skill,
						})),
					},
				}
			},
		})
	}

	async distill(args: AgentSkillDistillInput): Promise<AgentSkillDraft[]> {
		this.clear()
		await this.sendInstruction(buildSkillDistillPrompt(args))
		const response = this.getReturnedValue<DistilledSkillResponse>()
		const items = Array.isArray(response?.items) ? response.items : []
		return items.map((item) => normalizeDistilledSkillItem(args, item))
	}

	async distillMutations(args: AgentSkillDistillInput): Promise<AgentSkillMutation[]> {
		this.clear()
		await this.sendInstruction(buildSkillDistillPrompt(args))
		const response = this.getReturnedValue<DistilledSkillResponse>()
		const items = Array.isArray(response?.items) ? response.items : []
		return items
			.map((item) => normalizeDistilledSkillMutation(args, item))
			.filter((item): item is AgentSkillMutation => !!item)
	}

	async load(args: AgentSkillLoadInput): Promise<string | undefined> {
		const instruction = normalizeText(args.instruction)
		if (!instruction) return undefined

		const limit = Math.max(1, Math.min(8, Math.floor(Number(args.limit ?? 4))))
		this.#loadContext = {
			entryPoint: args.entryPoint,
			mode: args.mode,
			preferredAgentType: args.preferredAgentType,
			includeAgentTypes: args.includeAgentTypes,
			limit,
		}
		if (!this.hasModelRuntime()) {
			const candidates = await this.searchSkillQueries([instruction])
			this.#loadContext = undefined
			return this.formatCandidateFallback(candidates)
		}
		try {
			this.clear()
			this.#loadContext = {
				entryPoint: args.entryPoint,
				mode: args.mode,
				preferredAgentType: args.preferredAgentType,
				includeAgentTypes: args.includeAgentTypes,
				limit,
			}
			await this.sendInstruction(buildSkillLoadPrompt({ instruction, limit }))
			const summary = normalizeText(this.getReturnedValue<unknown>())
			return summary || undefined
		} catch {
			const candidates = await this.searchSkillQueries([instruction])
			return this.formatCandidateFallback(candidates)
		} finally {
			this.#loadContext = undefined
		}
	}

	private hasModelRuntime(): boolean {
		if (this.cog) return true
		const transport = this.llm.transportConfig
		return !!transport?.baseUrl || (Array.isArray(transport?.llms) && transport.llms.length > 0)
	}

	private async searchSkillQueries(queries: unknown): Promise<AgentSkillItem[]> {
		const points = uniqueTexts(Array.isArray(queries) ? queries : [], 6)
		if (points.length === 0) return []
		const context = this.#loadContext
		const limit = context?.limit ?? 4
		const byId = new Map<string, AgentSkillItem>()
		for (const point of points) {
			const matches = await searchAgentSkills({
				query: point,
				entryPoint: context?.entryPoint,
				mode: context?.mode,
				preferredAgentType: context?.preferredAgentType,
				includeAgentTypes: context?.includeAgentTypes,
				limit,
				cog: this.cog,
				preferFuzzySemantic: true,
			})
			for (const item of matches) {
				if (!byId.has(item.id)) byId.set(item.id, item)
			}
		}
		return [...byId.values()]
			.sort((left, right) => right.updatedAt - left.updatedAt)
			.slice(0, limit)
	}

	private formatCandidateFallback(candidates: AgentSkillItem[]): string | undefined {
		const lines = candidates.map((item) => `- When the request is like "${item.query}": ${item.skill}`)
		return lines.length > 0
			? ['Learned shortcuts from successful prior runs. Prefer these when the current request matches:', ...lines].join('\n')
			: undefined
	}
}
