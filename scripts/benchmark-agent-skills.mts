import 'fake-indexeddb/auto'
import { performance } from 'node:perf_hooks'

import {
	clearAgentSkillStore,
	initializeAgentSkillStore,
	searchAgentSkills,
	type AgentSkillItem,
} from '../src/agents/agentSkillStore.js'
import { Provider } from '../src/agents/llm.js'
import { createCogCore } from '../src/setup.js'

class BenchmarkProvider extends Provider {
	readonly id = 'benchmark'
	async chatCompletion(): Promise<Response> {
		throw new Error('Chat completion is not used by the skill benchmark.')
	}
}

const now = Date.now()
const items: AgentSkillItem[] = Array.from({ length: 10_000 }, (_, index) => ({
	id: `code-agent\nbenchmark\nwrite\nupdate chart series ${index}`,
	agentType: index % 3 === 0 ? 'api-agent' : 'code-agent',
	entryPoint: 'benchmark',
	mode: index % 2 === 0 ? 'write' : 'read',
	query: `update quarterly chart series ${index}`,
	skill: `Use verified chart workflow ${index} and preserve the existing layout.`,
	createdAt: now - index,
	updatedAt: now - index,
}))

const cog = createCogCore({
	llm: {
		provider: new BenchmarkProvider(),
		roles: {
			chat: { provider: 'benchmark', model: 'benchmark' },
			execute: { provider: 'benchmark', model: 'benchmark' },
			text: { provider: 'benchmark', model: 'benchmark' },
		},
	},
	skills: {
		databaseName: 'cog-core-skill-benchmark',
		maxItems: 10_000,
		seed: { load: async () => ({ version: 1, items }) },
	},
})

await clearAgentSkillStore(cog)
const initializeStart = performance.now()
await initializeAgentSkillStore(cog)
const initializeMs = performance.now() - initializeStart

const exactStart = performance.now()
for (let index = 0; index < 20; index += 1) {
	await searchAgentSkills({ cog, query: 'update quarterly chart series 7500', limit: 4 })
}
const exactAverageMs = (performance.now() - exactStart) / 20

const fuzzyStart = performance.now()
for (let index = 0; index < 20; index += 1) {
	await searchAgentSkills({ cog, query: 'update quaterly chart series 7500', limit: 4 })
}
const fuzzyAverageMs = (performance.now() - fuzzyStart) / 20

console.log(JSON.stringify({
	records: items.length,
	initializeMs: Number(initializeMs.toFixed(2)),
	exactAverageMs: Number(exactAverageMs.toFixed(2)),
	fuzzyAverageMs: Number(fuzzyAverageMs.toFixed(2)),
}, null, 2))

await clearAgentSkillStore(cog)
