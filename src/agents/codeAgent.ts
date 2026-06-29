import { z } from 'zod'

import type { SandboxEntryPoint, SandboxWorkerFactory } from '../sandbox/core.js'
import { SandboxClientCore } from '../sandbox/core.js'
import type {
	SandboxBuildApiGlobalsSnapshotResult,
	SandboxWorkerExecWithBuildApiResult,
	SandboxWorkerExecutionErrorDetails,
} from '../sandbox/sandboxTypes.js'
import { type AgentAssetStore, type AgentSession, type SubAgentHelper } from './agent.js'
import type { CogCore } from '../setup.js'
import { ApiAgent, type ApiAgentExtendGraph } from './apiAgent.js'
import type { AgentBudgetDecision } from './agentBudget.js'
import { applyAgentSkillMutations, type AgentSkillItem } from './agentSkillStore.js'
import type { ApiSpecJson, ApiSpecLoader } from './apiSpecRegistry.js'
import {
	buildCodeAgentVerificationSummary,
	hasCodeAgentVerificationFailure,
	normalizeCodeAgentVerificationDetails,
	type CodeAgentToolVerificationSummary,
	type CodeAgentVerificationDetails,
	type CodeAgentVerificationSummary,
} from './codeAgentVerification.js'
import { buildCodeSemanticSnapshot, type CodeSemanticSnapshot } from './codeSemanticSnapshot.js'
import { applyContextHunkByContent, splitContextHunks } from './codeUtils.js'
import { parseJsonWithRepair } from './jsonUtils.js'
import { countEstimatedTokens, truncateTextToTokenLimit } from './tokenUtils.js'
import { WorkerAgent } from './workerAgent.js'
import { LLM } from './llm.js'
import { SkillAgent } from './skillAgent.js'

export type CodeAgentApiConfig = {
	entryPoint: SandboxEntryPoint
	sandbox: SandboxWorkerFactory
	apiSpec?: ApiSpecJson | ApiSpecLoader
	getExtendGraph?: () => ApiAgentExtendGraph | Promise<ApiAgentExtendGraph>
	apiAgent?: ApiAgent
}

export type CodeAgentConfig = {
	api: CodeAgentApiConfig
	cog?: CogCore
	session?: AgentSession
	llm?: LLM
	systemPrompt?: string
	debug?: boolean
	persistence?: boolean
	assetStore?: AgentAssetStore
	maxToolCalling?: number
	buildApiPayload?: unknown
}

export type CodeAgentTestResult = CodeAgentVerificationDetails

export type CodeAgentTest = (
	code: string,
) => void | CodeAgentTestResult | Promise<void | CodeAgentTestResult>

type CodeAgentReturnState = {
	status: 'success' | 'fail'
	message?: string
	reason?: string
	resultText: string
}

type CodeBufferState =
	| { current_code: 'empty' }
	| { current_code_line_count: number }

type CodeBufferSnapshot = {
	state: CodeBufferState
	semanticSnapshot?: CodeSemanticSnapshot
}

type CodeAgentRunMode = 'write' | 'read'

function summarizeCodeAgentForUserText(value: unknown, maxTokens = 40): string {
	const text = String(value ?? '').replace(/\s+/g, ' ').trim()
	if (!text) return ''
	if (countEstimatedTokens(text) <= maxTokens) return text
	return truncateTextToTokenLimit(text, maxTokens, { suffix: '...' })
}

function buildDefaultCodeAgentSystemPrompt(): string {
	return [
		'You are a code generation agent focused on producing JavaScript source for a sandbox runtime that executes it directly.',
		'Do not use top-level await/async. No imports are allowed. Use only the provided APIs and tool results.',
		'Write JavaScript code in tool call payload.',
		'Use the sandbox console for diagnostics, for example console.log(...args), console.warn(...args), and console.error(...args).',
		'Do not call JSON.stringify in sandbox code. Log plain objects or manually copy primitive fields into a plain object instead.',
		'When sandbox verification fails, prefer read_code_file on the smallest failing range and use edit_code for local repairs instead of rewriting the full file.',
		'Use loaded learned skills and the current sandbox snapshot first when they directly match the task.',
		'Do not guess APIs, field names, or runtime schemas. Use the "explore_api" tool only when learned skills and available context are insufficient.',
	].join('\n')
}

const CODE_AGENT_RETURN_PROMPT = [
	'When the run is complete, call return({ response }) to stop the agent.',
	'Success shape when useful: response = { status: "success", message? }.',
	'Failure shape when blocked or failed: response = { status: "fail", reason, message? }.',
].join('\n')

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
	z.string(),
	z.number(),
	z.boolean(),
	z.null(),
	z.array(jsonValueSchema),
	z.record(z.string(), jsonValueSchema),
]))

