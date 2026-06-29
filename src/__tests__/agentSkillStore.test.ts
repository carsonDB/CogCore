import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	addAgentSkillItems,
	applyAgentSkillMutations,
	clearAgentSkillStore,
	getAgentSkillStoreSnapshot,
	initializeAgentSkillStore,
	listAgentSkillItems,
	searchAgentSkills,
	type AgentSkillItem,
} from '../agents/agentSkillStore.js'
import { EmbeddingCache } from '../agents/embeddingCache.js'
import { Provider } from '../agents/llm.js'
import { createCogCore, type CogCore } from '../setup.js'

class TestProvider extends Provider {
	readonly id = 'test'
	async chatCompletion(): Promise<Response> {
		throw new Error('Chat completion is not used in skill-store tests.')
	}
}

let databaseSequence = 0
const usedCogs: CogCore[] = []

function makeItem(query: string, updatedAt = Date.now()): AgentSkillItem {
	return {
		id: `code-agent\nworkspace\nwrite\n${query.toLowerCase()}`,
		agentType: 'code-agent',
		entryPoint: 'workspace',
		mode: 'write',
		query,
		skill: `Use the verified ${query} workflow.`,
		createdAt: updatedAt,
		updatedAt,
	}
}

function createTestCog(args: {
	maxItems?: number
	seed?: { version: number; items: AgentSkillItem[] }
	model?: string
	embed?: (texts: string[], inputType: 'document' | 'query') => number[][]
} = {}): CogCore {
	const databaseName = `cog-core-test-${databaseSequence}`
	const cog = createCogCore({
		llm: {
			provider: new TestProvider(),
			roles: {
				chat: { provider: 'test', model: 'chat' },
				worker: { provider: 'test', model: 'worker' },
				text: { provider: 'test', model: 'text' },
			},
		},
		...(args.embed ? {
			embedding: {
				provider: 'openrouter' as const,
				model: args.model ?? 'test-embedding',
				embed: ({ contents, inputType }) => args.embed!(
					contents.map((content) => content.type === 'text' ? content.text : ''),
					inputType,
				),
			},
		} : {}),
		skills: {
			databaseName,
			maxItems: args.maxItems ?? 10_000,
			...(args.seed ? { seed: { load: async () => args.seed! } } : {}),
		},
	})
	usedCogs.push(cog)
	return cog
}

afterEach(async () => {
	for (const cog of usedCogs.splice(0)) await clearAgentSkillStore(cog)
	databaseSequence += 1
	vi.restoreAllMocks()
})

