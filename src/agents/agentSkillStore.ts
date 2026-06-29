import Fuse from 'fuse.js'

import type { CogCore } from '../setup.js'
import { COG_CORE_DATABASE_NAME, AGENT_SKILL_STORE, COG_CORE_METADATA_STORE, openCogCoreDatabase } from './cogCoreDatabase.js'
import { buildEmbeddingCacheKey, EmbeddingCache } from './embeddingCache.js'
import { canUseIndexedDB, requestToPromise, transactionToPromise } from './indexedDbUtils.js'
import { Retrieval, type EmbeddingInput } from './retrieval.js'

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
	| { action: 'upsert'; id?: string; item: AgentSkillDraft }
	| {
		action: 'delete'
		id?: string
		agentType?: string
		entryPoint?: string
		mode?: AgentSkillMode
		query?: string
		reason?: string
	}

export type AgentSkillSeed = {
	version: number | string
	items: AgentSkillItem[]
}

export type CogCoreSkillConfig = {
	databaseName?: string
	maxItems?: number
	seed?: {
		load: () => Promise<AgentSkillSeed | AgentSkillItem[]> | AgentSkillSeed | AgentSkillItem[]
	}
}

type StoredAgentSkillItem = AgentSkillItem & {
	triggerKey: string
	normalizedQuery: string
	searchText: string
	searchTokens: string[]
}

type SkillRuntime = {
	items: Map<string, StoredAgentSkillItem>
	tokenIndex?: Map<string, Set<string>>
	initializedConfigKey?: string
	initializing?: Promise<void>
}

const DEFAULT_MAX_SKILL_ITEMS = 10_000
const PRUNE_TARGET_RATIO = 0.95
const SEED_VERSION_METADATA_KEY = 'agentSkillsSeedVersion'
const SEMANTIC_BATCH_SIZE = 96
const MAX_SEMANTIC_EMBEDDINGS_PER_SEARCH = 256
const FUZZY_THRESHOLD = 0.34
const runtimeByDatabase = new Map<string, SkillRuntime>()
const seedLoaderIds = new WeakMap<Function, number>()
let nextSeedLoaderId = 1