const codeAgentReturnResponseSchema = jsonValueSchema.superRefine((value, ctx) => {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return
	const status = (value as Record<string, JsonValue>).status
	if (status !== 'fail') return
	const reason = (value as Record<string, JsonValue>).reason
	if (typeof reason === 'string' && reason.trim()) return
	ctx.addIssue({
		code: z.ZodIssueCode.custom,
		path: ['reason'],
		message: 'reason is required when status is "fail"',
	})
})

function stringifyReturnPayload(returned: unknown, fallback: string): string {
	if (typeof returned === 'string') {
		const text = returned.trim()
		return text || fallback
	}
	if (typeof returned === 'number' || typeof returned === 'boolean' || typeof returned === 'bigint') {
		return String(returned)
	}
	if (returned === null) return 'null'
	try {
		const json = JSON.stringify(returned, null, 2)
		if (typeof json === 'string' && json.trim()) return json
	} catch {
		// Fall through to String(value).
	}
	const text = String(returned ?? '').trim()
	return text || fallback
}

function parseJsonText(text: string): unknown {
	if (!text) return { text }
	try {
		return parseJsonWithRepair(text, 'CodeAgent JSON response')
	} catch {
		return { text }
	}
}

function normalizeApiQuestion(question: string): string {
	return String(question ?? '').trim()
}

function buildExecutionErrorMessage(args: {
	entryPoint: string
	error?: SandboxWorkerExecutionErrorDetails
	fallbackMessage: string
}): string {
	const errorReport = args.error
	if (!errorReport) {
		return [
			`Sandbox execution failed for ${args.entryPoint}.`,
			`Reason: ${args.fallbackMessage}`,
		].join('\n')
	}
	const location = errorReport.location
	const locationText = location
		? `${location.fileName ? location.fileName.replace(/sandbox-user-code\.js/g, 'code') : 'code'}[${location.lineIndex}]${typeof location.columnIndex === 'number' ? `[${location.columnIndex}]` : ''}`
		: errorReport.phase
	const lines = [
		`Sandbox execution failed for ${args.entryPoint}.`,
		`Phase: ${errorReport.phase}`,
		`Location: ${locationText}`,
		`Reason: ${errorReport.message}`,
	]
	if (Array.isArray(location?.excerpt) && location.excerpt.length > 0) {
		lines.push('Excerpt:', ...location.excerpt)
	}
	return lines.join('\n')
}

function isSandboxSetupFailure(error?: SandboxWorkerExecutionErrorDetails): boolean {
	return error?.phase === 'load_entry_module' || error?.phase === 'build_api'
}

export class CodeAgentExecutionError extends Error {
	readonly diagnostics?: {
		entryPoint: string
		error?: SandboxWorkerExecutionErrorDetails
		result?: SandboxWorkerExecWithBuildApiResult
	}

	constructor(message: string, diagnostics?: { entryPoint: string; error?: SandboxWorkerExecutionErrorDetails; result?: SandboxWorkerExecWithBuildApiResult }) {
		super(message)
		this.name = 'CodeAgentExecutionError'
		this.diagnostics = diagnostics
	}
}

export class CodeAgent extends WorkerAgent {
	private readonly api: CodeAgentApiConfig
	private readonly sandboxClient: SandboxClientCore
	private readonly buildApiPayload: unknown
	private authoredSource?: string
	private executionResult?: CodeAgentVerificationSummary
	private initialBuildApiPayload?: unknown
	private testCallback?: CodeAgentTest
	private returnState?: CodeAgentReturnState
	private runMode: CodeAgentRunMode = 'write'
	private operationMode: CodeAgentRunMode = 'write'
	private currentInstruction = ''
	private loadedSkillItems: AgentSkillItem[] = []

