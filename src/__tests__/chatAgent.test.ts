import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

const { fetchMock } = vi.hoisted(() => ({
	fetchMock: vi.fn(),
}))

vi.mock('../../../shared/shared-services', () => ({
	AI_URL: 'https://example.test/ai',
	MEDIA_URL: 'https://example.test/media',
}))

vi.mock('../../../shared/shared-utils', () => ({
	Fetch: fetchMock,
	logger: {
		log: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		record: vi.fn(),
	},
}))

vi.mock('../../../shared/visionUtils', () => ({
	blobToDataUrl: vi.fn(),
	removeBackground: vi.fn(),
}))

import { AgentAssetStore } from '../agents/agent'
import { ChatAgent } from '../agents/chatAgent'
import { LLM, Provider, type ProviderChatCompletionRequest } from '../agents/llm'
import { WorkerAgent } from '../agents/workerAgent'
import { cogCore } from '../setup'
import { logger } from '../../../shared/shared-utils'

class DebugChatAgent extends ChatAgent {
	attachSubAgent(callId: string, label: string, agent: ChatAgent) {
		this.subAgents.setSubAgent({ callId, label, agent })
	}
}

class TestProvider extends Provider {
	readonly id = 'test-provider'
	requests: ProviderChatCompletionRequest[] = []

	async chatCompletion(request: ProviderChatCompletionRequest): Promise<Response> {
		this.requests.push(request)
		return new Response(JSON.stringify({
			id: 'chatcmpl-test',
			model: request.connection.model,
			object: 'chat.completion',
			created: 0,
			choices: [{
				index: 0,
				message: { role: 'assistant', content: 'provider ok' },
				finish_reason: 'stop',
			}],
			usage: {
				prompt_tokens: 1,
				completion_tokens: 2,
				cached_tokens: 0,
				cost: 0,
			},
		}))
	}
}

class ReturnToolProvider extends Provider {
	readonly id = 'return-provider'

	async chatCompletion(request: ProviderChatCompletionRequest): Promise<Response> {
		const hasToolResult = request.messages.some((message) => message.role === 'tool')
		return new Response(JSON.stringify({
			id: 'chatcmpl-return-test',
			model: request.connection.model,
			object: 'chat.completion',
			created: 0,
			choices: [{
				index: 0,
				message: hasToolResult
					? { role: 'assistant', content: 'done' }
					: {
						role: 'assistant',
						content: '',
						tool_calls: [{
							id: 'call-return',
							type: 'function',
							function: {
								name: 'return',
								arguments: JSON.stringify({
									response: {
										status: 'success',
										value: 42,
									},
								}),
							},
						}],
					},
				finish_reason: 'stop',
			}],
			usage: {
				prompt_tokens: 1,
				completion_tokens: 1,
				cached_tokens: 0,
				cost: 0,
			},
		}))
	}
}

