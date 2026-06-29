import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
	apiAgentCreateMock,
	apiAgentSendInstructionMock,
	apiAgentClearMock,
	apiAgentOnUpdateMock,
	apiAgentOnStreamMock,
} = vi.hoisted(() => ({
	apiAgentCreateMock: vi.fn(),
	apiAgentSendInstructionMock: vi.fn(),
	apiAgentClearMock: vi.fn(),
	apiAgentOnUpdateMock: vi.fn(),
	apiAgentOnStreamMock: vi.fn(),
}))

vi.mock('../agents/apiAgent.js', () => ({
	ApiAgent: {
		create: apiAgentCreateMock,
	},
}))

import { CodeAgent } from '../agents/codeAgent.js'
import { addAgentSkillItems, clearAgentSkillStore } from '../agents/agentSkillStore.js'
import { AgentBase } from '../agents/agent.js'
import { LLM } from '../agents/llm.js'
import { SkillAgent } from '../agents/skillAgent.js'
import { createCogCore } from '../setup.js'

function createCodeAgent(overrides: Record<string, unknown> = {}): CodeAgent {
	const {
		api,
		systemPrompt,
		debug,
		persistence,
		maxToolCalling,
		buildApiPayload,
		...legacyApiOverrides
	} = overrides
	const agent = new CodeAgent({
		llm: new LLM('openai/gpt-5.4-mini'),
		api: {
			entryPoint: 'compileTestAgent',
			sandbox: vi.fn(() => {
				throw new Error('Sandbox should not be called in CodeAgent tool tests')
			}) as any,
			...legacyApiOverrides,
			...(api as Record<string, unknown> | undefined),
		},
		systemPrompt: systemPrompt as any,
		debug: debug as any,
		persistence: persistence as any,
		maxToolCalling: maxToolCalling as any,
		buildApiPayload: buildApiPayload as any,
	})
	vi.spyOn((agent as any).sandboxClient, 'execWithBuildApi').mockResolvedValue({
		value: undefined,
		logs: [],
	} as any)
	return agent
}

function getTool(agent: CodeAgent, name: string) {
	const tool = agent.llm.tools.find(item => item.name === name)
	expect(tool).toBeDefined()
	return tool!
}

async function invokeTool(agent: CodeAgent, name: string, args: Record<string, unknown> = {}) {
	const result = await getTool(agent, name).callback({
		call_id: `${name}-call`,
		...args,
	}, {
		stopSignal: new AbortController().signal,
		setToolState: () => {},
		setSubAgent: () => {},
	})
	return JSON.parse(String(result.content ?? '{}')) as {
		forUser?: string
		forAI?: unknown
	}
}

beforeEach(async () => {
	await clearAgentSkillStore()
	apiAgentCreateMock.mockReset()
	apiAgentSendInstructionMock.mockReset()
	apiAgentClearMock.mockReset()
	apiAgentOnUpdateMock.mockReset()
	apiAgentOnStreamMock.mockReset()
	apiAgentOnUpdateMock.mockImplementation(() => () => {})
	apiAgentOnStreamMock.mockImplementation(() => () => {})
	apiAgentCreateMock.mockResolvedValue({
		messages: [],
		stats: { inputTokens: 0, outputTokens: 0, cached_tokens: 0, totalCost: 0 },
		onUpdate: apiAgentOnUpdateMock,
		onStream: apiAgentOnStreamMock,
		clear: apiAgentClearMock,
		sendInstruction: apiAgentSendInstructionMock.mockResolvedValue({ resultText: JSON.stringify({ ok: true, detail: 'API details' }) }),
	})
})

function getSummaryEnvelope(forAI: unknown) {
	return forAI as {
		messageId?: string
		kind?: string
		toolName?: string
		ok?: boolean
		response?: unknown
		result?: Record<string, unknown>
		data?: Record<string, unknown>
		state?: Record<string, unknown>
		test?: Record<string, unknown>
	}
}

