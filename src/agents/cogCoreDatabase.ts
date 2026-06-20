import { openDatabase } from './indexedDbUtils.js'

export const COG_CORE_DATABASE_NAME = 'cog-core'
export const COG_CORE_DATABASE_VERSION = 1
export const AGENT_SKILL_STORE = 'agentSkills'
export const EMBEDDING_CACHE_STORE = 'embeddingCache'
export const COG_CORE_METADATA_STORE = 'metadata'

export async function openCogCoreDatabase(databaseName = COG_CORE_DATABASE_NAME): Promise<IDBDatabase> {
	return await openDatabase({
		name: databaseName,
		version: COG_CORE_DATABASE_VERSION,
		upgrade(database, transaction) {
			const skillStore = database.objectStoreNames.contains(AGENT_SKILL_STORE)
				? transaction.objectStore(AGENT_SKILL_STORE)
				: database.createObjectStore(AGENT_SKILL_STORE, { keyPath: 'id' })
			if (!skillStore.indexNames.contains('triggerKey')) skillStore.createIndex('triggerKey', 'triggerKey', { unique: true })
			if (!skillStore.indexNames.contains('agentType')) skillStore.createIndex('agentType', 'agentType', { unique: false })
			if (!skillStore.indexNames.contains('entryPoint')) skillStore.createIndex('entryPoint', 'entryPoint', { unique: false })
			if (!skillStore.indexNames.contains('mode')) skillStore.createIndex('mode', 'mode', { unique: false })
			if (!skillStore.indexNames.contains('updatedAt')) skillStore.createIndex('updatedAt', 'updatedAt', { unique: false })
			if (!database.objectStoreNames.contains(EMBEDDING_CACHE_STORE)) {
				database.createObjectStore(EMBEDDING_CACHE_STORE, { keyPath: 'key' })
			}
			if (!database.objectStoreNames.contains(COG_CORE_METADATA_STORE)) {
				database.createObjectStore(COG_CORE_METADATA_STORE, { keyPath: 'key' })
			}
		},
	})
}
