import type { LLMStats } from './llm.js'

export type UsageStatsMetadata = {
	provider?: string
	model?: string
	requestType?: string
}

export type UsageStatsEntry = LLMStats & {
	id: string
	namespace: string
	recordedAt: number
	messageCount: number
	executionTimeMs?: number
} & UsageStatsMetadata

const DB_NAME = 'cog-core-agent-usage'
const DB_VERSION = 1
const STORE_NAME = 'llmUsageStats'
const MAX_ENTRIES_PER_NAMESPACE = 240

function canUseIndexedDB(): boolean {
	return typeof indexedDB !== 'undefined'
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result)
		request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
	})
}

function transactionToPromise(transaction: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		transaction.oncomplete = () => resolve()
		transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'))
		transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'))
	})
}

async function openUsageStatsDatabase(): Promise<IDBDatabase | null> {
	if (!canUseIndexedDB()) return null
	return await new Promise((resolve, reject) => {
		const request = indexedDB.open(DB_NAME, DB_VERSION)
		request.onupgradeneeded = () => {
			const database = request.result
			const store = database.objectStoreNames.contains(STORE_NAME)
				? request.transaction?.objectStore(STORE_NAME)
				: database.createObjectStore(STORE_NAME, { keyPath: 'id' })
			if (!store) return
			if (!store.indexNames.contains('namespace')) {
				store.createIndex('namespace', 'namespace', { unique: false })
			}
			if (!store.indexNames.contains('recordedAt')) {
				store.createIndex('recordedAt', 'recordedAt', { unique: false })
			}
		}
		request.onsuccess = () => resolve(request.result)
		request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'))
	})
}

function sanitizeStats(stats: LLMStats): LLMStats {
	const clamp = (value: unknown) => {
		const next = Number(value)
		return Number.isFinite(next) && next > 0 ? next : 0
	}
	return {
		inputTokens: clamp(stats.inputTokens),
		outputTokens: clamp(stats.outputTokens),
		cached_tokens: clamp(stats.cached_tokens),
		totalCost: clamp(stats.totalCost),
	}
}

function hasAnyStats(stats: LLMStats): boolean {
	return stats.inputTokens > 0 || stats.outputTokens > 0 || stats.cached_tokens > 0 || stats.totalCost > 0
}

function sanitizeExecutionTimeMs(value: unknown): number | undefined {
	const next = Number(value)
	if (!Number.isFinite(next) || next <= 0) return undefined
	return Math.max(1, Math.floor(next))
}

function sanitizeMetadata(metadata?: UsageStatsMetadata | null): UsageStatsMetadata | undefined {
	if (!metadata) return undefined
	const provider = String(metadata.provider ?? '').trim()
	const model = String(metadata.model ?? '').trim()
	const requestType = String(metadata.requestType ?? '').trim()
	if (!provider && !model && !requestType) return undefined
	return {
		...(provider ? { provider } : {}),
		...(model ? { model } : {}),
		...(requestType ? { requestType } : {}),
	}
}

function makeEntryId(namespace: string, recordedAt: number, messageCount: number, stats: LLMStats, metadata?: UsageStatsMetadata, executionTimeMs?: number): string {
	return [
		namespace,
		recordedAt,
		messageCount,
		String(executionTimeMs ?? ''),
		String(metadata?.provider ?? ''),
		String(metadata?.model ?? ''),
		String(metadata?.requestType ?? ''),
		stats.inputTokens,
		stats.outputTokens,
		stats.cached_tokens,
		stats.totalCost,
	].join(':')
}

export async function listUsageStatsEntries(namespace: string, limit = 120): Promise<UsageStatsEntry[]> {
	const normalizedNamespace = String(namespace ?? '').trim() || 'default'
	const database = await openUsageStatsDatabase()
	if (!database) return []
	try {
		const transaction = database.transaction(STORE_NAME, 'readonly')
		const store = transaction.objectStore(STORE_NAME)
		const index = store.index('namespace')
		const entries = await requestToPromise(index.getAll(IDBKeyRange.only(normalizedNamespace))) as UsageStatsEntry[]
		await transactionToPromise(transaction)
		return entries
			.filter((entry) => entry?.namespace === normalizedNamespace)
			.sort((left, right) => right.recordedAt - left.recordedAt)
			.slice(0, Math.max(1, limit))
	} finally {
		database.close()
	}
}

export async function addUsageStatsEntry(args: {
	namespace: string
	stats: LLMStats
	messageCount: number
	recordedAt?: number
	metadata?: UsageStatsMetadata
	executionTimeMs?: number
}): Promise<UsageStatsEntry | null> {
	const normalizedNamespace = String(args.namespace ?? '').trim() || 'default'
	const stats = sanitizeStats(args.stats)
	if (!hasAnyStats(stats)) return null
	const recordedAt = Number.isFinite(args.recordedAt) ? Math.floor(Number(args.recordedAt)) : Date.now()
	const messageCount = Number.isFinite(args.messageCount) ? Math.max(0, Math.floor(args.messageCount)) : 0
	const metadata = sanitizeMetadata(args.metadata)
	const executionTimeMs = sanitizeExecutionTimeMs(args.executionTimeMs)
	const entry: UsageStatsEntry = {
		id: makeEntryId(normalizedNamespace, recordedAt, messageCount, stats, metadata, executionTimeMs),
		namespace: normalizedNamespace,
		recordedAt,
		messageCount,
		...(executionTimeMs ? { executionTimeMs } : {}),
		...(metadata ?? {}),
		...stats,
	}

	const database = await openUsageStatsDatabase()
	if (!database) return entry
	try {
		const transaction = database.transaction(STORE_NAME, 'readwrite')
		const store = transaction.objectStore(STORE_NAME)
		store.put(entry)
		const index = store.index('namespace')
		const allEntries = await requestToPromise(index.getAll(IDBKeyRange.only(normalizedNamespace))) as UsageStatsEntry[]
		const overflowEntries = allEntries
			.filter((item) => item?.namespace === normalizedNamespace)
			.sort((left, right) => right.recordedAt - left.recordedAt)
			.slice(MAX_ENTRIES_PER_NAMESPACE)
		for (const item of overflowEntries) {
			store.delete(item.id)
		}
		await transactionToPromise(transaction)
		return entry
	} finally {
		database.close()
	}
}