describe('CodeAgent tools', () => {
	it('prefers code, then worker, then required chat', () => {
		const api = {
			entryPoint: 'compileTestAgent',
			sandbox: vi.fn(() => {
				throw new Error('Sandbox should not be called while resolving model roles')
			}) as any,
		}
		const specialized = new CodeAgent({
			cog: createCogCore({
				llm: {
					roles: {
						chat: { provider: 'openrouter', model: 'chat-model' },
						worker: { provider: 'openrouter', model: 'worker-model' },
						code: { provider: 'openrouter', model: 'code-model' },
					},
				},
			}),
			api,
		})
		const fallback = new CodeAgent({
			cog: createCogCore({
				llm: {
					roles: {
						chat: { provider: 'openrouter', model: 'chat-model' },
					},
				},
			}),
			api,
		})

		expect(specialized.llm.model).toBe('code-model')
		expect(fallback.llm.model).toBe('chat-model')
	})

	it('registers the new tool contract and not the legacy tool names', () => {
		const agent = createCodeAgent()
		const toolNames = agent.llm.tools.map((tool) => tool.name)

		expect(toolNames).toEqual(expect.arrayContaining([
			'explore_api',
			'write_code',
			'edit_code',
			'read_code_file',
			'read_semantic_snapshot',
			'return',
		]))
		expect(toolNames).not.toContain('query_api_specifications')
		expect(toolNames).not.toContain('apply_code')
		expect(toolNames).not.toContain('read_patch')
		expect(agent.llm.systemPrompt).toContain('Use the sandbox console for diagnostics, for example console.log(...args), console.warn(...args), and console.error(...args).')
		expect(agent.llm.systemPrompt).toContain('Write JavaScript code in tool call payload.')
		expect(agent.llm.systemPrompt).toContain('Do not use top-level await/async. No imports are allowed.')
		expect(agent.llm.systemPrompt).toContain('When sandbox verification fails, prefer read_code_file on the smallest failing range and use edit_code for local repairs instead of rewriting the full file.')
		expect(agent.llm.systemPrompt).toContain('Do not guess APIs, field names, or runtime schemas.')
		expect(agent.llm.tools.find((tool) => tool.name === 'explore_api')?.description).toContain(
			'when learned skills and current context are not enough',
		)
	})

	it('writes a complete code file from tool arguments', async () => {
		const agent = createCodeAgent()
		const code = ['const value = 1;', 'console.log(value + 1)'].join('\n')

		const envelope = await invokeTool(agent, 'write_code', { code })
		const summary = getSummaryEnvelope(envelope.forAI)

		expect(envelope.forUser).toBe('Code updated (2 lines).')
		expect(summary).toMatchObject({
			ok: true,
			kind: 'write_code',
			language: 'js',
			codeLines: 2,
		})

		const readEnvelope = await invokeTool(agent, 'read_code_file')
		const readSummary = getSummaryEnvelope(readEnvelope.forAI)
		expect(readEnvelope.forUser).toBe('Code lines 1-2 loaded (1-based).')
		expect(readSummary).toMatchObject({
			code,
			state: {
				current_code_line_count: 2,
			},
		})
	})

	it('summarizes empty code without verbose zero-valued metadata', async () => {
		const agent = createCodeAgent()

		const readEnvelope = await invokeTool(agent, 'read_code_file')
		const readSummary = getSummaryEnvelope(readEnvelope.forAI)

		expect(readEnvelope.forUser).toBe('Current code is empty.')
		expect(readSummary).toMatchObject({
			code: '<empty>',
			state: {
				current_code: 'empty',
			},
		})
		expect(readSummary.state).not.toHaveProperty('current_code_line_count')
		expect(readSummary.state).not.toHaveProperty('current_code_non_empty_line_count')
		expect(readSummary.state).not.toHaveProperty('current_code_token_count')
		expect(readSummary.state).not.toHaveProperty('current_code_is_empty')
	})

	it('edits the current code file from hunk payloads', async () => {
		const agent = createCodeAgent()
		await invokeTool(agent, 'write_code', {
			code: ['const value = 1;', 'console.log(value)', 'console.log("done")'].join('\n'),
		})

		const envelope = await invokeTool(agent, 'edit_code', {
			hunks: [
				['@@', ' const value = 1;', '-console.log(value)', '+console.log(value + 1)'].join('\n'),
				['@@', ' console.log(value + 1)', '-console.log("done")', '+console.log("finished")'].join('\n'),
			],
		})

		expect(envelope.forUser).toBe('Code edited (2 hunks).')
		expect(getSummaryEnvelope(envelope.forAI)).toMatchObject({
			ok: true,
			kind: 'edit_code',
			applied_hunks: 2,
		})

		const readEnvelope = await invokeTool(agent, 'read_code_file')
		expect(getSummaryEnvelope(readEnvelope.forAI)).toMatchObject({
			code: ['const value = 1;', 'console.log(value + 1)', 'console.log("finished")'].join('\n'),
		})
	})

	it('reports failed hunk anchors with zero-based source indices and repair format', async () => {
		const agent = createCodeAgent()
		await invokeTool(agent, 'write_code', {
			code: ['const value = 1;', 'console.log(value)'].join('\n'),
		})

		await expect(invokeTool(agent, 'edit_code', {
			hunks: ['@@\n const missing = true;\n-console.log(value)\n+console.log(value + 1)'],
		})).rejects.toThrow(
			/source line index 0 \(0-based\).*Hunk repair: copy the current source line exactly.*Format example:/,
		)
	})

	it('rejects JS-incompatible type annotation syntax during sandbox preflight', async () => {
		const agent = createCodeAgent()
		vi.spyOn((agent as any).sandboxClient, 'execWithBuildApi').mockResolvedValue({
			value: undefined,
			logs: [],
			error: {
				name: 'SyntaxError',
				message: 'Unexpected token :',
				phase: 'execute_user_code',
				errorFingerprint: 'syntaxerror',
				location: {
					fileName: 'sandbox-user-code.js',
					lineIndex: 0,
					columnIndex: 12,
					excerpt: ['> 0| const result: number = 1'],
				},
			},
		} as any)

		const code = [
			'const result: number = 1',
			'console.log(result)',
		].join('\n')
		const envelope = await invokeTool(agent, 'write_code', {
			code,
		})

		expect(envelope.forUser).toBe('Code updated (2 lines). Sandbox verification failed, but the new code was kept.')
		expect(getSummaryEnvelope(envelope.forAI)).toMatchObject({
			ok: true,
			kind: 'write_code',
			test: {
				enabled: true,
				stage: 'preflight',
				success: false,
				error: expect.stringContaining('Unexpected token :'),
			},
		})
		const readEnvelope = await invokeTool(agent, 'read_code_file')
		expect(getSummaryEnvelope(readEnvelope.forAI)).toMatchObject({ code })
	})

	it('keeps the new code when write_code sandbox preflight fails', async () => {
		const agent = createCodeAgent()
		await invokeTool(agent, 'write_code', {
			code: 'const stable = true;',
		})

		vi.spyOn((agent as any).sandboxClient, 'execWithBuildApi').mockResolvedValueOnce({
			value: undefined,
			logs: [],
			error: {
				name: 'SyntaxError',
				message: 'Unexpected token :',
				phase: 'execute_user_code',
				errorFingerprint: 'syntaxerror',
			},
		} as any)

		const code = 'const broken: number = 1'
		const envelope = await invokeTool(agent, 'write_code', {
			code,
		})

		expect(envelope.forUser).toBe('Code updated (1 lines). Sandbox verification failed, but the new code was kept.')
		expect(getSummaryEnvelope(envelope.forAI)).toMatchObject({
			ok: true,
			kind: 'write_code',
			test: {
				enabled: true,
				stage: 'preflight',
				success: false,
			},
		})

		const readEnvelope = await invokeTool(agent, 'read_code_file')
		expect(getSummaryEnvelope(readEnvelope.forAI)).toMatchObject({ code })
	})

	it('rejects host API setup failures instead of treating them as authored-code verification failures', async () => {
		const agent = createCodeAgent()
		vi.spyOn((agent as any).sandboxClient, 'execWithBuildApi').mockResolvedValueOnce({
			value: undefined,
			logs: [],
			error: {
				name: 'ReferenceError',
				message: 'DOMParser is not defined',
				phase: 'build_api',
				errorFingerprint: 'build_api|referenceerror|domparser is not defined',
			},
		} as any)

		await expect(invokeTool(agent, 'write_code', {
			code: 'const report = svg.getDocument()',
		})).rejects.toThrow(/Phase: build_api[\s\S]*DOMParser is not defined/)
	})

	it('accepts plain JavaScript during sandbox preflight', async () => {
		const agent = createCodeAgent()
		const envelope = await invokeTool(agent, 'write_code', {
			code: [
				'const unsafe = { ok: true }',
				'console.log(unsafe.ok)',
			].join('\n'),
		})

		expect(envelope.forUser).toBe('Code updated (2 lines).')
		expect(getSummaryEnvelope(envelope.forAI)).toMatchObject({
			ok: true,
			kind: 'write_code',
			codeLines: 2,
		})
	})

	it('marks returned validation test errors as failed with full detail', async () => {
		const agent = createCodeAgent()
		const validationError = [
			'Sandbox execution failed for compileTestAgent.',
			'Phase: validate',
			'Location: validate',
			'Reason: Parameter validation failed at params.appearance.',
			'Issues:',
			'1. params.appearance.color: Expected string [invalid_type]',
			'Input: {"appearance":{"color":42,"label":"keep this detail"}}',
		].join('\n')
		;(agent as any).testCallback = vi.fn().mockResolvedValue({
			logs: [{ level: 'error', message: 'validation log detail' }],
			error: validationError,
			errorReport: {
				name: 'Error',
				message: 'Parameter validation failed at params.appearance.',
				phase: 'validate',
				errorFingerprint: 'validation-fingerprint',
			},
		})

		const envelope = await invokeTool(agent, 'write_code', {
			code: [
				'const value = 1',
				'console.log(value)',
			].join('\n'),
		})
		const summary = getSummaryEnvelope(envelope.forAI)

		expect(envelope.forUser).toBe('Code updated (2 lines). Test failed, but the new code was kept.')
		expect(summary.test).toMatchObject({
			enabled: true,
			success: false,
			error: validationError,
			errorReport: {
				phase: 'validate',
				message: 'Parameter validation failed at params.appearance.',
			},
		})
	})

	it('accepts export default source during sandbox preflight', async () => {
		const agent = createCodeAgent({
			api: {
				entryPoint: 'pluginAgent',
			},
		})
		const execWithBuildApiSpy = vi.spyOn((agent as any).sandboxClient, 'execWithBuildApi').mockResolvedValue({
			value: undefined,
			logs: [],
		} as any)

		const code = [
			'export default definePlugin3d({',
			'  description: "Plugin test",',
			'  state: (z) => z.object({}),',
			'  draw: () => {}',
			'})',
		].join('\n')

		await invokeTool(agent, 'write_code', { code })

		expect(execWithBuildApiSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				entryPoint: 'pluginAgent',
				code,
			}),
			expect.objectContaining({
				signal: expect.any(AbortSignal),
			}),
		)
	})

	it('rejects success return after failed verification', async () => {
		const agent = createCodeAgent()
		;(agent as any).testCallback = vi.fn(async () => {
			throw new Error('test failed')
		})

		await invokeTool(agent, 'write_code', {
			code: 'console.log("ready")',
		})

		await expect(invokeTool(agent, 'return', {
			response: { status: 'success', message: 'done' },
		})).rejects.toThrow(/latest code test to succeed/)
	})

	it('requires a reason when returning failure', async () => {
		const agent = createCodeAgent()

		await expect(invokeTool(agent, 'return', {
			response: { status: 'fail', message: 'Validation failed.' },
		})).rejects.toThrow(/reason is required|requires a non-empty reason/)
	})

	it('keeps the new code file after verification fails', async () => {
		const agent = createCodeAgent()
		;(agent as any).testCallback = vi.fn().mockRejectedValue(new Error('test failed'))

		const envelope = await invokeTool(agent, 'write_code', {
			code: 'const kept = true;',
		})

		expect(envelope.forUser).toBe('Code updated (1 lines). Test failed, but the new code was kept.')
		expect(getSummaryEnvelope(envelope.forAI)).toMatchObject({
			ok: true,
			kind: 'write_code',
			test: {
				enabled: true,
				success: false,
				error: 'test failed',
			},
		})
		expect((getSummaryEnvelope(envelope.forAI) as any).test.result).toBeUndefined()

		const readEnvelope = await invokeTool(agent, 'read_code_file')
		expect(getSummaryEnvelope(readEnvelope.forAI)).toMatchObject({ code: 'const kept = true;' })
	})

	it('surfaces structured sandbox test failure details directly in forAI.test', async () => {
		const agent = createCodeAgent()
		;(agent as any).testCallback = vi.fn(async () => {
			const error = new Error('plugin test failed') as Error & { result?: unknown }
			error.result = {
				logs: [],
				error: {
					name: 'Error',
					message: 'params: Invalid input: expected object, received undefined',
					phase: 'execute_user_code',
					errorFingerprint: 'invalid-params',
					location: {
						fileName: 'sandbox-user-code.js',
						lineIndex: 2,
						columnIndex: 8,
						excerpt: ['  1| export default definePlugin3d({', '> 2|   description: "Plugin test",'],
					},
				},
			}
			throw error
		})

		const envelope = await invokeTool(agent, 'write_code', {
			code: 'export default definePlugin3d({\n  description: "Plugin test",\n  state: (z) => z.object({}),\n  draw: () => {}\n})',
		})

		expect((getSummaryEnvelope(envelope.forAI) as any).test).toMatchObject({
			enabled: true,
			success: false,
			error: expect.stringContaining('Location: code[2][8]'),
			errorReport: {
				phase: 'execute_user_code',
				location: expect.objectContaining({ lineIndex: 2, columnIndex: 8 }),
			},
		})
		expect((getSummaryEnvelope(envelope.forAI) as any).test.result).toBeUndefined()
	})

	it('rejects edit_code when no current code file exists', async () => {
		const agent = createCodeAgent()

		await expect(invokeTool(agent, 'edit_code', {
			hunks: ['@@\n-const value = 1;\n+const value = 2;'],
		})).rejects.toThrow('edit_code requires non-empty current code. Use write_code first.')
	})

	it('keeps edited code when edit_code sandbox preflight fails after hunks apply', async () => {
		const agent = createCodeAgent()
		await invokeTool(agent, 'write_code', {
			code: [
				'export default definePlugin3d({',
				'  description: "Plugin test",',
				'  state: (z) => z.object({}),',
				'  draw({ state, drawer }) {',
				'    if (!state) return;',
				'  }',
				'})',
			].join('\n'),
		})

		vi.spyOn((agent as any).sandboxClient, 'execWithBuildApi').mockResolvedValueOnce({
			value: undefined,
			logs: [],
			error: {
				name: 'Error',
				message: 'drawer.box(name, params) expected name to be a non-empty string, received object.',
				phase: 'validate',
				errorFingerprint: 'validation-fingerprint',
			},
		} as any)

		const envelope = await invokeTool(agent, 'edit_code', {
			hunks: [
				['@@', '   state: (z) => z.object({}),', '-  draw({ state, drawer }) {', '+  draw(drawer, state) {', '     if (!state) return;'].join('\n'),
			],
		})

		expect(envelope.forUser).toBe('Code edited (1 hunk). Sandbox verification failed, but the edited code was kept.')
		expect(getSummaryEnvelope(envelope.forAI)).toMatchObject({
			ok: true,
			kind: 'edit_code',
			applied_hunks: 1,
			test: {
				enabled: true,
				stage: 'preflight',
				success: false,
				error: expect.stringContaining('drawer.box(name, params) expected name to be a non-empty string'),
				errorReport: {
					phase: 'validate',
				},
			},
		})

		const readEnvelope = await invokeTool(agent, 'read_code_file')
		expect(getSummaryEnvelope(readEnvelope.forAI)).toMatchObject({
			code: expect.stringContaining('draw(drawer, state) {'),
		})
	})

	it('does not repeat static suggested-fix text in sandbox execution errors', async () => {
		const agent = createCodeAgent()
		vi.spyOn((agent as any).sandboxClient, 'execWithBuildApi').mockResolvedValue({
			value: undefined,
			logs: [],
			error: {
				name: 'SyntaxError',
				message: 'Unexpected token :',
				phase: 'execute_user_code',
				errorFingerprint: 'syntaxerror',
			},
		} as any)

		const firstEnvelope = await invokeTool(agent, 'write_code', {
			code: 'const result: number = 1',
		})
		expect(getSummaryEnvelope(firstEnvelope.forAI).test?.error).toMatch(/Unexpected token :/)

		const secondEnvelope = await invokeTool(agent, 'write_code', {
			code: 'const result: number = 1',
		})
		expect(getSummaryEnvelope(secondEnvelope.forAI).test?.error).not.toMatch(/Suggested fix:/)
	})

	it('accepts arbitrary return payloads after code is written', async () => {
		const agent = createCodeAgent()
		await invokeTool(agent, 'write_code', {
			code: 'const ready = true;',
		})

		const envelope = await invokeTool(agent, 'return', {
			response: {
				summary: 'Code file ready for execution.',
				nextStep: 'Run the sandbox.',
			},
		})

		expect(envelope.forUser).toBe('write code: { "summary": "Code file ready for execution.", "nextStep": "Run the sandbox." }')
		expect(getSummaryEnvelope(envelope.forAI)).toMatchObject({
			ok: true,
			kind: 'return',
			status: 'success',
			resultText: JSON.stringify({
				summary: 'Code file ready for execution.',
				nextStep: 'Run the sandbox.',
			}, null, 2),
		})
	})

	it('throws when a write run stops without calling return', async () => {
		const agent = createCodeAgent()
		vi.spyOn(agent, 'sendInstruction').mockImplementation(async () => {
			agent.stop()
			return { resultText: 'stopped early' } as any
		})

		await expect(agent.generate({
			instruction: 'Edit the code',
			runMode: 'write',
		})).rejects.toThrow('CodeAgent.generate: return was not called before the run stopped.')
	})

	it('throws when a read run stops without calling return', async () => {
		const agent = createCodeAgent()
		vi.spyOn(agent, 'sendInstruction').mockImplementation(async () => {
			agent.stop()
			return { resultText: 'stopped early' } as any
		})

		await expect(agent.readCode('Inspect the current code', 'const value = 1')).rejects.toThrow(
			'CodeAgent.readCode: return was not called before the run stopped.',
		)
	})

	it('executes authored JavaScript directly and preserves JS runtime locations', async () => {
		const agent = createCodeAgent({
			sandbox: vi.fn(() => {
				throw new Error('sandbox factory should not be used directly in this test')
			}) as any,
		})
		const code = [
			'const state = { count: 1 }',
			'console.log(state.count)',
			'throw new Error("boom")',
		].join('\n')
		vi.spyOn(agent, 'generate').mockResolvedValue({ code, result: undefined } as any)
		const execWithBuildApiSpy = vi.spyOn((agent as any).sandboxClient, 'execWithBuildApi').mockResolvedValue({
			value: undefined,
			logs: [],
			error: {
				name: 'Error',
				message: 'boom',
				phase: 'execute_user_code',
				errorFingerprint: 'fingerprint',
				location: {
					fileName: 'sandbox-user-code.js',
					lineIndex: 2,
					columnIndex: 0,
				},
			},
		})

		await expect(agent.getCodeExecutionResult({
			instruction: 'Run code',
			payload: {},
			mode: 'write',
		})).rejects.toMatchObject({
			diagnostics: {
				result: {
					error: {
						location: {
							fileName: 'sandbox-user-code.js',
							lineIndex: 2,
						},
					},
				},
			},
		})

		expect(execWithBuildApiSpy).toHaveBeenCalledTimes(1)
		expect(execWithBuildApiSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				code,
				buildApiPayload: {},
				entryPoint: 'compileTestAgent',
			}),
			expect.objectContaining({
				signal: expect.any(AbortSignal),
			}),
		)
	})
})

