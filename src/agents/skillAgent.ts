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

const skillAgentReturnSchema = z.union([
	z.object({
		queries: z.array(z.string().trim().min(1)).max(24),
	}).strict(),
	z.object({
		items: distilledSkillSchema.shape.items.optional(),
	}).passthrough(),
])

type SkillAgentReturnValue = z.infer<typeof skillAgentReturnSchema>

const SKILL_AGENT_SYSTEM_PROMPT = [
	'You are SkillAgent, a strict helper for reusable agent skills.',
	'For distill tasks, return compact skill mutations and zero items when there is no reusable store change.',
	'For load tasks, call search_skill with one or more atomic semantic queries, then return only stored queries selected from those search results.',
	'Never rewrite, summarize, combine, infer, or invent skill content during loading.',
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

function uniqueExactQueries(values: unknown[], limit: number): string[] {
	const out: string[] = []
	const seen = new Set<string>()
	for (const value of values) {
		const key = normalizeText(value)
		if (!key || seen.has(key)) continue
		seen.add(key)
		out.push(key)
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
		`Then select at most ${args.limit} useful candidates by returning: {"queries":["exact stored query", "..."]}.`,
		'Every query must be copied exactly from a search_skill result. Return {"queries":[]} when none are useful.',
		'Do not return skill prose. Do not summarize, merge, infer, correct, or extend candidate content.',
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
	#loadCandidates = new Map<string, AgentSkillItem>()
	#loadedItems: AgentSkillItem[] = []

	constructor(args: Pick<AgentConfig, 'cog' | 'session' | 'llm'> = {}) {
		super({
			llm: args.llm ?? args.cog?.resolveLLM(['text', 'worker', 'chat']),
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

		this.#loadCandidates.clear()
		this.#loadedItems = []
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
			this.#loadedItems = candidates.slice(0, limit)
			this.#loadContext = undefined
			return this.formatCanonicalItems(this.#loadedItems)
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
			const response = this.getReturnedValue<unknown>()
			const queries = response && typeof response === 'object' && !Array.isArray(response)
				? uniqueExactQueries(Array.isArray((response as { queries?: unknown }).queries) ? (response as { queries: unknown[] }).queries : [], limit)
				: []
			this.#loadedItems = queries
				.map((query) => this.#loadCandidates.get(query))
				.filter((item): item is AgentSkillItem => !!item)
			return this.formatCanonicalItems(this.#loadedItems)
		} catch {
			const candidates = await this.searchSkillQueries([instruction])
			this.#loadedItems = candidates.slice(0, limit)
			return this.formatCanonicalItems(this.#loadedItems)
		} finally {
			this.#loadContext = undefined
		}
	}

	getLoadedItems(): AgentSkillItem[] {
		return this.#loadedItems.map((item) => ({ ...item }))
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
				if (!this.#loadCandidates.has(item.query)) this.#loadCandidates.set(item.query, item)
			}
		}
		const totalLimit = Math.min(24, Math.max(limit, limit * points.length))
		return [...byId.values()]
			.slice(0, totalLimit)
	}

	private formatCanonicalItems(items: AgentSkillItem[]): string | undefined {
		const lines = items.map((item) => `- ${JSON.stringify({
			query: item.query,
			skill: item.skill,
		})}`)
		return lines.length > 0
			? [
				'Canonical learned skills selected for this request. Values are stored verbatim; use the query for later update or deletion:',
				...lines,
			].join('\n')
			: undefined
	}
}