	constructor(args: CodeAgentConfig) {
		const systemPrompt = [
			buildDefaultCodeAgentSystemPrompt(),
			args.systemPrompt,
		].filter((text): text is string => typeof text === 'string' && text.trim().length > 0).join('\n\n')
		const entryPoint = String(args.api?.entryPoint ?? '').trim()
		if (!entryPoint) throw new Error('CodeAgent: api.entryPoint is required')
		const api: CodeAgentApiConfig = {
			entryPoint,
			sandbox: args.api.sandbox,
			apiSpec: args.api.apiSpec,
			getExtendGraph: args.api.getExtendGraph,
			apiAgent: args.api.apiAgent,
		}

		super({
			llm: args.llm ?? args.cog?.resolveLLM(['code', 'worker', 'chat']),
			cog: args.cog,
			session: args.session,
			systemPrompt,
			persistence: args.persistence ?? false,
			assetStore: args.assetStore,
			media: false,
			debug: args.debug ?? true,
			maxToolCalling: args.maxToolCalling,
		})
		this.onReturn({
			prompt: CODE_AGENT_RETURN_PROMPT,
			parameters: codeAgentReturnResponseSchema,
			callback: (response) => {
				this.setReturnStateFromResponse(response)
				const prefix = this.operationMode === 'read' ? 'read code' : 'write code'
				const detail = this.returnState?.resultText
					|| (this.returnState?.status === 'success'
						? `${prefix} completed successfully`
						: `${prefix} failed`)
				const snapshot = this.getCodeBufferSnapshot(this.authoredSource)
				return {
					accepted: true,
					forUser: `${prefix}: ${summarizeCodeAgentForUserText(detail)}`,
					forAI: {
						ok: true,
						kind: 'return',
						status: this.returnState?.status,
						message: this.returnState?.message,
						reason: this.returnState?.reason,
						resultText: this.returnState?.resultText,
						state: {
							...snapshot.state,
						},
					},
				}
			},
		})
		this.api = api
		this.sandboxClient = new SandboxClientCore(api.sandbox)
		this.buildApiPayload = args.buildApiPayload
		this.onInitialContext(async ({ instruction, subAgent }) => {
			const skillSection = await this.loadInitialSkillContext(instruction, subAgent)
			return skillSection ? { context: skillSection } : undefined
		})

		this.addTool({
			name: 'explore_api',
			description: [
				'Explore the API surface when learned skills and current context are not enough, especially after code errors or schema mismatches.',
				'Provide one focused API question about the missing contract.',
			].join('\n'),
			parameters: z.object({
				question: z.string().trim().min(1, 'question must be non-empty'),
			}).strict(),
			callback: async ({ question }, { subAgent }) => {
				const normalizedQuestion = normalizeApiQuestion(question)
				const extendGraph = this.api.getExtendGraph
					? await Promise.resolve(this.api.getExtendGraph())
					: undefined
				const specificationAgent = this.api.apiAgent ?? await ApiAgent.create({
					entryPoint: this.api.entryPoint,
					apiSpec: this.api.apiSpec,
					extendGraph,
					cog: this.cog,
					session: this.session,
				})
				subAgent?.create({ agent: () => specificationAgent })
				specificationAgent.clear()
				const { resultText } = await specificationAgent.sendInstruction(normalizedQuestion)
				const returnedValue = typeof (specificationAgent as { getReturnedValue?: <T = unknown>() => T | undefined }).getReturnedValue === 'function'
					? specificationAgent.getReturnedValue<unknown>()
					: undefined
				const response = returnedValue ?? parseJsonText(String(resultText ?? '').trim())
				return {
					forUser: 'API exploration loaded.',
					forAI: {
						entryPoint: this.api.entryPoint,
						question: normalizedQuestion,
						response,
					},
				}
			},
		})

		this.addTool({
			name: 'write_code',
			description: 'Replace the current code with complete source provided in the tool arguments.',
			parameters: z.object({
				code: z.string().min(1, 'code is required'),
			}).strict(),
			callback: async ({ code }, { setToolState, stopSignal }) => {
				const nextCode = String(code)
				const codeLines = nextCode.split('\n')
				this.authoredSource = nextCode
				setToolState({ forUser: 'Writing code...', path: ['write_code'] })
				try {
					const preflightFailure = await this.getToolPreflightFailure(nextCode, 'write_code', { signal: stopSignal })
					if (preflightFailure) {
						this.executionResult = preflightFailure
						return {
							forUser: `Code updated (${codeLines.length} lines). Sandbox verification failed, but the new code was kept.`,
							forAI: {
								ok: true,
								kind: 'write_code',
								language: 'js',
								codeLines: codeLines.length,
								test: {
									enabled: true,
									...preflightFailure,
								},
							},
						}
					}
					const test = await this.testForTool(nextCode, { signal: stopSignal })
					return {
						forUser: test.enabled && !test.success
							? `Code updated (${codeLines.length} lines). Test failed, but the new code was kept.`
							: `Code updated (${codeLines.length} lines).`,
						forAI: {
							ok: true,
							kind: 'write_code',
							language: 'js',
							codeLines: codeLines.length,
							test,
						},
					}
				} finally {
					setToolState(undefined)
				}
			},
		})

		this.addTool({
			name: 'edit_code',
			description: [
				'Patch the current code using one or more contextual unified diff hunk strings.',
				'Each hunk must start with @@ and use exact unified-diff body lines prefixed by space, +, -, or \\.',
				'Example: "@@\\n const value = 1;\\n-console.log(value)\\n+console.log(value + 1)". Copy context and removed lines exactly from read_code_file.',
			].join('\n'),
			parameters: z.object({
				hunks: z.array(z.string().min(1, 'Each hunk must be non-empty')).min(1, 'Provide at least one hunk'),
			}).strict(),
			callback: async ({ hunks }, { setToolState, stopSignal }) => {
				const code = this.authoredSource ?? ''
				if (!code) {
					throw new Error('edit_code requires non-empty current code. Use write_code first.')
				}
				const originalMetadata = this.getCodeBufferState(code)
				let updatedCode = code
				let appliedHunks = 0
				for (let index = 0; index < hunks.length; index += 1) {
					const rawHunk = String(hunks[index] ?? '')
					let parsedHunks: string[]
					try {
						parsedHunks = splitContextHunks(rawHunk)
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error)
						throw new Error(`edit_code rejected hunk group index ${index} of ${hunks.length}. ${message}`)
					}
					for (const parsedHunk of parsedHunks) {
						const hunkIndex = appliedHunks
						try {
							updatedCode = applyContextHunkByContent({
								original: updatedCode,
								hunk: parsedHunk,
							})
							appliedHunks += 1
						} catch (error) {
							const message = error instanceof Error ? error.message : String(error)
							throw new Error(`edit_code failed at hunk index ${hunkIndex}. ${message} Read the current code and regenerate hunks from fresh code.`)
						}
					}
				}
				this.authoredSource = updatedCode
				const updatedMetadata = this.getCodeBufferState(updatedCode)
				setToolState({ forUser: 'Editing code...', path: ['edit_code'] })
				try {
					const preflightFailure = await this.getToolPreflightFailure(updatedCode, 'edit_code', { signal: stopSignal })
					if (preflightFailure) {
						this.executionResult = preflightFailure
						return {
							forUser: `Code edited (${appliedHunks} hunk${appliedHunks === 1 ? '' : 's'}). Sandbox verification failed, but the edited code was kept.`,
							forAI: {
								ok: true,
								kind: 'edit_code',
								applied_hunks: appliedHunks,
								original_lines: this.getCodeBufferLineCount(originalMetadata),
								updated_lines: this.getCodeBufferLineCount(updatedMetadata),
								test: {
									enabled: true,
									...preflightFailure,
								},
							},
						}
					}
					const test = await this.testForTool(updatedCode, { signal: stopSignal })
					return {
						forUser: test.enabled && !test.success
							? `Code edited (${appliedHunks} hunk${appliedHunks === 1 ? '' : 's'}). Test failed, but the edited code was kept.`
							: `Code edited (${appliedHunks} hunk${appliedHunks === 1 ? '' : 's'}).`,
						forAI: {
							ok: true,
							kind: 'edit_code',
							applied_hunks: appliedHunks,
							original_lines: this.getCodeBufferLineCount(originalMetadata),
							updated_lines: this.getCodeBufferLineCount(updatedMetadata),
							test,
						},
					}
				} finally {
					setToolState(undefined)
				}
			},
		})

