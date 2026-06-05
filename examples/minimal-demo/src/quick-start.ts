import { ChatAgent, Provider, createCogCore, type ProviderChatCompletionRequest } from 'cog-core'
import { z } from 'zod'

type WorkspaceDoc = {
	id: string
	title: string
	excerpt: string
}

async function searchWorkspaceDocs(query: string): Promise<WorkspaceDoc[]> {
	return [
		{
			id: 'doc-1',
			title: 'Launch checklist',
			excerpt: `Example match for "${query}".`,
		},
	]
}

class DemoProvider extends Provider {
	readonly id = 'demo'

	async chatCompletion(request: ProviderChatCompletionRequest): Promise<Response> {
		const content = 'CogCore demo agent is running without a backend relay.'
		const usage = {
			prompt_tokens: 1,
			completion_tokens: 1,
			cached_tokens: 0,
			cost: 0,
		}

		if (request.stream) {
			return new Response([
				`data: ${JSON.stringify({
					choices: [{
						index: 0,
						delta: { content },
						finish_reason: null,
					}],
				})}\n\n`,
				`data: ${JSON.stringify({
					choices: [{
						index: 0,
						delta: {},
						finish_reason: 'stop',
					}],
					usage,
					cost: 0,
				})}\n\n`,
				'data: [DONE]\n\n',
			].join(''), {
				headers: { 'Content-Type': 'text/event-stream' },
			})
		}

		return new Response(JSON.stringify({
			id: 'demo-response',
			model: 'demo-model',
			object: 'chat.completion',
			created: Math.floor(Date.now() / 1000),
			choices: [{
				index: 0,
				message: {
					role: 'assistant',
					content,
				},
				finish_reason: 'stop',
			}],
			usage,
			cost: 0,
		}), {
			headers: { 'Content-Type': 'application/json' },
		})
	}
}

const cog = createCogCore({
	llm: {
		provider: new DemoProvider(),
		roles: {
			chat: { provider: 'demo', model: 'demo-model' },
			execute: { provider: 'demo', model: 'demo-model' },
			text: { provider: 'demo', model: 'demo-model' },
		},
	},
})

export const agent = new ChatAgent({
	cog,
	namespace: 'workspace-assistant',
	persistence: false,
	plan: false,
	systemPrompt: 'You help users work with the current workspace.',
})

agent.addTool({
	name: 'search_docs',
	description: 'Search workspace documents.',
	parameters: z.object({
		query: z.string().min(1),
	}).strict(),
	callback: async ({ query }) => {
		const matches = await searchWorkspaceDocs(query)
		return {
			forUser: `Found ${matches.length} document match${matches.length === 1 ? '' : 'es'}.`,
			forAI: { matches },
		}
	},
})

const reply = await agent.sendInstruction('Confirm the demo agent can answer without a backend server.')

console.log(reply.resultText)
