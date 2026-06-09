import { LLM } from './llm.js'
import { z } from 'zod'

import type { AgentBudgetDecision } from './agentBudget.js'
import { addAgentSkillItems } from './agentSkillStore.js'
import {
	AgentBase,
	type AgentConfig,
	type AgentInstructionInput,
} from './agent.js'
import type { ToolAIResult, ToolState } from './chatTypes.js'

const DEFAULT_RETURN_TOOL_PROMPT = 'Call return({ response }) to stop the agent and hand the final response back to the caller.'
const MAX_RETURN_TOOL_REMINDER_RETRIES = 3
const DEFAULT_MAX_REJECTED_RETURNS = 3
const DEFAULT_RETURN_PARAMETERS = z.unknown()

type WorkerAgentToolContext = {
	stopSignal: AbortSignal
	setToolState: (state?: ToolState | null) => void
	setSubAgent: (args?: { agent: AgentBase; label: string } | null) => void
	subAgent: import('./agent.js').SubAgentHelper
}

export type WorkerAgentReturnCallbackResult = {
	accepted: boolean
	forUser?: string
	forAI?: unknown
}

export type WorkerAgentReturnConfig<TSchema extends z.ZodTypeAny = z.ZodTypeAny> = {
	description?: string
	prompt?: string
	parameters: TSchema
	maxRejectedReturns?: number
	callback?: (response: z.infer<TSchema>, context: WorkerAgentToolContext) => WorkerAgentReturnCallbackResult | void | Promise<WorkerAgentReturnCallbackResult | void>
}

type AgentReturnToolConfig = {
	description?: string
	prompt?: string
	parameters: z.ZodTypeAny
	onReturn?: (response: unknown, context: WorkerAgentToolContext) => WorkerAgentReturnCallbackResult | void | Promise<WorkerAgentReturnCallbackResult | void>
	maxRejectedReturns?: number
}

type AgentSkillConfig = NonNullable<AgentConfig['skills']>

function normalizeMaxRejectedReturns(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_REJECTED_RETURNS
	return Math.max(0, Math.floor(value))
}

function withAcceptedFlag(value: unknown, accepted: boolean): ToolAIResult {
	if (value && typeof value === 'object' && !Array.isArray(value)) {
		return {
			...(value as Record<string, unknown>),
			accepted,
		} as ToolAIResult
	}
	return {
		accepted,
		response: value,
	} as ToolAIResult
}

export type WorkerAgentConfig = AgentConfig

export type WorkerAgentInstructionResult =
	Awaited<ReturnType<AgentBase['sendInstruction']>> & {
		response?: unknown
	}

export class WorkerAgent extends AgentBase {
	#returnedValue?: unknown
	#rejectedReturnCount = 0
	#returnToolRegistered = false
	#returnToolKind?: 'default' | 'custom'
	readonly #skillConfig?: AgentSkillConfig

	constructor(args: WorkerAgentConfig) {
		const systemPrompt = [
			args.systemPrompt ?? '',
		].filter((text): text is string => typeof text === 'string' && text.trim().length > 0).join('\n\n')
		super({
			...args,
			llm: args.llm ?? args.cog?.llm('execute'),
			systemPrompt,
			persistence: args.persistence ?? false,
		})
		this.#skillConfig = args.skills
	}

	protected override hasReturnTool(): boolean {
		return this.hasRegisteredReturnTool(this.turnToolRegistry ?? this.llm.tools)
			|| this.hasRegisteredReturnTool(this.llm.tools)
			|| this.#returnToolKind === undefined
	}

	protected override restrictToolsToReturnOnly(): void {
		if (!this.hasRegisteredReturnTool(this.turnToolRegistry ?? this.llm.tools)) {
			this.ensureReturnTool({ updatePrompt: false })
		}
		const returnTool = this.llm.tools.find((tool) => tool.name === 'return')
		if (!returnTool) return
		this.llm.tools = [returnTool]
	}

	protected override getReturnedValueForAbortHandling(): unknown {
		return this.#returnedValue
	}

	protected override handleBudgetStop(decision: AgentBudgetDecision): void {
		if (decision.action !== 'stop') return
		if (this.getReturnedValue() === undefined) {
			this.setReturnedValue(this.buildBudgetStopPayload(decision))
		}
		super.handleBudgetStop(decision)
	}

