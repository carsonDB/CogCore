import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { AgentAssetStore } from '../agents/agent.js'
import { addAgentSkillItems, clearAgentSkillStore, searchAgentSkills } from '../agents/agentSkillStore.js'
import { ChatAgent } from '../agents/chatAgent.js'
import { LLM, Provider, type ProviderChatCompletionRequest } from '../agents/llm.js'
import { WorkerAgent } from '../agents/workerAgent.js'
import { createCogCore, cogCore, type CogCore } from '../setup.js'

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

function createTestCog(provider: Provider = new TestProvider()): CogCore {
	return createCogCore({
		llm: {
			provider,
			roles: {
				chat: { provider: provider.id, model: 'test-chat' },
				worker: { provider: provider.id, model: 'test-worker' },
				text: { provider: provider.id, model: 'test-text' },
			},
		},
	})
}

describe('ChatAgent.addTool', () => {
	beforeEach(async () => {
		vi.clearAllMocks()
		await clearAgentSkillStore()
	})

	afterEach(async () => {
		cogCore.reset()
		await clearAgentSkillStore()
		vi.unstubAllGlobals()
	})

	it('rejects legacy global configure with migration guidance', () => {
		expect(() => cogCore.configure()).toThrow('createCogCore(config)')
	})

	it('requires explicit role providers instead of defaulting from the Provider id', () => {
		const provider = new TestProvider()

		expect(() => createCogCore({
			llm: {
				provider,
				roles: {
					chat: 'test-chat',
					worker: 'test-worker',
					text: 'test-text',
				},
			},
		})).toThrow('LLM role "chat" requires an explicit provider and model object.')
	})

	it('configures role models and transports from one llm config', () => {
		const provider = new TestProvider()

		const snapshot = createCogCore({
			llm: {
				provider,
				transport: {
					baseUrl: '/ai',
					apiKey: 'test-key',
				},
				roles: {
					chat: {
						provider: provider.id,
						model: 'test-chat',
					},
					worker: {
						provider: provider.id,
						model: 'test-worker',
						transport: { baseUrl: '/worker-ai' },
					},
					text: {
						provider: 'text-route',
						model: 'test-text',
					},
				},
			},
		}).snapshot

		expect(snapshot.provider).toBe(provider)
		expect(snapshot.models.chat).toMatchObject({ provider: provider.id, model: 'test-chat' })
		expect(snapshot.models.worker).toMatchObject({ provider: provider.id, model: 'test-worker' })
		expect(snapshot.models.text).toMatchObject({ provider: 'text-route', model: 'test-text' })
		expect(snapshot.transports.chat).toMatchObject({ baseUrl: '/ai', active: 'chat' })
		expect(snapshot.transports.worker).toMatchObject({ baseUrl: '/worker-ai', active: 'worker' })
		expect(snapshot.transports.text).toMatchObject({ baseUrl: '/ai', active: 'text' })
	})

	it('requires only chat and resolves optional roles through ordered fallbacks', () => {
		const provider = new TestProvider()
		expect(() => createCogCore({
			llm: {
				provider,
				roles: {},
			},
		} as any)).toThrow('requires the "chat" LLM role')

		const cog = createCogCore({
			llm: {
				provider,
				roles: {
					chat: { provider: provider.id, model: 'chat-only' },
				},
			},
		})

		expect(cog.hasRole('chat')).toBe(true)
		expect(cog.hasRole('worker')).toBe(false)
		expect(cog.resolveLLM(['code', 'worker', 'chat']).model).toBe('chat-only')
		expect(new WorkerAgent({ cog }).llm.model).toBe('chat-only')
	})

	it('supports application-defined roles and custom worker fallback chains', () => {
		const provider = new TestProvider()
		const cog = createCogCore({
			llm: {
				provider,
				roles: {
					chat: { provider: provider.id, model: 'chat-model' },
					reviewer: {
						provider: provider.id,
						model: 'review-model',
						label: 'Reviewer',
						description: 'Checks application-specific output.',
					},
				},
			},
		})
		const preferred = new WorkerAgent({
			cog,
			llm: cog.resolveLLM(['reviewer', 'worker', 'chat']),
		})
		const fallback = new WorkerAgent({
			cog,
			llm: cog.resolveLLM(['missing-role', 'chat']),
		})

		expect(cog.getRole('reviewer')).toMatchObject({
			role: 'reviewer',
			label: 'Reviewer',
			model: 'review-model',
		})
		expect(preferred.llm.model).toBe('review-model')
		expect(fallback.llm.model).toBe('chat-model')
	})

	it('keeps two cog instances independent in one process', () => {
		const providerA = new TestProvider()
		const providerB = new TestProvider()
		const first = createCogCore({
			llm: {
				provider: providerA,
				roles: {
					chat: { provider: providerA.id, model: 'chat-a' },
					worker: { provider: providerA.id, model: 'worker-a' },
					text: { provider: providerA.id, model: 'text-a' },
				},
			},
		})
		const second = createCogCore({
			llm: {
				provider: providerB,
				roles: {
					chat: { provider: providerB.id, model: 'chat-b' },
					worker: { provider: providerB.id, model: 'worker-b' },
					text: { provider: providerB.id, model: 'text-b' },
				},
			},
		})

		expect(first.resolveLLM('worker').model).toBe('worker-a')
		expect(second.resolveLLM('worker').model).toBe('worker-b')
		expect(first.provider).toBe(providerA)
		expect(second.provider).toBe(providerB)
	})

	it('requires a resolved or explicit llm when no cog runtime is supplied', () => {
		expect(() => new ChatAgent({ persistence: false })).toThrow('cog.resolveLLM')
		expect(() => new WorkerAgent({
			llm: new LLM('explicit-model'),
			persistence: false,
		})).not.toThrow()
	})

	it('creates a root session with an asset store by default', () => {
		const agent = new ChatAgent({
			cog: createTestCog(),
			persistence: false,
		})

		expect(agent.session.backend).toBe(agent.backend)
		expect(agent.assetStore).toBeInstanceOf(AgentAssetStore)
	})

	it('subAgent inherits cog and session by default and supports explicit overrides', async () => {
		const parentCog = createTestCog()
		const childCog = createTestCog()
		const overrideSession = new ChatAgent({
			cog: parentCog,
			namespace: 'override-session',
			persistence: false,
		}).session
		const parent = new ChatAgent({
			cog: parentCog,
			persistence: false,
		})
		const seen: Array<{ cog?: CogCore; session: unknown }> = []

		parent.addTool({
			name: 'make_children',
			description: 'Create child agents.',
			parameters: z.object({}),
			callback: async (_args, { subAgent }) => {
				const inherited = subAgent(WorkerAgent, { persistence: false })
				const overridden = subAgent(WorkerAgent, {
					cog: childCog,
					session: overrideSession,
					persistence: false,
				})
				seen.push(
					{ cog: inherited.cog, session: inherited.session },
					{ cog: overridden.cog, session: overridden.session },
				)
				return { forUser: 'children created', forAI: { ok: true } }
			},
		})

		const tool = parent.llm.tools.find((item) => item.name === 'make_children')
		expect(tool).toBeTruthy()
		await tool!.callback({ call_id: 'call-subagent' }, {
			stopSignal: parent.stopController.signal,
			setToolState: () => undefined,
			setSubAgent: () => undefined,
		})

		expect(seen[0]).toEqual({ cog: parentCog, session: parent.session })
		expect(seen[1]).toEqual({ cog: childCog, session: overrideSession })
		expect(parent.getSubAgentTree('call-subagent').map(node => node.label)).toEqual(['WorkerAgent'])
	})

	it('keeps sendInstruction context as instruction context', async () => {
		const agent = new WorkerAgent({
			cog: createTestCog(),
			persistence: false,
		})
		const nextMessageSpy = vi.spyOn(agent, 'nextMessage').mockImplementation(async () => {
			agent.setReturnedValue({ ok: true })
			return {
				resultText: 'ok',
				usage: { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 },
				info: undefined,
			} as any
		})

		await agent.sendInstruction('Do it', { context: 'Instruction-only context' })

		expect(nextMessageSpy).toHaveBeenCalledWith(expect.objectContaining({
			role: 'user',
			instruction: 'Do it',
			context: 'Instruction-only context',
		}))
	})

	it('merges onInitialContext output into the first instruction only', async () => {
		const agent = new WorkerAgent({
			cog: createTestCog(),
			persistence: false,
		})
		agent.onInitialContext(({ instruction, context }) => {
			expect(instruction).toBe('Do it')
			expect(context).toEqual({ context: 'Caller context' })
			return { context: 'Loaded initial context' }
		})
		const nextMessageSpy = vi.spyOn(agent, 'nextMessage').mockImplementation(async () => {
			agent.setReturnedValue({ ok: true })
			return {
				resultText: 'ok',
				usage: { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 },
				info: undefined,
			} as any
		})

		await agent.sendInstruction('Do it', { context: 'Caller context' })
		await agent.sendInstruction('Do it again', { context: 'Second context' })

		expect(nextMessageSpy).toHaveBeenNthCalledWith(1, expect.objectContaining({
			role: 'user',
			instruction: 'Do it',
			context: 'Loaded initial context\n\nCaller context',
		}))
		expect(nextMessageSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({
			role: 'user',
			instruction: 'Do it again',
			context: 'Second context',
		}))
	})

	it('binds onInitialContext subagents with inherited runtime context', async () => {
		const parentCog = createTestCog()
		const parent = new WorkerAgent({
			cog: parentCog,
			persistence: false,
		})
		const seen: Array<{ cog?: CogCore; session: unknown; labels: string[] }> = []
		parent.onInitialContext(({ subAgent }) => {
			const child = subAgent(WorkerAgent, {})
			seen.push({
				cog: child.cog,
				session: child.session,
				labels: parent.getSubAgentTree().map(node => node.label),
			})
			return { context: 'Subagent-loaded context' }
		})
		vi.spyOn(parent, 'nextMessage').mockImplementation(async () => {
			parent.setReturnedValue({ ok: true })
			return {
				resultText: 'ok',
				usage: { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 },
				info: undefined,
			} as any
		})

		await parent.sendInstruction('Do it')

		expect(seen).toEqual([{
			cog: parentCog,
			session: parent.session,
			labels: ['WorkerAgent'],
		}])
	})

	it('returns WorkerAgent return payload from sendInstruction', async () => {
		const cog = createTestCog(new ReturnToolProvider())
		const worker = new WorkerAgent({
			cog,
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

	it('uses the default WorkerAgent return tool when onReturn is not configured', async () => {
		const cog = createTestCog(new ReturnToolProvider())
		const worker = new WorkerAgent({
			cog,
			persistence: false,
			systemPrompt: 'Return a structured result.',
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

	it('keeps stop signal aborted until the next LLM request starts', async () => {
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

		llm.close()

		expect(llm.stopController.signal.aborted).toBe(true)

		await llm.nextMessage({ role: 'user', content: 'hello after stop' })

		expect(provider.requests[0]?.signal?.aborted).toBe(false)
		expect(llm.stopController.signal.aborted).toBe(false)
	})

	it('overrides duplicate tool names and warns', async () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
		const agent = new ChatAgent({
			cog: createTestCog(),
			persistence: false,
			debug: true,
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
		expect(warnSpy).toHaveBeenCalledTimes(1)
		expect(warnSpy).toHaveBeenCalledWith('[ChatAgent.addTool] Duplicate tool name "dup_tool" found; overriding previous tool.')

		const result = await dupTools[0]!.callback(
			{ text: 'hello', call_id: 'test-call' } as any,
			{ stopSignal: new AbortController().signal, setToolState: () => undefined, setSubAgent: () => undefined },
		)
		expect(result.role).toBe('tool')
		const payload = JSON.parse(result.content)
		expect(payload.forUser).toBe('second')
	})

	it('includes the resolved llm in debug message logs', () => {
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
		const agent = new ChatAgent({
			cog: createTestCog(),
			persistence: false,
			debug: true,
		})
		const messages = [{ role: 'user' as const, instruction: 'hello' }]

		agent.setMessages(messages)

		expect(logSpy).toHaveBeenCalledWith(
			'[ChatAgent] {test-chat}',
			messages,
		)
	})

	it('adds attached asset names into user context when sending a message with images', async () => {
		const agent = new ChatAgent({
			cog: createTestCog(),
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
			context: expect.stringContaining('Existing context\n\nAttached image assets (2):\n- asset.png\n- diagram.png'),
			images: ['asset.png', 'folder/diagram.png'],
		}), options)
	})

	it('lists image assets from a shared asset store across parent and child agents', async () => {
		const sharedAssetStore = new AgentAssetStore({
			namespace: 'shared-assets',
			persistence: false,
		})
		const parent = new ChatAgent({
			cog: createTestCog(),
			namespace: 'parent-agent',
			persistence: false,
			assetStore: sharedAssetStore,
		})
		const child = new ChatAgent({
			cog: createTestCog(),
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
			cog: createTestCog(),
			persistence: false,
		})
		const child = new ChatAgent({
			cog: createTestCog(),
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

	it('keeps stop idle when the transcript ends with stale assistant tool calls', () => {
		const agent = new ChatAgent({
			cog: createTestCog(),
			persistence: false,
		})
		agent.setMessages([
			{ role: 'user', instruction: 'edit the svg' },
			{
				role: 'assistant',
				content: '',
				toolCalls: [{
					id: 'call-stale',
					type: 'function',
					function: {
						name: 'work_with_selected_svg',
						arguments: '{}',
					},
				}],
			},
		])

		expect(agent.state.status).toBe('tool_calls')

		agent.stop()

		expect(agent.state.status).toBe('idle')
	})

	it('hydrates persisted chats without dangling assistant tool-call turns', () => {
		const storage = new Map<string, string>()
		vi.stubGlobal('localStorage', {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => {
				storage.set(key, value)
			},
			removeItem: (key: string) => {
				storage.delete(key)
			},
		})
		localStorage.setItem('stale-chat', JSON.stringify({
			messages: [
				{ role: 'user', instruction: 'edit the svg' },
				{
					role: 'assistant',
					content: '',
					toolCalls: [{
						id: 'call-stale',
						type: 'function',
						function: {
							name: 'work_with_selected_svg',
							arguments: '{}',
						},
					}],
				},
			],
			assetUploadUrlsByName: {},
		}))

		const agent = new ChatAgent({
			cog: createTestCog(),
			namespace: 'stale-chat',
			persistence: true,
		})

		expect(agent.state.status).toBe('idle')
		expect(agent.messages).toEqual([{ role: 'user', instruction: 'edit the svg' }])
	})

	it('uses local CogCore embedding config for semantic skill search', async () => {
		await addAgentSkillItems({
			items: [{
				agentType: 'slide-agent',
				entryPoint: 'slideAgent',
				mode: 'edit',
				query: 'make a quarterly revenue slide',
				skill: 'Use the revenue chart update path.',
			}],
		})
		const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body ?? '{}'))
			const inputCount = Array.isArray(body.input) ? body.input.length : 1
			return new Response(JSON.stringify({
				object: 'list',
				model: body.model,
				data: Array.from({ length: inputCount }, (_, index) => ({
					object: 'embedding',
					index,
					embedding: [1, index + 1, 0],
				})),
				usage: { total_tokens: 1 },
			}))
		})
		vi.stubGlobal('fetch', fetchSpy)
		const cog = createCogCore({
			llm: {
				provider: new TestProvider(),
				roles: {
					chat: { provider: 'test-provider', model: 'test-chat' },
					worker: { provider: 'test-provider', model: 'test-worker' },
					text: { provider: 'test-provider', model: 'test-text' },
				},
			},
			embedding: {
				baseUrl: '/ai',
				provider: 'openrouter',
				model: 'openai/text-embedding-3-small',
				apiKey: 'openrouter-key',
			},
		})

		const matches = await searchAgentSkills({
			query: 'zzzzzz',
			preferredAgentType: 'slide-agent',
			limit: 1,
			cog,
		})

		expect(matches).toHaveLength(1)
		expect(fetchSpy).toHaveBeenCalled()
		expect(fetchSpy).toHaveBeenCalledWith('/ai', expect.objectContaining({
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
		}))
		const firstBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body ?? '{}'))
		expect(firstBody).toMatchObject({
			service: 'embedding',
			provider: 'openrouter',
			model: 'openai/text-embedding-3-small',
			apiKey: 'openrouter-key',
		})
	})
})

