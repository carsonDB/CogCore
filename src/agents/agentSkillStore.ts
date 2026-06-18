import { parseJsonWithRepair } from './jsonUtils.js'
import { findRelatedItems } from './relatedSearch.js'
import type { CogCore } from '../setup.js'

export type AgentSkillEvidenceKind = 'successful-run' | 'failed-run' | 'successful-api-answer'

export type AgentSkillMode = string

export type AgentSkillItem = {
	id: string
	agentType: string
	entryPoint?: string
	mode?: AgentSkillMode
	query: string
	skill: string
	createdAt: number
	updatedAt: number
}

export type AgentSkillDraft = Omit<AgentSkillItem, 'id' | 'createdAt' | 'updatedAt'>

export type AgentSkillMutation =
	| { action: 'upsert'; item: AgentSkillDraft }
	| {
		action: 'delete'
		id?: string
		agentType?: string
		entryPoint?: string
		mode?: AgentSkillMode
		query?: string
		reason?: string
	}

type NormalizedAgentSkillDraft = AgentSkillDraft

const STORAGE_KEY = 'cog-core-agent-skills:v1'
const MAX_SKILL_ITEMS = 4000

let memoryItems: AgentSkillItem[] = []

function canUseLocalStorage(): boolean {
	return typeof localStorage !== 'undefined'
}

function normalizeText(value: unknown): string {
	return String(value ?? '').trim()
}

function normalizeOptionalText(value: unknown): string | undefined {
	const text = normalizeText(value)
	return text || undefined
}

function normalizeStringArray(values: unknown): string[] {
	if (!Array.isArray(values)) return []
	const out: string[] = []
	const seen = new Set<string>()
	for (const value of values) {
		const text = normalizeText(value)
		if (!text) continue
		const key = text.toLowerCase()
		if (seen.has(key)) continue
		seen.add(key)
		out.push(text)
	}
	return out
}

function buildRetrievalText(item: Pick<AgentSkillItem, 'agentType' | 'entryPoint' | 'mode' | 'query' | 'skill'>): string {
	return [
		item.agentType,
		item.entryPoint,
		item.mode,
		item.query,
		item.skill,
	].filter(Boolean).join('\n')
}

function normalizeDraft(draft: AgentSkillDraft): NormalizedAgentSkillDraft | null {
	const agentType = normalizeText(draft.agentType)
	const query = normalizeText(draft.query).replace(/\s+/g, ' ')
	const skill = normalizeText(draft.skill).replace(/\s+/g, ' ')
	if (!agentType || !query || !skill) return null
	const entryPoint = normalizeOptionalText(draft.entryPoint)
	const mode = normalizeOptionalText(draft.mode)
	return {
		agentType,
		entryPoint,
		mode,
		query,
		skill,
	}
}

function buildTriggerKey(item: Pick<AgentSkillItem, 'agentType' | 'entryPoint' | 'mode' | 'query'>): string {
	return [
		item.agentType,
		item.entryPoint ?? '',
		item.mode ?? '',
		item.query,
	].join('\n').toLowerCase()
}

function normalizeStoredItems(value: unknown): AgentSkillItem[] {
	if (!Array.isArray(value)) return []
	const byTrigger = new Map<string, AgentSkillItem>()
	for (const raw of value) {
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
		const item = raw as Partial<AgentSkillItem>
		const normalized = normalizeDraft({
			agentType: item.agentType ?? '',
			entryPoint: item.entryPoint,
			mode: item.mode,
			query: item.query ?? '',
			skill: item.skill ?? '',
		})
		if (!normalized) continue
		const createdAt = Number(item.createdAt)
		const updatedAt = Number(item.updatedAt)
		const triggerKey = buildTriggerKey(normalized)
		const nextItem: AgentSkillItem = {
			id: triggerKey,
			createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
			updatedAt: Number.isFinite(updatedAt) ? updatedAt : Date.now(),
			...normalized,
		}
		const existing = byTrigger.get(triggerKey)
		if (!existing || existing.updatedAt <= nextItem.updatedAt) {
			byTrigger.set(triggerKey, {
				...nextItem,
				createdAt: existing ? Math.min(existing.createdAt, nextItem.createdAt) : nextItem.createdAt,
			})
		}
	}
	return [...byTrigger.values()]
}