	protected override async buildInitialInstructionContext(instruction: string): Promise<string | undefined> {
		const skillConfig = this.#skillConfig
		if (!skillConfig?.preloadInitialContext) return undefined
		const normalizedInstruction = this.normalizeInstructionForSkills(instruction)
		if (!normalizedInstruction) return undefined
		if (!this.hasSkillAgentRuntime()) {
			return await this.buildSkillContext({
				instruction: normalizedInstruction,
				entryPoint: this.resolveSkillEntryPoint(),
				preferredAgentType: skillConfig.agentType,
				mode: this.getSkillOperationMode(),
				limit: 4,
			})
		}
		try {
			const { SkillAgent } = await import('./skillAgent.js')
			const skillAgent = new SkillAgent({
				cog: this.cog,
				session: this.session,
				llm: this.cog ? undefined : new LLM(this.llm.model, '', { transport: this.llm.transportConfig }),
			})
			return await skillAgent.load({
				instruction: normalizedInstruction,
				entryPoint: this.resolveSkillEntryPoint(),
				preferredAgentType: skillConfig.agentType,
				mode: this.getSkillOperationMode(),
				limit: 4,
			})
		} catch (error) {
			if (this.debugEnabled) console.warn(`[${this.constructor.name}] Failed to load learned skills.`, {
				entryPoint: this.resolveSkillEntryPoint(),
				error,
			})
			return undefined
		}
	}

	async sendInstruction(instruction: string, context?: AgentInstructionInput): Promise<WorkerAgentInstructionResult> {
		this.startInstructionRun()
		this.clearReturnedValue()
		const msg = await this.buildUserInstructionMessage(instruction, context)
		let result = await this.sendPreparedInstruction(msg)

		let retryCount = 0
		while (this.hasReturnTool() && this.shouldRequireReturnBeforeFinish() && this.getReturnedValue() === undefined) {
			if (retryCount >= MAX_RETURN_TOOL_REMINDER_RETRIES) {
				throw new Error(`WorkerAgent.sendInstruction: return was not called after ${MAX_RETURN_TOOL_REMINDER_RETRIES} reminder turn(s).`)
			}
			retryCount += 1
			if (this.debugEnabled) console.warn(`[${this.constructor.name}] return tool was not called; sending reminder ${retryCount}/${MAX_RETURN_TOOL_REMINDER_RETRIES}.`, {
				instructionPreview: instruction.slice(0, 200),
				retryCount,
			})
			result = await this.sendPreparedInstruction({
				role: 'user',
				instruction: this.buildMissingReturnReminder(retryCount),
			})
		}

		const returnedValue = this.getReturnedValue()
		if (returnedValue !== undefined) {
			void this.persistSkillsFromSuccessfulReturn(instruction, returnedValue)
		}

		return {
			...result,
			...(returnedValue !== undefined
				? {
					response: returnedValue,
				}
				: {}),
		}
	}

	override clear() {
		this.clearReturnedValue()
		super.clear()
	}

	setReturnedValue(value: unknown): void {
		this.#returnedValue = value
	}

	getReturnedValue<T = unknown>(): T | undefined {
		return this.#returnedValue as T | undefined
	}

	clearReturnedValue(): void {
		this.#returnedValue = undefined
		this.#rejectedReturnCount = 0
	}

	private shouldRequireReturnBeforeFinish(): boolean {
		return this.#returnToolKind === 'custom' || this.isReturnOnlyBudgetMode()
	}

	onReturn<TSchema extends z.ZodTypeAny>(config: WorkerAgentReturnConfig<TSchema>): this {
		this.registerReturnTool({
			kind: 'custom',
			description: config.description,
			prompt: config.prompt,
			parameters: config.parameters,
			onReturn: config.callback as AgentReturnToolConfig['onReturn'],
			maxRejectedReturns: config.maxRejectedReturns,
		})
		this.ensureReturnPrompt(config.prompt)
		return this
	}

	override addTool<TSchema extends z.ZodTypeAny>(tool: {
		name: string
		description: string
		parameters: TSchema
		callback: (args: z.infer<TSchema> & { call_id?: string }, context: WorkerAgentToolContext) => unknown
	}): this {
		return super.addTool(tool as unknown as Parameters<AgentBase['addTool']>[0])
	}