describe('IndexedDB agent skill store', () => {
	it('initializes from a seed and replaces the store when the seed version changes', async () => {
		const first = createTestCog({ seed: { version: 1, items: [makeItem('first seed')] } })
		await initializeAgentSkillStore(first)
		await addAgentSkillItems({
			cog: first,
			items: [{
				agentType: 'code-agent',
				entryPoint: 'workspace',
				mode: 'write',
				query: 'locally learned',
				skill: 'This item should be replaced by the next seed version.',
			}],
		})
		expect(await listAgentSkillItems(first)).toHaveLength(2)

		const second = createCogCore({
			...first.snapshot,
			llm: {
				provider: first.provider,
				roles: {
					chat: first.getRole('chat'),
					worker: first.getRole('worker'),
					text: first.getRole('text'),
				},
			},
			skills: {
				databaseName: first.skills!.databaseName,
				maxItems: 10_000,
				seed: { load: async () => ({ version: 2, items: [makeItem('second seed')] }) },
			},
		})
		usedCogs.push(second)
		await initializeAgentSkillStore(second)

		expect((await listAgentSkillItems(second)).map((item) => item.query)).toEqual(['second seed'])
	})

	it('prunes overflow in a batch using updatedAt ordering', async () => {
		const cog = createTestCog({ maxItems: 10 })
		await addAgentSkillItems({
			cog,
			items: Array.from({ length: 11 }, (_, index) => ({
				agentType: 'code-agent',
				entryPoint: 'workspace',
				mode: 'write',
				query: `skill ${index}`,
				skill: `Use workflow ${index}.`,
			})),
		})

		const snapshot = await getAgentSkillStoreSnapshot(cog)
		expect(snapshot.maxItems).toBe(10)
		expect(snapshot.count).toBe(9)
	})

	it('updates an existing canonical skill by id without adding a duplicate', async () => {
		const cog = createTestCog()
		const [saved] = await addAgentSkillItems({
			cog,
			items: [{
				agentType: 'code-agent',
				entryPoint: 'workspace',
				mode: 'write',
				query: 'set shape outline',
				skill: 'Use the original outline workflow.',
			}],
		})

		await applyAgentSkillMutations({
			cog,
			mutations: [{
				action: 'upsert',
				id: saved!.id,
				item: {
					agentType: 'code-agent',
					entryPoint: 'workspace',
					mode: 'write',
					query: 'set shape outline',
					skill: 'Use shape.stroke with the verified color and width fields.',
				},
			}],
		})

		const items = await listAgentSkillItems(cog)
		expect(items).toHaveLength(1)
		expect(items[0]).toMatchObject({
			id: saved!.id,
			query: 'set shape outline',
			skill: 'Use shape.stroke with the verified color and width fields.',
		})
	})

	it('updates and deletes canonical skills by scoped query without exposing the internal id', async () => {
		const cog = createTestCog()
		await addAgentSkillItems({
			cog,
			items: [{
				agentType: 'code-agent',
				entryPoint: 'workspace',
				mode: 'write',
				query: 'set shape outline',
				skill: 'Use the original outline workflow.',
			}],
		})

		await applyAgentSkillMutations({
			cog,
			mutations: [{
				action: 'upsert',
				item: {
					agentType: 'code-agent',
					entryPoint: 'workspace',
					mode: 'write',
					query: 'set shape outline',
					skill: 'Use shape.stroke with the verified color and width fields.',
				},
			}],
		})

		expect(await listAgentSkillItems(cog)).toHaveLength(1)
		expect((await listAgentSkillItems(cog))[0]?.skill)
			.toBe('Use shape.stroke with the verified color and width fields.')

		await applyAgentSkillMutations({
			cog,
			mutations: [{
				action: 'delete',
				agentType: 'code-agent',
				entryPoint: 'workspace',
				mode: 'write',
				query: 'set shape outline',
			}],
		})

		expect(await listAgentSkillItems(cog)).toEqual([])
	})

	it('uses exact and fuzzy search before semantic fallback', async () => {
		const embed = vi.fn((texts: string[]) => texts.map(() => [1, 0, 0]))
		const cog = createTestCog({ embed })
		await addAgentSkillItems({
			cog,
			items: [{
				agentType: 'code-agent',
				entryPoint: 'workspace',
				mode: 'write',
				query: 'update quarterly revenue chart',
				skill: 'Use the chart data update path.',
			}],
		})

		expect((await searchAgentSkills({ cog, query: 'update quarterly revenue chart' }))[0]?.query)
			.toBe('update quarterly revenue chart')
		expect((await searchAgentSkills({ cog, query: 'update quaterly revenue chart' }))[0]?.query)
			.toBe('update quarterly revenue chart')
		expect(embed).not.toHaveBeenCalled()

		expect(await searchAgentSkills({ cog, query: 'zzzzzz semantic fallback' })).toHaveLength(1)
		expect(embed).toHaveBeenCalled()
	})

	it('clears generalized embedding cache entries when the model label changes', async () => {
		const databaseName = `embedding-cache-test-${databaseSequence}`
		const input = [{ type: 'text' as const, text: 'cached document' }]
		const first = new EmbeddingCache(databaseName)
		await first.initialize('provider:model-a:v1')
		await first.putMany(input, 'document', [[1, 2, 3]])
		expect(await first.getMany(input, 'document')).toEqual([[1, 2, 3]])

		const second = new EmbeddingCache(databaseName)
		await second.initialize('provider:model-b:v1')
		expect(await second.getMany(input, 'document')).toEqual([undefined])
		await second.clear()
	})

	it('bounds missing document embeddings during one semantic fallback', async () => {
		const documentBatchSizes: number[] = []
		const cog = createTestCog({
			embed: (texts, inputType) => {
				if (inputType === 'document') documentBatchSizes.push(texts.length)
				return texts.map(() => [1, 0, 0])
			},
		})
		await addAgentSkillItems({
			cog,
			items: Array.from({ length: 400 }, (_, index) => ({
				agentType: 'code-agent',
				entryPoint: 'workspace',
				mode: 'write',
				query: `workflow item ${index}`,
				skill: `Use operation ${index}.`,
			})),
		})

		await searchAgentSkills({ cog, query: 'no lexical overlap whatsoever', limit: 4 })

		expect(documentBatchSizes.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(256)
	})
})
