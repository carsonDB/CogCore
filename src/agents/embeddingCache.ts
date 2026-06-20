import type { EmbeddingInputType } from './embeddingConfig.js'
import type { EmbeddingInput } from './retrieval.js'
import { COG_CORE_DATABASE_NAME, COG_CORE_METADATA_STORE, EMBEDDING_CACHE_STORE, openCogCoreDatabase } from './cogCoreDatabase.js'
import { canUseIndexedDB, requestToPromise, transactionToPromise } from './indexedDbUtils.js'

const MODEL_METADATA_KEY = 'embeddingCacheModel'

type EmbeddingCacheRecord = {
	key: string
	embedding: Float32Array
	updatedAt: number
}

const memoryCaches = new Map<string, {
	model: string
	items: Map<string, Float32Array>
}>()

function hashText(value: string): string {
	let first = 2166136261
	let second = 0x9e3779b9
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index)
		first ^= code
		first = Math.imul(first, 16777619)
		second ^= code + Math.imul(second, 33)
		second = Math.imul(second, 2246822519)
	}
	return `${(first >>> 0).toString(36)}${(second >>> 0).toString(36)}-${value.length.toString(36)}`
}

function serializeInput(input: EmbeddingInput): string {
	switch (input.type) {
		case 'text': return `text:${input.text.trim().replace(/\s+/g, ' ')}`
		case 'image_url': return `image_url:${input.image_url}`
		case 'image_base64': return `image_base64:${input.image_base64}`
	}
}

export function buildEmbeddingCacheKey(input: EmbeddingInput, inputType: EmbeddingInputType): string {
	return hashText(`${inputType}\n${serializeInput(input)}`)
}

export class EmbeddingCache {
	readonly databaseName: string
	#model = ''
	#ready?: Promise<void>

	constructor(databaseName = COG_CORE_DATABASE_NAME) {
		this.databaseName = String(databaseName || COG_CORE_DATABASE_NAME)
	}

	async initialize(model: string): Promise<void> {
		const normalizedModel = String(model ?? '').trim()
		if (!normalizedModel) throw new Error('Embedding cache requires a model label.')
		if (this.#model === normalizedModel && this.#ready) return await this.#ready
		this.#model = normalizedModel
		this.#ready = this.#initializeModel(normalizedModel)
		await this.#ready
	}

	async #initializeModel(model: string): Promise<void> {
		if (!canUseIndexedDB()) {
			const current = memoryCaches.get(this.databaseName)
			if (!current || current.model !== model) {
				memoryCaches.set(this.databaseName, { model, items: new Map() })
			}
			return
		}
		const database = await openCogCoreDatabase(this.databaseName)
		try {
			const transaction = database.transaction([EMBEDDING_CACHE_STORE, COG_CORE_METADATA_STORE], 'readwrite')
			const metadata = transaction.objectStore(COG_CORE_METADATA_STORE)
			const existing = await requestToPromise(metadata.get(MODEL_METADATA_KEY)) as { key: string; value: string } | undefined
			if (existing?.value !== model) {
				transaction.objectStore(EMBEDDING_CACHE_STORE).clear()
				metadata.put({ key: MODEL_METADATA_KEY, value: model })
			}
			await transactionToPromise(transaction)
		} finally {
			database.close()
		}
	}