	protected registerReturnTool(config: AgentReturnToolConfig & { kind?: 'default' | 'custom' }): void {
		const kind = config.kind ?? 'custom'
		if (this.#returnToolRegistered && !(this.#returnToolKind === 'default' && kind === 'custom')) {
			throw new Error(`${this.constructor.name}: return tool is already registered.`)
		}
		this.#returnToolRegistered = true
		this.#returnToolKind = kind
		const maxRejectedReturns = normalizeMaxRejectedReturns(config.maxRejectedReturns)
		const parameters = z.object({
			response: config.parameters,
		}).passthrough()
		this.addTool({
			name: 'return',
			description: config.description ?? 'Stop the agent and return a final response payload to the caller.',
			parameters,
			callback: async (input, context) => {
				const response = input.response
				const result = await Promise.resolve(config.onReturn?.(response, context))
				const accepted = result?.accepted !== false
				if (!accepted) {
					this.#rejectedReturnCount += 1
					const reachedLimit = this.#rejectedReturnCount > maxRejectedReturns
					if (!reachedLimit) {
						return {
							forUser: result?.forUser ?? `Return was not accepted (${this.#rejectedReturnCount}/${maxRejectedReturns}).`,
							forAI: withAcceptedFlag(result?.forAI ?? {
								ok: false,
								kind: 'return',
								reason: 'return_not_accepted',
								rejectedReturnCount: this.#rejectedReturnCount,
								maxRejectedReturns,
							}, false),
						}
					}
					this.setReturnedValue(response)
					this.stop()
					return {
						forUser: result?.forUser ?? `Return was not accepted after ${maxRejectedReturns} retry attempt(s); stopping.`,
						forAI: withAcceptedFlag(result?.forAI ?? {
							ok: false,
							kind: 'return',
							reason: 'max_rejected_returns_reached',
							rejectedReturnCount: this.#rejectedReturnCount,
							maxRejectedReturns,
						}, false),
					}
				}
				this.setReturnedValue(response)
				this.stop()
				return {
					forUser: result?.forUser ?? 'Agent returned control to the caller.',
					forAI: withAcceptedFlag(result?.forAI ?? { ok: true, kind: 'return', response }, true),
				}
			},
		})
	}

	private ensureReturnTool(options?: { updatePrompt?: boolean }): void {
		if (this.hasRegisteredReturnTool(this.llm.tools)) return
		this.registerReturnTool({
			kind: 'default',
			parameters: DEFAULT_RETURN_PARAMETERS,
		})
		if (options?.updatePrompt !== false) {
			this.ensureReturnPrompt()
		}
	}

	private hasRegisteredReturnTool(tools: typeof this.llm.tools): boolean {
		return tools.some((tool) => tool.name === 'return')
	}

	private ensureReturnPrompt(prompt?: string): void {
		if (prompt || !this.llm.systemPrompt.includes(DEFAULT_RETURN_TOOL_PROMPT)) {
			const nextPrompt = [
				DEFAULT_RETURN_TOOL_PROMPT,
				prompt,
				this.llm.systemPrompt,
			].filter((text): text is string => typeof text === 'string' && text.trim().length > 0).join('\n\n')
			this.llm.systemPrompt = nextPrompt
		}
	}

	protected buildMissingReturnReminder(retryCount: number): string {
		return [
			`Protocol reminder ${retryCount}/${MAX_RETURN_TOOL_REMINDER_RETRIES}: the run is still active because return was not called.`,
			'Return-enabled agents must call return({ response }) before the turn can finish.',
			'Next you must do one of the following:',
			'- call return({ response }) with the best final or partial result now',
			'- if the task is blocked or failed, call return({ response: { status: "fail", reason?, message? } })',
			'- or continue the work briefly and then call return explicitly',
		].join('\n')
	}

	protected resolveSkillEntryPoint(): string | undefined {
		const value = this.#skillConfig?.entryPoint
		if (typeof value === 'function') {
			const resolved = value()
			return typeof resolved === 'string' ? resolved.trim() || undefined : undefined
		}
		return typeof value === 'string' ? value.trim() || undefined : undefined
	}

	private hasSkillAgentRuntime(): boolean {
		if (this.cog) return true
		const transport = this.llm.transportConfig
		return !!transport?.baseUrl || (Array.isArray(transport?.llms) && transport.llms.length > 0)
	}

	protected async persistSkillsFromSuccessfulReturn(instruction: string, response: unknown): Promise<void> {
		const skillConfig = this.#skillConfig
		if (!skillConfig) return
		if (typeof skillConfig.isSuccess === 'function' && !skillConfig.isSuccess(response)) return
		const normalizedInstruction = this.normalizeInstructionForSkills(instruction)
		if (!normalizedInstruction) return
		if (!this.hasSkillAgentRuntime()) return
		try {
			const { SkillAgent } = await import('./skillAgent.js')
			const skillAgent = new SkillAgent({
				cog: this.cog,
				session: this.session,
				llm: this.cog ? undefined : new LLM(this.llm.model, '', { transport: this.llm.transportConfig }),
			})
			const items = await skillAgent.distill({
				agentType: skillConfig.agentType,
				entryPoint: this.resolveSkillEntryPoint(),
				mode: this.getSkillOperationMode(),
				instruction: normalizedInstruction,
				messages: this.messages,
				finalResponse: response,
				evidenceKind: skillConfig.evidenceKind,
			})
			if (items.length > 0) {
				await addAgentSkillItems({ items })
			}
		} catch (error) {
			if (this.debugEnabled) console.warn(`[${this.constructor.name}] Failed to persist distilled skills.`, {
				entryPoint: this.resolveSkillEntryPoint(),
				error,
			})
		}
	}
}