describe('CodeAgent API queries and initial prompt', () => {
	it('exposes search_skill on SkillAgent for load queries', () => {
		const agent = new SkillAgent({
			llm: new LLM('openai/gpt-5.4-mini'),
		})
		const tool = agent.llm.tools.find(item => item.name === 'search_skill')

		expect(tool).toBeDefined()
		expect(() => tool!.parameters.parse({ queries: ['frame title color', 'text style'] })).not.toThrow()
		expect(() => tool!.parameters.parse({ query: 'frame title color' })).toThrow()
	})

	it('selects candidates by exact stored query and keeps internal keys out of context', async () => {
		const queries = Array.from({ length: 6 }, (_, index) => `Inspect slide object ${index + 1} 3D formatting`)
		await addAgentSkillItems({
			items: queries.map((query, index) => ({
				agentType: 'code-agent',
				entryPoint: 'compileTestAgent',
				mode: 'read',
				query,
				skill: `Read exact 3D fields for object ${index + 1}.`,
			})),
		})
		const agent = new SkillAgent({
			llm: new LLM('openai/gpt-5.4-mini', '', {
				transport: { baseUrl: 'https://example.test' },
			}),
		})
		vi.spyOn(agent, 'sendInstruction').mockImplementation(async function () {
			const candidates = await (this as any).searchSkillQueries(queries)
			this.setReturnedValue({
				queries: candidates.map((item: { query: string }) => item.query),
			})
			return { resultText: '' } as any
		})

		const context = await agent.load({
			instruction: 'Inspect slide objects and their 3D formatting.',
			entryPoint: 'compileTestAgent',
			preferredAgentType: 'code-agent',
			mode: 'read',
			limit: 4,
		})

		const loaded = agent.getLoadedItems()
		expect(loaded).toHaveLength(4)
		expect(loaded.every((item) => item.id.includes('\n'))).toBe(true)
		expect(context).toContain(`"query":${JSON.stringify(loaded[0]!.query)}`)
		expect(context).not.toContain(loaded[0]!.id)
	})

	it('asks one focused API question through the singular question contract', async () => {
		const agent = createCodeAgent()

		const envelope = await invokeTool(agent, 'explore_api', {
			question: 'What is the exact schema for the image element?',
		})

		expect(apiAgentCreateMock).toHaveBeenCalledTimes(1)
		expect(apiAgentClearMock).toHaveBeenCalledTimes(1)
		expect(apiAgentSendInstructionMock).toHaveBeenCalledWith('What is the exact schema for the image element?')
		expect(envelope.forUser).toBe('API exploration loaded.')
		expect(getSummaryEnvelope(envelope.forAI)).toMatchObject({
			entryPoint: 'compileTestAgent',
			question: 'What is the exact schema for the image element?',
			response: {
				ok: true,
				detail: 'API details',
			},
		})
		expect(getSummaryEnvelope(envelope.forAI)).not.toHaveProperty('workingFacts')
	})

	it('uses an injected ApiAgent instance for API exploration', async () => {
		const customAgent = {
			messages: [],
			stats: { inputTokens: 0, outputTokens: 0, cached_tokens: 0, totalCost: 0 },
			onUpdate: apiAgentOnUpdateMock,
			onStream: apiAgentOnStreamMock,
			clear: apiAgentClearMock,
			sendInstruction: vi.fn().mockResolvedValue({ resultText: '{"answer":"custom"}' }),
			getReturnedValue: vi.fn(() => 'from instance'),
		}
		const agent = createCodeAgent({
			api: {
				apiAgent: customAgent,
			},
		})

		const envelope = await invokeTool(agent, 'explore_api', {
			question: 'Which call updates the background?',
		})

		expect(apiAgentCreateMock).not.toHaveBeenCalled()
		expect(getSummaryEnvelope(envelope.forAI)).toMatchObject({
			response: 'from instance',
		})
	})

	it('passes broad background in context and keeps the single question specific', async () => {
		const agent = createCodeAgent()

		await invokeTool(agent, 'explore_api', {
			question: 'For slide.getObject(name), how do I access the text content and vertical alignment for a text box? Limit the answer to text box accessors only.',
		})

		expect(apiAgentSendInstructionMock).toHaveBeenCalledWith(
			'For slide.getObject(name), how do I access the text content and vertical alignment for a text box? Limit the answer to text box accessors only.',
		)
	})

	it('injects learned skills into the first prompt', async () => {
		await addAgentSkillItems({
			items: [{
				agentType: 'api-agent',
				entryPoint: 'compileTestAgent',
				mode: 'write',
				query: 'Update the frame title color for the current scene',
				skill: 'Update the title style through the frame title object instead of guessing sibling fields.',
			}],
		})
		const agent = createCodeAgent()
		;(agent as any).authoredSource = 'const value = 1;'
		const nextMessageSpy = vi.spyOn(AgentBase.prototype, 'nextMessage').mockImplementation(async function (this: AgentBase, message) {
			this.setReturnedValue({ status: 'success', message: 'ok' })
			return { resultText: String((message as { instruction?: unknown })?.instruction ?? '') } as any
		})

		await agent.sendInstruction('Update the frame title color for the current scene')

		try {
			const [initialMessage] = nextMessageSpy.mock.calls.find(([message]) => {
				const context = String((message as { context?: unknown })?.context ?? '')
				return context.includes('Current code snapshot:')
			}) ?? []
			const initialContext = String((initialMessage as { context?: unknown })?.context ?? '')
			expect(initialContext).toContain('Canonical learned skills selected for this request.')
			expect(initialContext).toContain('"query":"Update the frame title color for the current scene"')
			expect(initialContext).toContain('Update the title style through the frame title object instead of guessing sibling fields.')
			expect(initialContext).not.toContain('api-agent\\ncompiletestagent\\nwrite')
		} finally {
			nextMessageSpy.mockRestore()
		}
	})

	it('does not inject unrelated learned skills into the first prompt', async () => {
		await addAgentSkillItems({
			items: [{
				agentType: 'api-agent',
				entryPoint: 'otherAgent',
				mode: 'write',
				query: 'How do I size a box?',
				skill: 'Use width and height.',
			}],
		})
		const agent = createCodeAgent()
		;(agent as any).authoredSource = 'const value = 1;'
		const nextMessageSpy = vi.spyOn(AgentBase.prototype, 'nextMessage').mockImplementation(async function (this: AgentBase, message) {
			this.setReturnedValue({ status: 'success', message: 'ok' })
			return { resultText: String((message as { instruction?: unknown })?.instruction ?? '') } as any
		})

		await agent.sendInstruction('Update the frame title color for the current scene')

		try {
			const [initialMessage] = nextMessageSpy.mock.calls.find(([message]) => {
				const context = String((message as { context?: unknown })?.context ?? '')
				return context.includes('Current code snapshot:')
			}) ?? []
			const initialContext = String((initialMessage as { context?: unknown })?.context ?? '')
			expect(initialContext).not.toContain('Use width and height.')
		} finally {
			nextMessageSpy.mockRestore()
		}
	})

	it('passes read mode through code execution generation', async () => {
		const agent = createCodeAgent({
			sandbox: vi.fn(() => {
				throw new Error('sandbox factory should not be used directly in this test')
			}) as any,
		})
		const generateSpy = vi.spyOn(agent, 'generate').mockResolvedValue({
			code: 'console.log("inspect")',
			result: undefined,
		} as any)
		vi.spyOn((agent as any).sandboxClient, 'execWithBuildApi').mockResolvedValue({
			value: undefined,
			logs: [],
		} as any)

		await agent.getCodeExecutionResult({
			instruction: 'Inspect the current slide objects',
			payload: { slideIndex: 1 },
			mode: 'read',
		})

		expect(generateSpy).toHaveBeenCalledWith(expect.objectContaining({
			runMode: 'read',
			operationMode: 'read',
		}))
	})

	it('returns fail when budget stops after failed write verification', () => {
		const agent = createCodeAgent()
		;(agent as any).runMode = 'write'
		;(agent as any).executionResult = {
			stage: 'test',
			success: false,
			error: 'latest sandbox validation failed',
		}

		;(agent as any).handleBudgetStop({
			action: 'stop',
			reason: 'tool-calls',
			metrics: {
				toolCallsUsed: 10,
				toolCallsRemaining: 0,
				tokensUsed: 100,
				tokensRemaining: 1000,
			},
		})

		expect((agent as any).getReturnedValue()).toMatchObject({
			status: 'fail',
			reason: 'budget_exhausted_after_failed_verification',
			latestError: 'latest sandbox validation failed',
		})
	})

	it('uses code wording in the first prompt', async () => {
		const agent = createCodeAgent()
		;(agent as any).authoredSource = 'const value = 1;'
		;(agent as any).initialBuildApiPayload = { doc: { id: 'frame-1' } }
		vi.spyOn((agent as any).sandboxClient, 'getBuildApiGlobalsSnapshot').mockResolvedValue({
			entries: [{
				name: 'frame',
				type: 'object',
				constructorName: 'FrameForAI',
				keys: ['addElement', 'getBackground'],
			}],
		})
		const nextMessageSpy = vi.spyOn(AgentBase.prototype, 'nextMessage').mockImplementation(async function (this: AgentBase, message) {
			this.setReturnedValue({ status: 'success', message: 'ok' })
			return { resultText: String((message as { instruction?: unknown })?.instruction ?? '') } as any
		})

		await agent.sendInstruction('Update the frame code')

		try {
			const [initialMessage] = nextMessageSpy.mock.calls.find(([message]) => {
				const context = String((message as { context?: unknown })?.context ?? '')
				return context.includes('Current code snapshot:')
			}) ?? []
			const initialContext = String((initialMessage as { context?: unknown })?.context ?? '')
			expect(initialContext).toContain('Current code snapshot:')
			expect(initialContext).toContain('Use read_code_file if you need actual code content.')
			expect(initialContext).not.toContain('Use ask_api when you need one or more closely related API answers.')
			expect(initialContext).not.toContain('Call ask_api with exactly one parameter: { questions: string[] }.')
			expect(initialContext).not.toContain('Source language:')
			expect(initialContext).toContain('This agent writes JavaScript only. Call write_code with exactly: { code: string }.')
			expect(initialContext).not.toContain('use explore_api before editing code')
			expect(initialContext).toContain('Current sandbox globals entries:')
			expect(initialContext).not.toContain('Sandbox API brief:')
			expect(initialContext).not.toContain('"keys"')
		} finally {
			nextMessageSpy.mockRestore()
		}
	})
})