function getSeedLoaderId(loader: Function | undefined): number {
	if (!loader) return 0
	const existing = seedLoaderIds.get(loader)
	if (existing) return existing
	const id = nextSeedLoaderId++
	seedLoaderIds.set(loader, id)
	return id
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

function normalizeSearchText(value: unknown): string {
	return normalizeText(value)
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
		.toLowerCase()
		.replace(/[^a-z0-9\u0080-\uffff]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
}

function tokenizeForShortlist(value: string): string[] {
	return [...new Set(normalizeSearchText(value).split(' ').filter((token) => token.length >= 2))]
}

function buildRetrievalText(item: Pick<AgentSkillItem, 'agentType' | 'entryPoint' | 'mode' | 'query' | 'skill'>): string {
	return [item.agentType, item.entryPoint, item.mode, item.query, item.skill].filter(Boolean).join('\n')
}

function normalizeDraft(draft: AgentSkillDraft): AgentSkillDraft | null {
	const agentType = normalizeText(draft.agentType)
	const query = normalizeText(draft.query).replace(/\s+/g, ' ')
	const skill = normalizeText(draft.skill).replace(/\s+/g, ' ')
	if (!agentType || !query || !skill) return null
	return {
		agentType,
		entryPoint: normalizeOptionalText(draft.entryPoint),
		mode: normalizeOptionalText(draft.mode),
		query,
		skill,
	}
}

function buildTriggerKey(item: Pick<AgentSkillItem, 'agentType' | 'entryPoint' | 'mode' | 'query'>): string {
	return [item.agentType, item.entryPoint ?? '', item.mode ?? '', item.query].join('\n').toLowerCase()
}

function toStoredItem(item: AgentSkillItem): StoredAgentSkillItem {
	return {
		...item,
		triggerKey: buildTriggerKey(item),
		normalizedQuery: normalizeSearchText(item.query),
		searchText: normalizeSearchText(`${item.query}\n${item.skill}`),
		searchTokens: tokenizeForShortlist(`${item.query}\n${item.skill}`),
	}
}

function toPublicItem(item: StoredAgentSkillItem): AgentSkillItem {
	const { triggerKey: _triggerKey, normalizedQuery: _normalizedQuery, searchText: _searchText, searchTokens: _searchTokens, ...publicItem } = item
	return { ...publicItem }
}

function normalizeStoredItems(value: unknown): StoredAgentSkillItem[] {
	if (!Array.isArray(value)) return []
	const byTrigger = new Map<string, StoredAgentSkillItem>()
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
		const now = Date.now()
		const createdAt = Number(item.createdAt)
		const updatedAt = Number(item.updatedAt)
		const nextItem = toStoredItem({
			id: buildTriggerKey(normalized),
			createdAt: Number.isFinite(createdAt) ? createdAt : now,
			updatedAt: Number.isFinite(updatedAt) ? updatedAt : now,
			...normalized,
		})
		const existing = byTrigger.get(nextItem.triggerKey)
		if (!existing || existing.updatedAt <= nextItem.updatedAt) {
			byTrigger.set(nextItem.triggerKey, {
				...nextItem,
				createdAt: existing ? Math.min(existing.createdAt, nextItem.createdAt) : nextItem.createdAt,
			})
		}
	}
	return [...byTrigger.values()]
}

function resolveConfig(cog?: CogCore): Required<Pick<CogCoreSkillConfig, 'databaseName' | 'maxItems'>> & Pick<CogCoreSkillConfig, 'seed'> {
	const configured = cog?.skills
	return {
		databaseName: normalizeText(configured?.databaseName) || COG_CORE_DATABASE_NAME,
		maxItems: Math.max(1, Math.floor(Number(configured?.maxItems ?? DEFAULT_MAX_SKILL_ITEMS))),
		seed: configured?.seed,
	}
}

function getRuntime(databaseName: string): SkillRuntime {
	let runtime = runtimeByDatabase.get(databaseName)
	if (!runtime) {
		runtime = { items: new Map() }
		runtimeByDatabase.set(databaseName, runtime)
	}
	return runtime
}

function invalidateIndexes(runtime: SkillRuntime): void {
	runtime.tokenIndex = undefined
}

function normalizeSeed(value: AgentSkillSeed | AgentSkillItem[]): { version: string; items: StoredAgentSkillItem[] } {
	if (Array.isArray(value)) return { version: 'legacy-array', items: normalizeStoredItems(value) }
	const version = normalizeText(value?.version)
	if (!version) throw new Error('Agent skill seed must include a non-empty version.')
	return { version, items: normalizeStoredItems(value.items) }
}

async function readAllStoredItems(databaseName: string): Promise<StoredAgentSkillItem[]> {
	if (!canUseIndexedDB()) return [...getRuntime(databaseName).items.values()]
	const database = await openCogCoreDatabase(databaseName)
	try {
		const transaction = database.transaction(AGENT_SKILL_STORE, 'readonly')
		const items = await requestToPromise(transaction.objectStore(AGENT_SKILL_STORE).getAll()) as StoredAgentSkillItem[]
		await transactionToPromise(transaction)
		return normalizeStoredItems(items)
	} finally {
		database.close()
	}
}

async function replaceStoredItems(databaseName: string, items: StoredAgentSkillItem[], seedVersion: string): Promise<void> {
	if (!canUseIndexedDB()) {
		const runtime = getRuntime(databaseName)
		runtime.items = new Map(items.map((item) => [item.triggerKey, item]))
		invalidateIndexes(runtime)
		return
	}
	const database = await openCogCoreDatabase(databaseName)
	try {
		const transaction = database.transaction([AGENT_SKILL_STORE, COG_CORE_METADATA_STORE], 'readwrite')
		const store = transaction.objectStore(AGENT_SKILL_STORE)
		store.clear()
		for (const item of items) store.put(item)
		transaction.objectStore(COG_CORE_METADATA_STORE).put({ key: SEED_VERSION_METADATA_KEY, value: seedVersion })
		await transactionToPromise(transaction)
	} finally {
		database.close()
	}
}

async function readSeedVersion(databaseName: string): Promise<string | undefined> {
	if (!canUseIndexedDB()) return undefined
	const database = await openCogCoreDatabase(databaseName)
	try {
		const transaction = database.transaction(COG_CORE_METADATA_STORE, 'readonly')
		const record = await requestToPromise(transaction.objectStore(COG_CORE_METADATA_STORE).get(SEED_VERSION_METADATA_KEY)) as { value?: unknown } | undefined
		await transactionToPromise(transaction)
		const value = normalizeText(record?.value)
		return value || undefined
	} finally {
		database.close()
	}
}

export async function initializeAgentSkillStore(cog?: CogCore): Promise<void> {
	const config = resolveConfig(cog)
	const runtime = getRuntime(config.databaseName)
	const configKey = `${config.maxItems}|${getSeedLoaderId(config.seed?.load)}`
	if (runtime.initializedConfigKey === configKey && !runtime.initializing) return
	if (runtime.initializing) return await runtime.initializing
	runtime.initializing = (async () => {
		let items = await readAllStoredItems(config.databaseName)
		if (config.seed) {
			const seed = normalizeSeed(await config.seed.load())
			const storedVersion = await readSeedVersion(config.databaseName)
			if (storedVersion !== seed.version || items.length === 0) {
				items = seed.items
				.sort((left, right) => right.updatedAt - left.updatedAt)
				.slice(0, config.maxItems)
				.map((item) => ({ ...item }))
				await replaceStoredItems(config.databaseName, items, seed.version)
			}
		}
		runtime.items = new Map(items.map((item) => [item.triggerKey, item]))
		invalidateIndexes(runtime)
		runtime.initializedConfigKey = configKey
	})()
	try {
		await runtime.initializing
	} finally {
		runtime.initializing = undefined
	}
}

async function persistSkillChanges(
	databaseName: string,
	upserted: StoredAgentSkillItem[],
	deleted: StoredAgentSkillItem[],
): Promise<void> {
	if (!canUseIndexedDB() || (upserted.length === 0 && deleted.length === 0)) return
	const database = await openCogCoreDatabase(databaseName)
	try {
		const transaction = database.transaction(AGENT_SKILL_STORE, 'readwrite')
		const store = transaction.objectStore(AGENT_SKILL_STORE)
		for (const item of upserted) store.put(item)
		for (const item of deleted) store.delete(item.id)
		await transactionToPromise(transaction)
	} finally {
		database.close()
	}
}

function pruneRuntime(runtime: SkillRuntime, maxItems: number): StoredAgentSkillItem[] {
	if (runtime.items.size <= maxItems) return []
	const target = Math.max(1, Math.floor(maxItems * PRUNE_TARGET_RATIO))
	const sorted = [...runtime.items.values()].sort((left, right) => right.updatedAt - left.updatedAt)
	const removed = sorted.slice(target)
	runtime.items = new Map(sorted.slice(0, target).map((item) => [item.triggerKey, item]))
	return removed
}

export async function clearAgentSkillStore(cog?: CogCore): Promise<void> {
	const { databaseName } = resolveConfig(cog)
	runtimeByDatabase.delete(databaseName)
	if (!canUseIndexedDB()) return
	const database = await openCogCoreDatabase(databaseName)
	try {
		const transaction = database.transaction([AGENT_SKILL_STORE, COG_CORE_METADATA_STORE], 'readwrite')
		transaction.objectStore(AGENT_SKILL_STORE).clear()
		transaction.objectStore(COG_CORE_METADATA_STORE).delete(SEED_VERSION_METADATA_KEY)
		await transactionToPromise(transaction)
	} finally {
		database.close()
	}
}

export async function listAgentSkillItems(cog?: CogCore): Promise<AgentSkillItem[]> {
	await initializeAgentSkillStore(cog)
	const runtime = getRuntime(resolveConfig(cog).databaseName)
	return [...runtime.items.values()]
		.sort((left, right) => right.updatedAt - left.updatedAt)
		.map(toPublicItem)
}

export async function getAgentSkillStoreSnapshot(cog?: CogCore): Promise<{ items: AgentSkillItem[]; count: number; maxItems: number }> {
	const config = resolveConfig(cog)
	const items = await listAgentSkillItems(cog)
	return { items, count: items.length, maxItems: config.maxItems }
}

export async function addAgentSkillItems(args: { items: AgentSkillDraft[]; cog?: CogCore }): Promise<AgentSkillItem[]> {
	await initializeAgentSkillStore(args.cog)
	const config = resolveConfig(args.cog)
	const runtime = getRuntime(config.databaseName)
	const now = Date.now()
	const saved: StoredAgentSkillItem[] = []
	for (const draft of args.items ?? []) {
		const normalized = normalizeDraft(draft)
		if (!normalized) continue
		const triggerKey = buildTriggerKey(normalized)
		const existing = runtime.items.get(triggerKey)
		const nextItem = toStoredItem({
			id: triggerKey,
			createdAt: existing?.createdAt ?? now,
			updatedAt: now,
			...normalized,
		})
		runtime.items.set(triggerKey, nextItem)
		saved.push(nextItem)
	}
	const removed = pruneRuntime(runtime, config.maxItems)
	invalidateIndexes(runtime)
	await persistSkillChanges(config.databaseName, saved, removed)
	await deleteSkillEmbeddings(config.databaseName, removed, args.cog)
	return saved.map(toPublicItem)
}

function deleteAgentSkillMutation(
	runtime: SkillRuntime,
	mutation: Extract<AgentSkillMutation, { action: 'delete' }>,
): StoredAgentSkillItem[] {
	const removed: StoredAgentSkillItem[] = []
	const normalized = normalizeDraft({
		agentType: mutation.agentType ?? '',
		entryPoint: mutation.entryPoint,
		mode: mutation.mode,
		query: mutation.query ?? '',
		skill: 'delete',
	})
	const triggerKey = normalized ? buildTriggerKey(normalized) : undefined
	for (const [key, item] of runtime.items.entries()) {
		if (mutation.id && item.id !== mutation.id) continue
		if (!mutation.id && triggerKey && key !== triggerKey) continue
		if (!mutation.id && !triggerKey) continue
		runtime.items.delete(key)
		removed.push(item)
	}
	return removed
}

export async function applyAgentSkillMutations(args: { mutations: AgentSkillMutation[]; cog?: CogCore }): Promise<{
	upserted: AgentSkillItem[]
	deleted: AgentSkillItem[]
}> {
	await initializeAgentSkillStore(args.cog)
	const config = resolveConfig(args.cog)
	const runtime = getRuntime(config.databaseName)
	const now = Date.now()
	const upserted: StoredAgentSkillItem[] = []
	const deleted: StoredAgentSkillItem[] = []
	for (const mutation of args.mutations ?? []) {
		if (mutation?.action === 'delete') {
			deleted.push(...deleteAgentSkillMutation(runtime, mutation))
			continue
		}
		if (mutation?.action !== 'upsert') continue
		const normalized = normalizeDraft(mutation.item)
		if (!normalized) continue
		const triggerKey = buildTriggerKey(normalized)
		const existingById = mutation.id ? runtime.items.get(mutation.id) : undefined
		const existing = existingById ?? runtime.items.get(triggerKey)
		if (existingById && existingById.triggerKey !== triggerKey) {
			runtime.items.delete(existingById.triggerKey)
			deleted.push(existingById)
		}
		const nextItem = toStoredItem({
			id: triggerKey,
			createdAt: existing?.createdAt ?? now,
			updatedAt: now,
			...normalized,
		})
		runtime.items.set(triggerKey, nextItem)
		upserted.push(nextItem)
	}
	deleted.push(...pruneRuntime(runtime, config.maxItems))
	invalidateIndexes(runtime)
	await persistSkillChanges(config.databaseName, upserted, deleted)
	await deleteSkillEmbeddings(config.databaseName, deleted, args.cog)
	return { upserted: upserted.map(toPublicItem), deleted: deleted.map(toPublicItem) }
}

function filterCandidates(items: StoredAgentSkillItem[], args: {
	entryPoint?: string
	mode?: string
	includeAgentTypes: Set<string>
}): StoredAgentSkillItem[] {
	return items.filter((item) => {
		if (args.includeAgentTypes.size > 0 && !args.includeAgentTypes.has(item.agentType.toLowerCase())) return false
		if (args.entryPoint && item.entryPoint && item.entryPoint !== args.entryPoint) return false
		if (args.mode && item.mode && item.mode !== args.mode) return false
		return true
	})
}

function getTokenIndex(runtime: SkillRuntime): Map<string, Set<string>> {
	if (runtime.tokenIndex) return runtime.tokenIndex
	const index = new Map<string, Set<string>>()
	for (const item of runtime.items.values()) {
		for (const token of item.searchTokens) {
			let matches = index.get(token)
			if (!matches) {
				matches = new Set()
				index.set(token, matches)
			}
			matches.add(item.triggerKey)
		}
	}
	runtime.tokenIndex = index
	return index
}

function buildFuzzyShortlist(
	runtime: SkillRuntime,
	candidates: StoredAgentSkillItem[],
	normalizedQuery: string,
	limit = 200,
): StoredAgentSkillItem[] {
	const queryTokens = tokenizeForShortlist(normalizedQuery)
	if (queryTokens.length === 0) return []
	const allowed = candidates.length === runtime.items.size
		? undefined
		: new Set(candidates.map((item) => item.triggerKey))
	const overlapByTrigger = new Map<string, number>()
	const tokenIndex = getTokenIndex(runtime)
	for (const token of queryTokens) {
		for (const triggerKey of tokenIndex.get(token) ?? []) {
			if (allowed && !allowed.has(triggerKey)) continue
			overlapByTrigger.set(triggerKey, (overlapByTrigger.get(triggerKey) ?? 0) + 1)
		}
	}
	return [...overlapByTrigger.entries()]
		.map(([triggerKey, overlap]) => ({ item: runtime.items.get(triggerKey), overlap }))
		.filter((entry): entry is { item: StoredAgentSkillItem; overlap: number } => !!entry.item)
		.sort((left, right) => right.overlap - left.overlap || right.item.updatedAt - left.item.updatedAt)
		.slice(0, limit)
		.map((entry) => entry.item)
}

function createFuzzyIndex(candidates: StoredAgentSkillItem[]): Fuse<StoredAgentSkillItem> {
	return new Fuse(candidates, {
		includeScore: true,
		ignoreLocation: true,
		shouldSort: true,
		threshold: FUZZY_THRESHOLD,
		minMatchCharLength: 2,
		keys: [
			{ name: 'normalizedQuery', weight: 0.82 },
			{ name: 'searchText', weight: 0.18 },
		],
	})
}

function cosineSimilarity(left: number[], right: number[]): number {
	let dot = 0
	let leftMagnitude = 0
	let rightMagnitude = 0
	const length = Math.min(left.length, right.length)
	for (let index = 0; index < length; index += 1) {
		const a = left[index] ?? 0
		const b = right[index] ?? 0
		dot += a * b
		leftMagnitude += a * a
		rightMagnitude += b * b
	}
	if (leftMagnitude === 0 || rightMagnitude === 0) return Number.NEGATIVE_INFINITY
	return dot / (Math.sqrt(leftMagnitude) * Math.sqrt(rightMagnitude))
}

function resolveEmbeddingModel(cog?: CogCore): string {
	return normalizeText(cog?.embedding?.model) || 'voyage-3.5'
}

function embeddingModelLabel(cog?: CogCore): string {
	const provider = normalizeText(cog?.embedding?.provider) || (cog?.embedding?.embed ? 'custom' : 'default')
	return `${provider}:${resolveEmbeddingModel(cog)}:v1`
}

async function getSemanticMatches(args: {
	query: string
	candidates: StoredAgentSkillItem[]
	limit: number
	databaseName: string
	cog?: CogCore
}): Promise<Array<{ item: StoredAgentSkillItem; score: number }>> {
	if (!args.cog?.embedding || args.candidates.length === 0) return []
	const model = resolveEmbeddingModel(args.cog)
	const cache = new EmbeddingCache(args.databaseName)
	await cache.initialize(embeddingModelLabel(args.cog))
	const documentInputs: EmbeddingInput[] = args.candidates.map((item) => ({ type: 'text', text: buildRetrievalText(item) }))
	const cachedEntries = await cache.getAll()
	const cached = documentInputs.map((input) => cachedEntries.get(buildEmbeddingCacheKey(input, 'document')))
	const missingIndexes = cached
		.map((embedding, index) => embedding ? -1 : index)
		.filter((index) => index >= 0)
		.slice(0, MAX_SEMANTIC_EMBEDDINGS_PER_SEARCH)
	const retrieval = new Retrieval(model as 'voyage-3.5', false, { cog: args.cog })
	for (let offset = 0; offset < missingIndexes.length; offset += SEMANTIC_BATCH_SIZE) {
		const indexes = missingIndexes.slice(offset, offset + SEMANTIC_BATCH_SIZE)
		const inputs = indexes.map((index) => documentInputs[index]!)
		const embeddings = await retrieval.getEmbedding(inputs, 'document')
		await cache.putMany(inputs, 'document', embeddings)
		for (let index = 0; index < indexes.length; index += 1) cached[indexes[index]!] = embeddings[index]
	}
	const queryInput: EmbeddingInput = { type: 'text', text: args.query }
	let [queryEmbedding] = await cache.getMany([queryInput], 'query')
	if (!queryEmbedding) {
		;[queryEmbedding] = await retrieval.getEmbedding([queryInput], 'query')
		if (queryEmbedding) await cache.putMany([queryInput], 'query', [queryEmbedding])
	}
	if (!queryEmbedding) return []
	return args.candidates
		.map((item, index) => ({ item, score: cosineSimilarity(queryEmbedding!, cached[index] ?? []) }))
		.filter((entry) => Number.isFinite(entry.score))
		.sort((left, right) => right.score - left.score)
		.slice(0, args.limit)
}

async function deleteSkillEmbeddings(databaseName: string, items: StoredAgentSkillItem[], cog?: CogCore): Promise<void> {
	if (!cog?.embedding || items.length === 0) return
	const cache = new EmbeddingCache(databaseName)
	await cache.initialize(embeddingModelLabel(cog))
	await cache.deleteInputs(items.map((item) => ({ type: 'text', text: buildRetrievalText(item) })), 'document')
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
	await initializeAgentSkillStore(args.cog)
	const config = resolveConfig(args.cog)
	const runtime = getRuntime(config.databaseName)
	const entryPoint = normalizeOptionalText(args.entryPoint)
	const mode = normalizeOptionalText(args.mode)
	const preferredAgentType = normalizeOptionalText(args.preferredAgentType)
	const includeAgentTypes = new Set(normalizeStringArray(args.includeAgentTypes).map((value) => value.toLowerCase()))
	const limit = Math.max(1, Math.min(8, Math.floor(Number(args.limit ?? 4))))
	const candidates = filterCandidates([...runtime.items.values()], { entryPoint, mode, includeAgentTypes })
	if (candidates.length === 0) return []
	const normalizedQuery = normalizeSearchText(query)
	const exact = candidates
		.filter((item) => item.normalizedQuery === normalizedQuery)
		.sort((left, right) => right.updatedAt - left.updatedAt)
	if (exact.length > 0) return exact.slice(0, limit).map(toPublicItem)

	const fuzzyShortlist = buildFuzzyShortlist(runtime, candidates, normalizedQuery)
	const fuzzy = fuzzyShortlist.length > 0
		? createFuzzyIndex(fuzzyShortlist).search(normalizedQuery, { limit: Math.max(limit * 4, 24) })
		: []
	const strongFuzzy = fuzzy.filter((result) => (result.score ?? 1) <= FUZZY_THRESHOLD)
	if (strongFuzzy.length > 0) {
		return strongFuzzy
			.map((result) => ({
				item: result.item,
				score: 1 - (result.score ?? 1)
					+ (preferredAgentType && result.item.agentType === preferredAgentType ? 0.08 : 0),
			}))
			.sort((left, right) => right.score - left.score || right.item.updatedAt - left.item.updatedAt)
			.slice(0, limit)
			.map((entry) => toPublicItem(entry.item))
	}

	const semanticCandidateMap = new Map<string, StoredAgentSkillItem>()
	for (const result of fuzzy) semanticCandidateMap.set(result.item.triggerKey, result.item)
	for (const candidate of candidates) semanticCandidateMap.set(candidate.triggerKey, candidate)
	const semantic = await getSemanticMatches({
		query,
		candidates: [...semanticCandidateMap.values()],
		limit: Math.max(limit * 3, limit),
		databaseName: config.databaseName,
		cog: args.cog,
	})
	return semantic
		.map((entry) => ({
			...entry,
			score: entry.score
				+ (preferredAgentType && entry.item.agentType === preferredAgentType ? 0.04 : 0),
		}))
		.sort((left, right) => right.score - left.score || right.item.updatedAt - left.item.updatedAt)
		.slice(0, limit)
		.map((entry) => toPublicItem(entry.item))
}

export function formatAgentSkillsForPrompt(items: AgentSkillItem[]): string | undefined {
	if (!Array.isArray(items) || items.length === 0) return undefined
	return [
		'Learned shortcuts from successful prior runs. Prefer these when the current request matches:',
		...items.map((item) => `- When the request is like "${item.query}": ${item.skill}`),
	].join('\n')
}