		this.addTool({
			name: 'read_code_file',
			description: 'Read the current code by line range (0-based, inclusive). If no range is provided, returns the full code.',
			parameters: z.object({
				startLine: z.number().int().optional().describe('0-based start line index (inclusive).'),
				endLine: z.number().int().optional().describe('0-based end line index (inclusive).'),
			}).strict(),
			callback: async ({ startLine, endLine }) => {
				const code = this.authoredSource ?? ''
				const snapshot = this.getCodeBufferSnapshot(code)
				const codeIsEmpty = this.isCodeBufferEmpty(snapshot.state)
				const rawLines = codeIsEmpty ? [] : code.split(/\r\n|\n/)
				const lineCount = this.getCodeBufferLineCount(snapshot.state)

				if (codeIsEmpty) {
					return {
						forUser: 'Current code is empty.',
						forAI: {
							code: '<empty>',
							state: {
								...snapshot.state,
							},
							semanticSnapshot: snapshot.semanticSnapshot,
						},
					}
				}

				let start = typeof startLine === 'number' ? startLine : 0
				let end = typeof endLine === 'number' ? endLine : lineCount - 1
				start = Math.max(0, Math.min(start, lineCount - 1))
				end = Math.max(0, Math.min(end, lineCount - 1))
				if (end < start) {
					throw new Error(`Invalid line range for read_code_file: startLine=${start}, endLine=${end}`)
				}

				const selectedCode = rawLines.slice(start, end + 1).join('\n')
				return {
					forUser: `Code lines ${start + 1}-${end + 1} loaded (1-based).`,
					forAI: {
						code: selectedCode,
						range: {
							startLineIndex: start,
							endLineIndex: end,
						},
						state: {
							...snapshot.state,
						},
						semanticSnapshot: snapshot.semanticSnapshot,
					},
				}
			},
		})