	async getMany(inputs: EmbeddingInput[], inputType: EmbeddingInputType): Promise<Array<number[] | undefined>> {
		if (!this.#ready) throw new Error('Embedding cache is not initialized.')
		await this.#ready
		const keys = inputs.map((input) => buildEmbeddingCacheKey(input, inputType))
		if (!canUseIndexedDB()) {
			const cache = memoryCaches.get(this.databaseName)
			return keys.map((key) => {
				const value = cache?.items.get(key)
				return value ? Array.from(value) : undefined
			})
		}
		const database = await openCogCoreDatabase(this.databaseName)
		try {
			const transaction = database.transaction(EMBEDDING_CACHE_STORE, 'readonly')
			const store = transaction.objectStore(EMBEDDING_CACHE_STORE)
			const records = await Promise.all(keys.map((key) => requestToPromise(store.get(key)) as Promise<EmbeddingCacheRecord | undefined>))
			await transactionToPromise(transaction)
			return records.map((record) => record ? Array.from(record.embedding) : undefined)
		} finally {
			database.close()
		}
	}

	async getAll(): Promise<Map<string, number[]>> {
		if (!this.#ready) throw new Error('Embedding cache is not initialized.')
		await this.#ready
		if (!canUseIndexedDB()) {
			const cache = memoryCaches.get(this.databaseName)
			const entries = cache ? [...cache.items.entries()] : []
			return new Map(entries.map(([key, value]) => [key, Array.from(value)]))
		}
		const database = await openCogCoreDatabase(this.databaseName)
		try {
			const transaction = database.transaction(EMBEDDING_CACHE_STORE, 'readonly')
			const records = await requestToPromise(transaction.objectStore(EMBEDDING_CACHE_STORE).getAll()) as EmbeddingCacheRecord[]
			await transactionToPromise(transaction)
			return new Map(records.map((record) => [record.key, Array.from(record.embedding)]))
		} finally {
			database.close()
		}
	}

	async putMany(inputs: EmbeddingInput[], inputType: EmbeddingInputType, embeddings: number[][]): Promise<void> {
		if (!this.#ready) throw new Error('Embedding cache is not initialized.')
		await this.#ready
		const records = inputs.map((input, index): EmbeddingCacheRecord | undefined => {
			const embedding = embeddings[index]
			if (!Array.isArray(embedding) || embedding.length === 0) return undefined
			return {
				key: buildEmbeddingCacheKey(input, inputType),
				embedding: new Float32Array(embedding),
				updatedAt: Date.now(),
			}
		}).filter((record): record is EmbeddingCacheRecord => !!record)
		if (!canUseIndexedDB()) {
			const cache = memoryCaches.get(this.databaseName)
			for (const record of records) cache?.items.set(record.key, record.embedding)
			return
		}
		const database = await openCogCoreDatabase(this.databaseName)
		try {
			const transaction = database.transaction(EMBEDDING_CACHE_STORE, 'readwrite')
			const store = transaction.objectStore(EMBEDDING_CACHE_STORE)
			for (const record of records) store.put(record)
			await transactionToPromise(transaction)
		} finally {
			database.close()
		}
	}

	async deleteInputs(inputs: EmbeddingInput[], inputType: EmbeddingInputType): Promise<void> {
		if (!this.#ready) return
		await this.#ready
		const keys = inputs.map((input) => buildEmbeddingCacheKey(input, inputType))
		if (!canUseIndexedDB()) {
			const cache = memoryCaches.get(this.databaseName)
			for (const key of keys) cache?.items.delete(key)
			return
		}
		const database = await openCogCoreDatabase(this.databaseName)
		try {
			const transaction = database.transaction(EMBEDDING_CACHE_STORE, 'readwrite')
			const store = transaction.objectStore(EMBEDDING_CACHE_STORE)
			for (const key of keys) store.delete(key)
			await transactionToPromise(transaction)
		} finally {
			database.close()
		}
	}

	async clear(): Promise<void> {
		if (!canUseIndexedDB()) {
			memoryCaches.delete(this.databaseName)
			this.#ready = undefined
			this.#model = ''
			return
		}
		const database = await openCogCoreDatabase(this.databaseName)
		try {
			const transaction = database.transaction([EMBEDDING_CACHE_STORE, COG_CORE_METADATA_STORE], 'readwrite')
			transaction.objectStore(EMBEDDING_CACHE_STORE).clear()
			transaction.objectStore(COG_CORE_METADATA_STORE).delete(MODEL_METADATA_KEY)
			await transactionToPromise(transaction)
		} finally {
			database.close()
		}
		this.#ready = undefined
		this.#model = ''
	}
}