function loadItems(): AgentSkillItem[] {
	if (!canUseLocalStorage()) return [...memoryItems]
	const raw = localStorage.getItem(STORAGE_KEY)
	if (!raw) return []
	try {
		return normalizeStoredItems(parseJsonWithRepair(raw, 'Agent skill cache'))
	} catch {
		return []
	}
}

function saveItems(items: AgentSkillItem[]): void {
	const normalized = normalizeStoredItems(items)
	if (!canUseLocalStorage()) {
		memoryItems = normalized
		return
	}
	localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized))
}

export function clearAgentSkillStore(): void {
	memoryItems = []
	if (canUseLocalStorage()) {
		localStorage.removeItem(STORAGE_KEY)
	}
}

export function listAgentSkillItems(): AgentSkillItem[] {
	return loadItems()
		.sort((left, right) => right.updatedAt - left.updatedAt)
		.map((item) => ({ ...item }))
}

export function getAgentSkillStoreSnapshot(): { items: AgentSkillItem[]; count: number; maxItems: number } {
	const items = listAgentSkillItems()
	return {
		items,
		count: items.length,
		maxItems: MAX_SKILL_ITEMS,
	}
}

export async function addAgentSkillItems(args: { items: AgentSkillDraft[] }): Promise<AgentSkillItem[]> {
	const currentByTrigger = new Map(loadItems().map((item) => [buildTriggerKey(item), item]))
	const now = Date.now()
	const saved: AgentSkillItem[] = []
	for (const draft of args.items ?? []) {
		const normalized = normalizeDraft(draft)
		if (!normalized) continue
		const triggerKey = buildTriggerKey(normalized)
		const existing = currentByTrigger.get(triggerKey)
		const nextItem: AgentSkillItem = existing
			? {
				...existing,
				...normalized,
				createdAt: existing.createdAt,
				updatedAt: now,
			}
			: {
				id: triggerKey,
				createdAt: now,
				updatedAt: now,
				...normalized,
			}
		currentByTrigger.set(triggerKey, nextItem)
		saved.push(nextItem)
	}
	const nextItems = [...currentByTrigger.values()]
		.sort((left, right) => right.updatedAt - left.updatedAt)
		.slice(0, MAX_SKILL_ITEMS)
	saveItems(nextItems)
	return saved
}

function deleteAgentSkillMutation(
	currentByTrigger: Map<string, AgentSkillItem>,
	mutation: Extract<AgentSkillMutation, { action: 'delete' }>,
): AgentSkillItem[] {
	const removed: AgentSkillItem[] = []
	const normalized = normalizeDraft({
		agentType: mutation.agentType ?? '',
		entryPoint: mutation.entryPoint,
		mode: mutation.mode,
		query: mutation.query ?? '',
		skill: 'delete',
	})
	const triggerKey = normalized ? buildTriggerKey(normalized) : undefined
	for (const [key, item] of currentByTrigger.entries()) {
		if (mutation.id && item.id !== mutation.id) continue
		if (!mutation.id && triggerKey && key !== triggerKey) continue
		if (!mutation.id && !triggerKey) continue
		currentByTrigger.delete(key)
		removed.push(item)
	}
	return removed
}