describe('ChatAgent.addTool', () => {
	beforeEach(() => {
		cogCore.configure({
			llm: {
				roles: {
					chat: 'openai/gpt-5.4-mini',
					execute: 'openai/gpt-5.4-mini',
					text: 'openai/gpt-5.4-mini',
				},
			},
		})
		vi.clearAllMocks()
	})

	afterEach(() => {
		cogCore.reset()
	})

	it('defaults role providers from the configured Provider id', () => {
		const provider = new TestProvider()

		const snapshot = cogCore.configure({
			llm: {
				provider,
				roles: {
					chat: 'test-chat',
					execute: 'test-execute',
					text: 'test-text',
				},
			},
		})

		expect(snapshot.models.chat.provider).toBe(provider.id)
		expect(snapshot.models.execute.provider).toBe(provider.id)
		expect(snapshot.models.text.provider).toBe(provider.id)
	})

	it('configures role models and transports from one llm config', () => {
		const provider = new TestProvider()

		const snapshot = cogCore.configure({
			llm: {
				provider,
				baseUrl: '/ai',
				apiKey: 'test-key',
				roles: {
					chat: 'test-chat',
					execute: {
						model: 'test-execute',
						baseUrl: '/execute-ai',
					},
					text: {
						provider: 'text-route',
						model: 'test-text',
					},
				},
			},
		})

		expect(snapshot.provider).toBe(provider)
		expect(snapshot.models.chat).toMatchObject({ provider: provider.id, model: 'test-chat' })
		expect(snapshot.models.execute).toMatchObject({ provider: provider.id, model: 'test-execute' })
		expect(snapshot.models.text).toMatchObject({ provider: 'text-route', model: 'test-text' })
		expect(snapshot.transports.chat).toMatchObject({ baseUrl: '/ai', active: 'chat' })
		expect(snapshot.transports.execute).toMatchObject({ baseUrl: '/execute-ai', active: 'execute' })
		expect(snapshot.transports.text).toMatchObject({ baseUrl: '/ai', active: 'text' })
	})

	it('returns WorkerAgent return payload from sendInstruction', async () => {
		cogCore.configure({
			llm: {
				provider: new ReturnToolProvider(),
				roles: {
					chat: 'test-chat',
					execute: 'test-execute',
					text: 'test-text',
				},
			},
		})
		const worker = new WorkerAgent({
			llm: new LLM('test-execute'),
			persistence: false,
			systemPrompt: 'Return a structured result.',
		})
		worker.onReturn({
			parameters: z.object({
				status: z.string(),
				value: z.number(),
			}).strict(),
			callback: (response) => ({
				accepted: true,
				forUser: 'Returned.',
				forAI: response,
			}),
		})

		const result = await worker.sendInstruction('Return the answer.')

		expect(result.response).toEqual({ status: 'success', value: 42 })
	})

	it('routes chat completions through the configured Provider', async () => {
		const provider = new TestProvider()
		const llm = new LLM('openai/gpt-5.4-mini', 'system', {
			provider,
			transport: {
				llms: [{
					provider: 'openrouter',
					model: 'openai/gpt-5.4-mini',
				}],
			},
		})

		const result = await llm.nextMessage({ role: 'user', content: 'hello' })

		expect(result.resultText).toBe('provider ok')
		expect(provider.requests).toHaveLength(1)
		expect(provider.requests[0]).toMatchObject({
			connection: {
				provider: 'openrouter',
				model: 'openai/gpt-5.4-mini',
			},
			maxTokens: expect.any(Number),
		})
	})

	it('overrides duplicate tool names and warns', async () => {
		const agent = new ChatAgent({
			persistence: false,
		})

		agent.addTool({
			name: 'dup_tool',
			description: 'first',
			parameters: z.object({ text: z.string() }),
			callback: async () => ({ forUser: 'first', forAI: { status: 'first' } }),
		})

		agent.addTool({
			name: 'dup_tool',
			description: 'second',
			parameters: z.object({ text: z.string() }),
			callback: async () => ({ forUser: 'second', forAI: { status: 'second' } }),
		})

		const dupTools = agent.llm.tools.filter((tool) => tool.name === 'dup_tool')
		expect(dupTools).toHaveLength(1)
		expect(dupTools[0]?.description).toBe('second')
		expect(logger.warn).toHaveBeenCalledTimes(1)
		expect(logger.warn).toHaveBeenCalledWith('[ChatAgent.addTool] Duplicate tool name "dup_tool" found; overriding previous tool.')

		const result = await dupTools[0]!.callback(
			{ text: 'hello', call_id: 'test-call' } as any,
			{ stopSignal: new AbortController().signal, setToolState: () => undefined, setSubAgent: () => undefined },
		)
		expect(result.role).toBe('tool')
		const payload = JSON.parse(result.content)
		expect(payload.forUser).toBe('second')
	})

	it('adds attached asset names into user context when sending a message with images', async () => {
		const agent = new ChatAgent({
			persistence: false,
		})
		vi.spyOn(agent as any, 'prepareImagesForModel').mockResolvedValue(['asset.png', 'folder/diagram.png'])
		const nextMessageSpy = vi.spyOn(agent, 'nextMessage').mockResolvedValue({
			role: 'assistant',
			content: 'ok',
		} as any)

		await agent.sendUserMessage('Review these assets', {
			context: 'Existing context',
			images: ['asset.png', 'folder/diagram.png'],
		})

		expect(nextMessageSpy).toHaveBeenCalledTimes(1)
		const [message, options] = nextMessageSpy.mock.calls[0] ?? []
		expect(options).toMatchObject({ syncHistoryFromMessages: false })
		expect(nextMessageSpy).toHaveBeenCalledWith(expect.objectContaining({
			role: 'user',
			instruction: 'Review these assets',
			context: 'Existing context\n\nAttached image assets (2):\n- asset.png\n- diagram.png',
			images: ['asset.png', 'folder/diagram.png'],
		}), options)
	})

	it('lists image assets from a shared asset store across parent and child agents', async () => {
		const sharedAssetStore = new AgentAssetStore({
			namespace: 'shared-assets',
			persistence: false,
		})
		const parent = new ChatAgent({
			namespace: 'parent-agent',
			persistence: false,
			assetStore: sharedAssetStore,
		})
		const child = new ChatAgent({
			namespace: 'child-agent',
			persistence: false,
			assetStore: sharedAssetStore,
		})

		const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0QAAAABJRU5ErkJggg=='
		const saved = await parent.assetStore.saveAsset({
			name: 'shared.png',
			url: pixel,
			cacheUploadUrl: true,
		})

		expect(saved.name).toBe('shared.png')
		expect(await child.assetStore.hasAsset('shared.png')).toBe(true)
		expect(child.backend.listAssetNames({ mimePrefix: 'image/' })).toContain('shared.png')
	})

	it('preserves active subagent stats when stopping a run', () => {
		const parent = new DebugChatAgent({
			persistence: false,
		})
		const child = new ChatAgent({
			persistence: false,
		})
		Object.assign(parent.stats, {
			inputTokens: 10,
			outputTokens: 2,
			cached_tokens: 1,
			totalCost: 0.01,
		})
		Object.assign(child.stats, {
			inputTokens: 20,
			outputTokens: 5,
			cached_tokens: 3,
			totalCost: 0.02,
		})
		parent.attachSubAgent('call-1', 'Child', child)

		expect(parent.getAggregatedStats()).toEqual({
			inputTokens: 30,
			outputTokens: 7,
			cached_tokens: 4,
			totalCost: 0.03,
		})

		parent.stop()

		expect(parent.getAggregatedStats()).toEqual({
			inputTokens: 30,
			outputTokens: 7,
			cached_tokens: 4,
			totalCost: 0.03,
		})
	})
})