		this.addTool({
			name: 'read_semantic_snapshot',
			description: 'Return an AST-backed semantic snapshot of the current code.',
			parameters: z.object({}).strict(),
			callback: async () => {
				const snapshot = this.getCodeBufferSnapshot(this.authoredSource)
				return {
					forUser: snapshot.semanticSnapshot
						? 'Semantic code snapshot loaded.'
						: 'Current code is empty.',
					forAI: snapshot,
				}
			},
		})
	}

	private setReturnStateFromResponse(returned: unknown): void {
		const payload = returned && typeof returned === 'object' && !Array.isArray(returned)
			? returned as Record<string, unknown>
			: undefined
		const status = payload?.status === 'fail' ? 'fail' : 'success'
		const trimmedMessage = typeof payload?.message === 'string' ? payload.message.trim() : ''
		const trimmedReason = typeof payload?.reason === 'string' ? payload.reason.trim() : ''
		const resultText = trimmedMessage
			|| trimmedReason
			|| stringifyReturnPayload(returned, this.operationMode === 'read' ? 'read completed' : 'write completed')
		const snapshot = this.getCodeBufferSnapshot(this.authoredSource)
		if (status === 'fail' && !trimmedReason) {
			throw new Error('return with status="fail" requires a non-empty reason.')
		}
		if (status === 'success' && this.runMode === 'write' && this.isCodeBufferEmpty(snapshot.state)) {
			throw new Error('return with status="success" requires non-empty code for write runs. Use write_code or edit_code first, or return fail.')
		}
		if (status === 'success' && this.runMode === 'write' && typeof this.testCallback === 'function' && !this.hasSuccessfulTestResult()) {
			throw new Error('return with status="success" requires the latest code test to succeed. Continue editing, or return fail with the test error.')
		}
		this.returnState = {
			status,
			message: trimmedMessage || undefined,
			reason: trimmedReason || undefined,
			resultText,
		}
	}

	private syncReturnStateFromAgentReturn(): void {
		const returned = this.getReturnedValue<unknown>()
		if (returned === undefined) return
		this.setReturnStateFromResponse(returned)
		void this.persistRunSkillMutations(returned)
	}

	private hasSkillAgentRuntime(): boolean {
		if (this.cog) return true
		const transport = this.llm.transportConfig
		return !!transport?.baseUrl || (Array.isArray(transport?.llms) && transport.llms.length > 0)
	}

	private createSkillAgent(): SkillAgent {
		return new SkillAgent({
			cog: this.cog,
			session: this.session,
			llm: this.cog ? undefined : new LLM(this.llm.model, '', { transport: this.llm.transportConfig }),
		})
	}

	private isSuccessfulSkillRun(response: unknown): boolean {
		const status = typeof response === 'object' && response && 'status' in response
			? String((response as { status?: unknown }).status ?? '').trim().toLowerCase()
			: ''
		return status === 'success'
	}

	private async loadInitialSkillContext(instruction: string, subAgent?: SubAgentHelper): Promise<string | undefined> {
		const normalizedInstruction = this.normalizeSkillInstruction(instruction)
		if (!normalizedInstruction) return undefined
		try {
			const skillAgent = subAgent
				? subAgent(SkillAgent, {
					llm: this.cog ? undefined : new LLM(this.llm.model, '', { transport: this.llm.transportConfig }),
				})
				: this.createSkillAgent()
			const context = await skillAgent.load({
				instruction: normalizedInstruction,
				entryPoint: this.api.entryPoint,
				preferredAgentType: 'code-agent',
				mode: this.operationMode,
				limit: 4,
			})
			this.loadedSkillItems = skillAgent.getLoadedItems()
			return context
		} catch (error) {
			if (this.debugEnabled) console.warn('[CodeAgent] Failed to load learned skills.', {
				entryPoint: this.api.entryPoint,
				error,
			})
			return undefined
		}
	}

	private async persistRunSkillMutations(response: unknown): Promise<void> {
		const instruction = this.normalizeSkillInstruction(this.currentInstruction)
		if (!instruction || !this.hasSkillAgentRuntime()) return
		try {
			const skillAgent = this.createSkillAgent()
			const mutations = await skillAgent.distillMutations({
				agentType: 'code-agent',
				entryPoint: this.api.entryPoint,
				mode: this.operationMode,
				instruction,
				messages: this.messages,
				finalResponse: response,
				evidenceKind: this.isSuccessfulSkillRun(response) ? 'successful-run' : 'failed-run',
				relatedSkills: this.loadedSkillItems.map(({ query, skill }) => ({ query, skill })),
			})
			if (mutations.length > 0) {
				await applyAgentSkillMutations({ mutations, cog: this.cog })
			}
		} catch (error) {
			if (this.debugEnabled) console.warn('[CodeAgent] Failed to persist distilled skill mutations.', {
				entryPoint: this.api.entryPoint,
				error,
			})
		}
	}

	private async execute(args: { code: string; payload: unknown }, options?: { signal?: AbortSignal }) {
		return this.sandboxClient.execWithBuildApi(
			{
				code: args.code,
				entryPoint: this.api.entryPoint,
				buildApiPayload: args.payload,
			},
			options,
		)
	}

	private async assertSourceForTool(code: string, sourceName: string, options?: { signal?: AbortSignal }): Promise<void> {
		await this.assertSandboxJavaScriptSource(
			code,
			sourceName,
			this.initialBuildApiPayload ?? this.buildApiPayload,
			options ?? { signal: this.stopController.signal },
		)
	}

	private async getToolPreflightFailure(
		code: string,
		sourceName: string,
		options?: { signal?: AbortSignal },
	): Promise<CodeAgentVerificationSummary | undefined> {
		try {
			await this.assertSourceForTool(code, sourceName, options)
			return undefined
		} catch (error) {
			if (error instanceof CodeAgentExecutionError && isSandboxSetupFailure(error.diagnostics?.error)) {
				throw error
			}
			return buildCodeAgentVerificationSummary({
				stage: 'preflight',
				success: false,
				result: this.getToolExecutionFailureResult(error),
			})
		}
	}

	private async assertSandboxJavaScriptSource(code: string, sourceName: string, buildApiPayload: unknown, options?: { signal?: AbortSignal }): Promise<void> {
		try {
			const result = await this.execute({
				code,
				payload: buildApiPayload,
			}, options)
			if (!result.error) return
			throw new CodeAgentExecutionError(
				[
					`${sourceName} rejected source during sandbox JS preflight.`,
					buildExecutionErrorMessage({
						entryPoint: this.api.entryPoint,
						error: result.error,
						fallbackMessage: result.error.message,
					}),
				].join('\n'),
				{
					entryPoint: this.api.entryPoint,
					error: result.error,
					result,
				},
			)
		} catch (error) {
			if (error instanceof CodeAgentExecutionError) throw error
			const wrapped = this.toCodeAgentExecutionError(error)
			throw new CodeAgentExecutionError(
				`${sourceName} rejected source during sandbox JS preflight.\n${wrapped.message}`,
				wrapped.diagnostics,
			)
		}
	}

	private getCodeBufferState(code?: string): CodeBufferState {
		const currentCode = typeof code === 'string' ? code : ''
		if (!currentCode) {
			return {
				current_code: 'empty',
			}
		}

		const lines = currentCode.split(/\r\n|\n/)
		return {
			current_code_line_count: lines.length,
		}
	}

	private isCodeBufferEmpty(state: CodeBufferState): boolean {
		return 'current_code' in state && state.current_code === 'empty'
	}

	private getCodeBufferLineCount(state: CodeBufferState): number {
		return 'current_code_line_count' in state ? state.current_code_line_count : 0
	}

	private getCodeBufferSnapshot(code?: string): CodeBufferSnapshot {
		return {
			state: this.getCodeBufferState(code),
			semanticSnapshot: buildCodeSemanticSnapshot(code),
		}
	}

	private async getInitialSandboxGlobalsSnapshot(): Promise<SandboxBuildApiGlobalsSnapshotResult | undefined> {
		if (this.initialBuildApiPayload === undefined) return undefined
		const snapshot = await this.sandboxClient.getBuildApiGlobalsSnapshot({
			entryPoint: this.api.entryPoint,
			buildApiPayload: this.initialBuildApiPayload,
		})
		if (!snapshot?.entries?.length) return undefined
		return {
			entries: snapshot.entries.map((entry) => ({
				name: entry.name,
				type: entry.type,
				constructorName: entry.constructorName,
				preview: entry.preview,
				length: entry.length,
			})),
		}
	}

	private hasSuccessfulTestResult(): boolean {
		if (typeof this.testCallback !== 'function') return false
		const result = this.executionResult
		if (!result) return true
		return !hasCodeAgentVerificationFailure(result)
	}

	private getLatestVerificationError(): string | undefined {
		const result = this.executionResult
		if (!result) return undefined
		const details = normalizeCodeAgentVerificationDetails(result)
		const error = typeof details.error === 'string' ? details.error.trim() : ''
		if (error) return error
		const reportMessage = typeof details.errorReport?.message === 'string' ? details.errorReport.message.trim() : ''
		return reportMessage || undefined
	}

	protected override buildBudgetStopPayload(decision: AgentBudgetDecision): Record<string, unknown> {
		if (this.runMode === 'write' && this.executionResult && !this.hasSuccessfulTestResult()) {
			return {
				status: 'fail',
				reason: 'budget_exhausted_after_failed_verification',
				message: 'The code agent reached its execution budget before producing code that passed sandbox verification.',
				latestError: this.getLatestVerificationError(),
				budget: decision.metrics,
			}
		}
		return super.buildBudgetStopPayload(decision)
	}

	protected override handleBudgetStop(decision: AgentBudgetDecision): void {
		if (decision.action !== 'stop') return
		const payload = this.buildBudgetStopPayload(decision)
		this.setReturnedValue(payload)
		this.setReturnStateFromResponse(payload)
		this.stop()
	}

	protected override async buildInitialInstructionContext(instruction: string): Promise<string> {
		const lines = [] as string[]
		lines.push(
			`Run mode: ${this.operationMode}`,
			'Current code snapshot:',
			JSON.stringify(this.getCodeBufferSnapshot(this.authoredSource), null, 2),
		)
		const globalsSnapshot = await this.getInitialSandboxGlobalsSnapshot().catch(() => undefined)
		if (globalsSnapshot?.entries?.length) {
			lines.push(
				'Current sandbox globals entries:',
				JSON.stringify(globalsSnapshot, null, 2),
			)
		}
		lines.push(
			'Use read_code_file if you need actual code content. Use read_semantic_snapshot if you need the AST-backed summary again after edits.',
			'This agent writes JavaScript only. Call write_code with exactly: { code: string }.',
			'Do not call JSON.stringify. It is disabled in the sandbox because guarded runtime proxies may expose only a declared API surface.',
			'Use loaded learned skills first when they directly match the task.',
		)
		return lines.join('\n')
	}

	private async testForTool(code: string, options?: { signal?: AbortSignal }): Promise<CodeAgentToolVerificationSummary> {
		const enabled = typeof this.testCallback === 'function'
		if (!enabled) {
			this.executionResult = undefined
			return {
				enabled: false,
				stage: 'test',
				success: true,
			}
		}

		this.executionResult = undefined
		try {
			options?.signal?.throwIfAborted?.()
			const testResult = await this.testGeneratedCode(code)
			options?.signal?.throwIfAborted?.()
			const normalized = buildCodeAgentVerificationSummary({
				stage: 'test',
				success: !hasCodeAgentVerificationFailure(normalizeCodeAgentVerificationDetails(testResult)),
				result: testResult,
			})
			this.executionResult = normalized
			return {
				enabled: true,
				...normalized,
			}
		} catch (error) {
			const normalized = buildCodeAgentVerificationSummary({
				stage: 'test',
				success: false,
				result: this.getTestErrorResult(error),
			})
			this.executionResult = normalized
			return {
				enabled: true,
				...normalized,
			}
		}
	}

	private getTestErrorResult(error: unknown): CodeAgentVerificationDetails {
		const message = error instanceof Error ? error.message : String(error)
		if (error && typeof error === 'object') {
			const errorResult = (error as { result?: unknown }).result
			if (this.isSandboxWorkerExecWithBuildApiResult(errorResult)) {
				return this.extractTestResultFromExecuteResult(errorResult, message)
			}
		}
		return {
			error: message,
		} satisfies CodeAgentTestResult
	}

	private getToolExecutionFailureResult(error: unknown): CodeAgentTestResult {
		if (error instanceof CodeAgentExecutionError && error.diagnostics?.result) {
			return this.extractTestResultFromExecuteResult(error.diagnostics.result, error.message)
		}
		const testErrorResult = this.getTestErrorResult(error)
		return normalizeCodeAgentVerificationDetails(testErrorResult)
	}

	private isSandboxWorkerExecWithBuildApiResult(result: unknown): result is SandboxWorkerExecWithBuildApiResult {
		return !!result
			&& typeof result === 'object'
			&& Array.isArray((result as { logs?: unknown }).logs)
	}

	private extractTestResultFromExecuteResult(
		executeResult: SandboxWorkerExecWithBuildApiResult,
		error?: string,
	): CodeAgentTestResult {
		const testResult: CodeAgentTestResult = {
			logs: executeResult.logs,
			errorReport: executeResult.error,
		}
		if (executeResult.error?.message || error) {
			testResult.error = buildExecutionErrorMessage({
				entryPoint: this.api.entryPoint,
				error: executeResult.error,
				fallbackMessage: error ?? executeResult.error?.message ?? 'Sandbox execution failed.',
			})
		}
		return testResult
	}

	private toCodeAgentExecutionError(error: unknown): CodeAgentExecutionError {
		if (error instanceof CodeAgentExecutionError) return error
		const message = error instanceof Error ? error.message : String(error)
		if (error && typeof error === 'object') {
			const result = (error as { result?: unknown }).result
			if (this.isSandboxWorkerExecWithBuildApiResult(result)) {
				return new CodeAgentExecutionError(
					buildExecutionErrorMessage({
						entryPoint: this.api.entryPoint,
						error: result.error,
						fallbackMessage: message,
					}),
					{
						entryPoint: this.api.entryPoint,
						error: result.error,
						result,
					},
				)
			}
		}
		return new CodeAgentExecutionError([
			`Sandbox execution failed for ${this.api.entryPoint}.`,
			`Reason: ${message}`,
		].join('\n'), { entryPoint: this.api.entryPoint })
	}

	private async testGeneratedCode(code: string): Promise<void | CodeAgentTestResult> {
		if (typeof this.testCallback !== 'function') return
		return await Promise.resolve(this.testCallback(code))
	}

	private isAbortError(error: unknown): boolean {
		return error instanceof Error && error.name === 'AbortError'
	}

	private getLatestAssistantText(): string {
		for (let index = this.messages.length - 1; index >= 0; index -= 1) {
			const message = this.messages[index]
			if (!message || message.role !== 'assistant') continue
			return typeof message.content === 'string' ? message.content : ''
		}
		return ''
	}

	private async runCodeAgentTurn(instruction: string, context?: string): Promise<void> {
		try {
			await this.sendInstruction(instruction, context)
			this.syncReturnStateFromAgentReturn()
		} catch (error) {
			this.syncReturnStateFromAgentReturn()
			if (!(this.returnState && this.isAbortError(error))) {
				throw error
			}
		}
	}

	private resetRunState(args?: { originalCode?: string; test?: CodeAgentTest; runMode?: CodeAgentRunMode; operationMode?: CodeAgentRunMode }): void {
		this.authoredSource = typeof args?.originalCode === 'string' ? args.originalCode : ''
		this.executionResult = undefined
		this.testCallback = args?.test
		this.returnState = undefined
		this.runMode = args?.runMode ?? 'write'
		this.operationMode = args?.operationMode ?? this.runMode
		this.currentInstruction = ''
		this.loadedSkillItems = []
		this.clearReturnedValue()
	}

	async generate(args: {
		instruction: string
		originalCode?: string
		test?: CodeAgentTest
		runMode: CodeAgentRunMode
		operationMode?: CodeAgentRunMode
		context?: string
	}): Promise<{ code: string; result?: unknown }> {
		this.resetRunState({
			originalCode: args.originalCode,
			test: args.test,
			runMode: args.runMode,
			operationMode: args.operationMode ?? args.runMode,
		})
		try {
			this.currentInstruction = String(args.instruction ?? '').trim()
			await this.runCodeAgentTurn(args.instruction, args.context)
		} finally {
			this.testCallback = undefined
		}

		if (!this.returnState) {
			throw new Error('CodeAgent.generate: return was not called before the run stopped.')
		}

		if (this.returnState.status === 'fail') {
			throw new Error(this.returnState.resultText || 'CodeAgent.generate: code generation failed.')
		}

		return {
			code: this.authoredSource ?? '',
			result: this.executionResult,
		}
	}

	async writeCode(instruction: string, originalCode?: string, test?: CodeAgentTest): Promise<string> {
		const { code } = await this.generate({
			instruction,
			originalCode,
			test,
			runMode: 'write',
		})
		return code
	}

	async readCode(instruction: string, originalCode: string): Promise<string> {
		this.resetRunState({ originalCode, runMode: 'read', operationMode: 'read' })
		this.currentInstruction = String(instruction ?? '').trim()
		try {
			await this.sendInstruction(instruction)
			this.syncReturnStateFromAgentReturn()
		} catch (error) {
			this.syncReturnStateFromAgentReturn()
			if (!(this.returnState && this.isAbortError(error))) {
				throw error
			}
		}

		if (!this.returnState) {
			throw new Error('CodeAgent.readCode: return was not called before the run stopped.')
		}

		if (this.returnState.status === 'fail') {
			throw new Error(this.returnState.resultText || 'CodeAgent.readCode: code reading failed.')
		}

		return this.getLatestAssistantText() || this.returnState.resultText
	}

	private normalizeSkillInstruction(instruction: string): string {
		return String(this.currentInstruction || instruction || '').trim()
	}

	async getCodeExecutionResult(args: {
		instruction: string
		context?: string
		payload: unknown
		originalCode?: string
		mode: CodeAgentRunMode
	}): Promise<{ code: string; result: SandboxWorkerExecWithBuildApiResult; resultText?: string }> {
		this.initialBuildApiPayload = args.payload
		const mode = args.mode
		this.operationMode = mode
		let latestExecutionResult: SandboxWorkerExecWithBuildApiResult | undefined
		const { code } = await this.generate({
			instruction: args.instruction,
			originalCode: args.originalCode,
			runMode: mode,
			operationMode: mode,
			context: args.context,
			test: async (nextCode) => {
				const executeResult = await this.execute({
					code: nextCode,
					payload: args.payload,
				}, { signal: this.stopController.signal })
				latestExecutionResult = executeResult
				return this.extractTestResultFromExecuteResult(executeResult)
			},
		}).finally(() => {
			this.initialBuildApiPayload = undefined
		})

		let result: SandboxWorkerExecWithBuildApiResult
		try {
			if (latestExecutionResult && this.isSandboxWorkerExecWithBuildApiResult(latestExecutionResult) && !latestExecutionResult.error) {
				return {
					code,
					result: latestExecutionResult,
					resultText: this.returnState?.resultText,
				}
			}
			result = await this.execute({
				code,
				payload: args.payload,
			}, { signal: this.stopController.signal })
			if (!this.isSandboxWorkerExecWithBuildApiResult(result)) {
				throw new Error('CodeAgent.getCodeExecutionResult: sandbox execution returned invalid result shape.')
			}
			if (result.error) {
				throw new CodeAgentExecutionError(
					buildExecutionErrorMessage({
						entryPoint: this.api.entryPoint,
						error: result.error,
						fallbackMessage: result.error.message,
					}),
					{
						entryPoint: this.api.entryPoint,
						error: result.error,
						result,
					},
				)
			}
		} catch (error) {
			throw this.toCodeAgentExecutionError(error)
		}
		return { code, result, resultText: this.returnState?.resultText }
	}
}