export async function applyAgentSkillMutations(args: { mutations: AgentSkillMutation[] }): Promise<{
	upserted: AgentSkillItem[]
	deleted: AgentSkillItem[]
}> {
	const currentByTrigger = new Map(loadItems().map((item) => [buildTriggerKey(item), item]))
	const now = Date.now()
	const upserted: AgentSkillItem[] = []
	const deleted: AgentSkillItem[] = []
	for (const mutation of args.mutations ?? []) {
		if (mutation?.action === 'delete') {
			deleted.push(...deleteAgentSkillMutation(currentByTrigger, mutation))
			continue
		}
		if (mutation?.action !== 'upsert') continue
		const normalized = normalizeDraft(mutation.item)
		if (!normalized) continue
		const triggerKey = buildTriggerKey(normalized)
		const existing = currentByTrigger.get(triggerKey)
		const nextItem: AgentSkillItem = existing
			? {
				...existing,
				...normalized,
				createdAt: existing.createdAt,
				updatedAt: now,
			}
			: {
				id: triggerKey,
				createdAt: now,
				updatedAt: now,
				...normalized,
			}
		currentByTrigger.set(triggerKey, nextItem)
		upserted.push(nextItem)
	}
	const nextItems = [...currentByTrigger.values()]
		.sort((left, right) => right.updatedAt - left.updatedAt)
		.slice(0, MAX_SKILL_ITEMS)
	saveItems(nextItems)
	return { upserted, deleted }
}

export async function searchAgentSkills(args: {
	query: string
	entryPoint?: string
	mode?: AgentSkillMode
	preferredAgentType?: string
	includeAgentTypes?: string[]
	limit?: number
	cog?: CogCore
	preferFuzzySemantic?: boolean
}): Promise<AgentSkillItem[]> {
	const query = normalizeText(args.query)
	if (!query) return []
	const entryPoint = normalizeOptionalText(args.entryPoint)
	const mode = normalizeOptionalText(args.mode)
	const preferredAgentType = normalizeOptionalText(args.preferredAgentType)
	const includeAgentTypes = new Set(normalizeStringArray(args.includeAgentTypes).map((value) => value.toLowerCase()))
	const limit = Math.max(1, Math.min(8, Math.floor(Number(args.limit ?? 4))))
	const candidates = loadItems().filter((item) => {
		if (includeAgentTypes.size > 0 && !includeAgentTypes.has(item.agentType.toLowerCase())) return false
		if (entryPoint && item.entryPoint && item.entryPoint !== entryPoint) return false
		if (mode && item.mode && item.mode !== mode) return false
		return true
	})
	if (candidates.length === 0) return []
	const result = await findRelatedItems({
		query,
		candidates: candidates.map((item) => ({
			item,
			key: item.id,
			exactTerms: [item.query],
			fuzzyText: [item.query, item.skill, item.entryPoint].filter(Boolean).join('\n'),
			semanticText: buildRetrievalText(item),
		})),
		limit: Math.max(limit * 3, limit),
		cog: args.cog,
		includeSemanticWithFuzzy: args.preferFuzzySemantic === true,
	})
	if (result.matches.length === 0) return []
	const strategyBoost = result.strategy === 'exact'
		? 3
		: result.strategy === 'fuzzy-semantic'
			? 2.5
			: result.strategy === 'fuzzy'
				? 2
				: result.strategy === 'semantic'
					? 1
					: 0
	return result.matches
		.map((item, index) => {
			const retrievalScore = typeof result.scores?.[index] === 'number'
				? result.strategy === 'semantic'
					? result.scores[index] ?? 0
					: 1 - (result.scores[index] ?? 1)
				: 0
			const agentBoost = preferredAgentType && item.agentType === preferredAgentType ? 0.4 : 0
			const entryBoost = entryPoint && item.entryPoint === entryPoint ? 0.3 : 0
			const modeBoost = mode && item.mode === mode ? 0.15 : 0
			const recencyBoost = Date.now() - item.updatedAt < 1000 * 60 * 60 * 24 * 14 ? 0.2 : 0.05
			return {
				item,
				score: strategyBoost + retrievalScore + agentBoost + entryBoost + modeBoost + recencyBoost,
			}
		})
		.sort((left, right) => right.score - left.score || right.item.updatedAt - left.item.updatedAt)
		.slice(0, limit)
		.map((entry) => entry.item)
}

export function formatAgentSkillsForPrompt(items: AgentSkillItem[]): string | undefined {
	if (!Array.isArray(items) || items.length === 0) return undefined
	return [
		'Learned shortcuts from successful prior runs. Prefer these when the current request matches:',
		...items.map((item) => `- When the request is like "${item.query}": ${item.skill}`),
	].join('\n')
}
