import { LLM, type LLMStats, type OpenAIContent, type OpenAIMessage } from './llm.js'
import {
	AgentBase,
	type AgentConfig,
	type AgentInstructionInput,
	type AgentInstructionContext,
	type AgentInitialContextHookContext,
	AgentBackend,
	type ImageNaturalSize,
} from './agent.js'
import { normalizeChatMarkdown } from './chatMarkdown.js'
import type { ChatMessage, ChatStatus, PlanStep, ToolWrittenItem, UserMessage } from './chatTypes.js'
import { registerPlanningTools } from './defaultTools.js'
import { buildRecallAgentInstruction, getPriorHistoryMessages, RecallAgent, registerRecallTool } from './recallAgent.js'

export type { ImageNaturalSize }
export { AgentBackend as ChatAgentBackend }

export type ChatAgentVersionControl<TSnapshot = unknown> = {
	getSnapshot: () => TSnapshot | Promise<TSnapshot>
	restoreSnapshot: (snapshot: TSnapshot) => void | Promise<void>
}

function zeroStats(): LLMStats {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cached_tokens: 0,
		totalCost: 0,
	}
}

function subtractStats(a?: Partial<LLMStats> | null, b?: Partial<LLMStats> | null): LLMStats {
	const left = a ?? zeroStats()
	const right = b ?? zeroStats()
	return {
		inputTokens: Math.max(0, Number(left.inputTokens ?? 0) - Number(right.inputTokens ?? 0)),
		outputTokens: Math.max(0, Number(left.outputTokens ?? 0) - Number(right.outputTokens ?? 0)),
		cached_tokens: Math.max(0, Number(left.cached_tokens ?? 0) - Number(right.cached_tokens ?? 0)),
		totalCost: Math.max(0, Number(left.totalCost ?? 0) - Number(right.totalCost ?? 0)),
	}
}

export type ChatAgentConfig = Omit<AgentConfig, 'llm'> & {
	llm?: LLM
	plan?: boolean
	versionControl?: ChatAgentVersionControl<unknown>
}

export type ChatAgentInstructionContext = AgentInstructionContext & {
	status?: ChatStatus
}

type IncompletePlanState = {
	steps: PlanStep[]
	nextStepIndex: number
	nextStep: PlanStep
}

const DEFAULT_CHAT_AGENT_SYSTEM_PROMPT = [
	'Return reply in valid GitHub-flavored markdown.',
	'For markdown tables, put each row on its own line.',
	'If task is complex, break it down into smaller steps (plan) and execute them iteratively.',
	'Report brief summary in assistant messages during process',
].join(' ')

const MAX_CHAT_AGENT_PLAN_REMINDER_TURNS = 3

function getIncompletePlanState(planSteps?: PlanStep[]): IncompletePlanState | undefined {
	if (!Array.isArray(planSteps) || planSteps.length === 0) return undefined
	for (let index = 0; index < planSteps.length; index += 1) {
		const step = planSteps[index]
		if (!step || step.completed) continue
		return {
			steps: planSteps,
			nextStepIndex: index,
			nextStep: step,
		}
	}
	return undefined
}

function formatPlanReminderText(step: PlanStep, index: number): string {
	const title = String(step.title ?? '').trim() || `Step ${index + 1}`
	const description = String(step.description ?? '').trim()
	return `${index + 1}. ${step.completed ? '[x]' : '[ ]'} ${title}${description ? `: ${description}` : ''}`
}

function formatStatusForContext(status: ChatStatus | undefined): string {
	if (!status) return ''
	const value = status.forAI
	if (value == null) return ''
	if (typeof value === 'string') return value.trim()
	try {
		return JSON.stringify(value, null, 2)
	} catch {
		return String(value)
	}
}

function normalizeAttachedAssetName(value: string): string {
	const raw = String(value ?? '').trim()
	if (!raw) return ''
	if (/^data:/i.test(raw) || /^https?:\/\//i.test(raw)) return ''
	const normalized = raw.replace(/\\/g, '/').replace(/^\/+/, '')
	const [withoutHash] = normalized.split('#', 1)
	const [withoutQuery] = withoutHash.split('?', 1)
	const segments = withoutQuery.split('/').filter(Boolean)
	return String(segments[segments.length - 1] ?? withoutQuery ?? '').trim()
}

function buildAttachedAssetContext(images?: string[]): string | undefined {
	const normalized = Array.isArray(images)
		? images
			.map((image) => normalizeAttachedAssetName(image))
			.filter(Boolean)
		: []
	if (normalized.length === 0) return undefined
	return [
		`Attached image assets (${normalized.length}):`,
		...normalized.map((image) => `- ${image}`),
	].join('\n')
}

function mergeUserContextWithAttachedAssets(context: string | undefined, images?: string[]): string | undefined {
	const assetContext = buildAttachedAssetContext(images)
	if (!assetContext) return context
	const normalizedContext = typeof context === 'string' ? context.trim() : ''
	if (!normalizedContext) return assetContext
	if (normalizedContext.includes(assetContext)) return normalizedContext
	return `${normalizedContext}\n\n${assetContext}`
}

function mergeRecallContext(context: string | undefined, recallNotes: string | undefined): string | undefined {
	const normalizedRecallNotes = String(recallNotes ?? '').trim()
	if (!normalizedRecallNotes) return context
	const recallContext = `Relevant prior conversation, for reference only:\n${normalizedRecallNotes}`
	const normalizedContext = typeof context === 'string' ? context.trim() : ''
	if (!normalizedContext) return recallContext
	if (normalizedContext.includes(recallContext)) return normalizedContext
	return `${recallContext}\n\n${normalizedContext}`
}

function removeDanglingAssistantToolCall(messages: ChatMessage[]): ChatMessage[] {
	const last = messages[messages.length - 1]
	if (last?.role !== 'assistant') return messages
	if (!Array.isArray(last.toolCalls) || last.toolCalls.length === 0) return messages
	return messages.slice(0, -1)
}

function formatCurrentTimeContext(date = new Date()): string {
	const pad = (value: number) => String(value).padStart(2, '0')
	const year = date.getFullYear()
	const month = pad(date.getMonth() + 1)
	const day = pad(date.getDate())
	const hours = pad(date.getHours())
	const minutes = pad(date.getMinutes())
	const seconds = pad(date.getSeconds())
	const timezone = typeof Intl !== 'undefined'
		? Intl.DateTimeFormat().resolvedOptions().timeZone
		: ''
	return `Current date and time: ${year}-${month}-${day} ${hours}:${minutes}:${seconds}${timezone ? ` (${timezone})` : ''}`
}

function mergeCurrentTimeContext(context: string | undefined): string {
	const normalizedContext = typeof context === 'string' ? context.trim() : ''
	const withoutPriorTime = normalizedContext
		.split('\n')
		.filter((line) => !/^Current date and time:/i.test(line.trim()))
		.join('\n')
		.trim()
	const timeContext = formatCurrentTimeContext()
	return withoutPriorTime ? `${timeContext}\n\n${withoutPriorTime}` : timeContext
}

export class ChatAgent extends AgentBase {
	declare readonly backend: AgentBackend
	#versionControl?: ChatAgentVersionControl<unknown>
	#turnStatsBaseline?: LLMStats
	#lastTurnStats: LLMStats = zeroStats()
	#turnStartedAt?: number
	#lastTurnExecutionTimeMs = 0
	#versionSnapshotsByTurnId = new Map<string, unknown>()

	constructor(args: ChatAgentConfig) {
		const systemPrompt = [
			DEFAULT_CHAT_AGENT_SYSTEM_PROMPT,
			args.systemPrompt,
		].filter((text): text is string => typeof text === 'string' && text.trim().length > 0).join('\n\n')

		super({
			llm: args.llm ?? args.cog?.resolveLLM('chat'),
			cog: args.cog,
			session: args.session,
			systemPrompt,
			namespace: args.namespace,
			persistence: args.persistence ?? true,
			assetStore: args.assetStore,
			media: args.media,
			search: args.search,
			debug: args.debug,
		})
		this.#versionControl = args.versionControl
		if (args.plan ?? true) {
			registerPlanningTools(this)
		}
		registerRecallTool(this)
		this.onInitialContext(async ({ instruction, context, subAgent, setToolState }) => {
			const normalizedContext = this.normalizeInstructionContext(instruction, context, { warnOnLargeContext: false })
			const recallNotes = await this.#buildInitialRecallNotes(instruction, normalizedContext?.context, this.messages, {
				subAgent,
				setToolState,
			})
			return recallNotes ? { context: mergeRecallContext(undefined, recallNotes), replaceContext: true } : undefined
		})
		const loaded = removeDanglingAssistantToolCall(this.backend.loadMessages())
		if (loaded.length > 0) {
			super.setMessages(loaded, { hydrating: true })
		}
		this.llm.replaceMessages([])
	}

	#resetLLMHistoryForNextUserTurn() {
		this.llm.replaceMessages([])
	}

	#beginTurnStatsTracking() {
		this.#turnStatsBaseline = this.getAggregatedStats()
		this.#lastTurnStats = zeroStats()
		this.#turnStartedAt = Date.now()
		this.#lastTurnExecutionTimeMs = 0
	}

	#finishTurnStatsTracking() {
		if (!this.#turnStatsBaseline) return
		this.#lastTurnStats = subtractStats(this.getAggregatedStats(), this.#turnStatsBaseline)
		this.#turnStatsBaseline = undefined
		if (typeof this.#turnStartedAt === 'number') {
			this.#lastTurnExecutionTimeMs = Math.max(0, Date.now() - this.#turnStartedAt)
			this.#turnStartedAt = undefined
		}
	}

	#makeTurnId(): string {
		if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
			return crypto.randomUUID()
		}
		return `turn-${Date.now()}-${Math.random().toString(16).slice(2)}`
	}

	async #buildInitialRecallNotes(
		instruction: string,
		context: string | undefined,
		historyMessages: ChatMessage[] = this.messages,
		helpers?: Pick<AgentInitialContextHookContext, 'subAgent' | 'setToolState'>,
	): Promise<string | undefined> {
		const priorHistory = getPriorHistoryMessages(historyMessages)
		if (priorHistory.length === 0) return undefined

		try {
			const setToolState = helpers?.setToolState ?? ((state) => this.setToolState(state))
			setToolState({ forUser: 'Reaching back into prior conversation...', path: ['recallAgent'] })
			const recallAgent = helpers?.subAgent
				? helpers.subAgent(RecallAgent, { historyMessages: priorHistory })
				: new RecallAgent({
					cog: this.cog,
					session: this.session,
					historyMessages: priorHistory,
				})
			try {
				const offUpdate = recallAgent.onUpdate((messages) => {
					for (let i = messages.length - 1; i >= 0; i -= 1) {
						const message = messages[i]
						if (message?.role === 'tool') {
							const text = String(message.forUser ?? '').trim()
							if (!text) continue
							setToolState({ forUser: text, path: ['recallAgent'] })
							return
						}
						if (message?.role === 'assistant') {
							const text = String(message.content ?? '').trim()
							if (!text) continue
							setToolState({ forUser: text, path: ['recallAgent'] })
							return
						}
					}
				})
				try {
					const { resultText } = await recallAgent.sendInstruction(buildRecallAgentInstruction({
						instruction,
						context,
					}))
					const recallNotes = String(resultText ?? '').trim()
					return recallNotes || undefined
				} finally {
					offUpdate()
				}
			} finally {
				recallAgent.clear()
				setToolState(undefined)
			}
		} catch (error) {
			;(helpers?.setToolState ?? ((state) => this.setToolState(state)))(undefined)
			if (this.debugEnabled) console.warn('Failed to prepare recall context before sending user message', { error })
			return undefined
		}
	}

	#getLatestUserMessage(messages: ChatMessage[] = this.messages): UserMessage | undefined {
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			const msg = messages[i]
			if (msg?.role === 'user') return msg
		}
		return undefined
	}

	#getCurrentTurnMessages(messages: ChatMessage[] = this.messages): ChatMessage[] {
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			const msg = messages[i]
			if (msg?.role !== 'user') continue
			return messages.slice(i)
		}
		return []
	}

	#getCurrentTurnDebugMessages(): ChatMessage[] {
		const currentTurnMessages = this.llm.messages.map((message) => this.fromOpenAIMessage(message))
		if (currentTurnMessages.length > 0) return currentTurnMessages

		return this.#getCurrentTurnMessages()
	}

	#getPlanContinuationInstruction(reminderCount: number): string | undefined {
		const incomplete = getIncompletePlanState(this.state.planSteps)
		if (!incomplete) return undefined
		const currentPlan = incomplete.steps
			.map((step, index) => formatPlanReminderText(step, index))
			.join('\n')
		const nextStepDescription = String(incomplete.nextStep.description ?? '').trim()
		return [
			`Plan reminder ${reminderCount}/${MAX_CHAT_AGENT_PLAN_REMINDER_TURNS}: the current plan still has unfinished steps.`,
			'This is the same user task. Continue from the existing plan instead of stopping early.',
			'Current plan:',
			currentPlan,
			`Next unfinished step: ${incomplete.nextStepIndex + 1}. ${incomplete.nextStep.title}${nextStepDescription ? `: ${nextStepDescription}` : ''}`,
			'Execute the next unfinished step now, or update the plan if it is outdated.',
			'Do not stop with a final answer while unfinished plan steps remain.',
		].join('\n')
	}

	async #nextInternalReminderMessage(message: UserMessage) {
		const converted = this.toOpenAIMessage(message)
		if (Array.isArray(converted)) {
			throw new Error('ChatAgent internal reminders expect a single OpenAIMessage')
		}
		return await this.llm.nextMessageWithOptions(converted)
	}

	#replaceTurnMessage(turnId: string | undefined, message: UserMessage) {
		const nextMessages = [...this.messages]
		for (let index = nextMessages.length - 1; index >= 0; index -= 1) {
			const candidate = nextMessages[index]
			if (candidate?.role !== 'user') continue
			if (turnId && String(candidate.turnId ?? '').trim() !== turnId) continue
			nextMessages[index] = message
			this.setMessages(nextMessages, { syncLLM: false })
			return
		}
	}

	async #runTopLevelTurn(message: UserMessage, options?: { messageAlreadyPersisted?: boolean }) {
		this.updatePlanState(undefined, undefined)
		let reminderCount = 0
		let result = await this.nextMessage(message, {
			appendMessage: options?.messageAlreadyPersisted ? false : undefined,
			syncHistoryFromMessages: false,
		})

		while (reminderCount < MAX_CHAT_AGENT_PLAN_REMINDER_TURNS) {
			const reminderInstruction = this.#getPlanContinuationInstruction(reminderCount + 1)
			if (!reminderInstruction) return result
			reminderCount += 1
			result = await this.#nextInternalReminderMessage({
				role: 'user',
				instruction: reminderInstruction,
			})
		}

		if (getIncompletePlanState(this.state.planSteps)) {
			if (this.debugEnabled) console.warn('ChatAgent stopped with unfinished plan steps after reminder limit.', {
				reminderCount,
				planSteps: this.state.planSteps,
				currentPlanStep: this.state.currentPlanStep,
			})
		}

		return result
	}

	#cleanupVersionSnapshots(messages: ChatMessage[]) {
		if (this.#versionSnapshotsByTurnId.size === 0) return
		const retainedTurnIds = new Set<string>()
		for (const msg of messages) {
			if (msg.role !== 'user') continue
			const turnId = String(msg.turnId ?? '').trim()
			if (!turnId) continue
			retainedTurnIds.add(turnId)
		}
		for (const turnId of this.#versionSnapshotsByTurnId.keys()) {
			if (!retainedTurnIds.has(turnId)) this.#versionSnapshotsByTurnId.delete(turnId)
		}
	}

	override setMessages(next: ChatMessage[], options?: { syncLLM?: boolean; hydrating?: boolean }) {
		this.backend.saveMessages(next)
		this.#cleanupVersionSnapshots(next)
		super.setMessages(next, options)
	}

	override getDebugMessages(): ChatMessage[] {
		return this.#getCurrentTurnDebugMessages()
	}

	override fromOpenAIMessage(message: Parameters<AgentBase['fromOpenAIMessage']>[0]): ChatMessage {
		const normalized = super.fromOpenAIMessage(message)
		if (normalized.role !== 'assistant') return normalized
		return {
			...normalized,
			content: normalizeChatMarkdown(normalized.content),
		}
	}

	override toOpenAIMessage(message: ChatMessage): OpenAIMessage | OpenAIMessage[] {
		if (message.role !== 'user') return super.toOpenAIMessage(message)
		const statusContext = formatStatusForContext(message.status)
		const merged = this.formatUserInstructionMessage(message, {
			preamble: statusContext ? `Status:\n${statusContext}` : undefined,
		})

		if (message.images && message.images.length > 0) {
			const uploadableImages = message.images
				.map((sourceOrName) => {
					const source = String(sourceOrName ?? '').trim()
					if (!source) return undefined
					if (/^data:/i.test(source) || /^https?:\/\//i.test(source)) return source
					return this.backend?.resolveImageReferenceForModel(source)
				})
				.filter((url): url is string => Boolean(url))

			if (uploadableImages.length === 0) {
				return { role: 'user', content: merged }
			}

			const content: OpenAIContent = [
				{ type: 'text', text: merged },
				...uploadableImages.map((url): OpenAIContent[number] => ({
					type: 'image_url',
					image_url: { url, detail: message.imageDetail ?? 'low' },
				})),
			]
			return { role: 'user', content }
		}

		return { role: 'user', content: merged }
	}

	updatePlanState(planSteps?: PlanStep[], currentPlanStep?: number) {
		this.state.planSteps = planSteps
		this.state.currentPlanStep = currentPlanStep
	}

	getAggregatedStats(): LLMStats {
		return this.subAgents.getAggregatedStats(this.stats)
	}

	getLatestTurnStats(): LLMStats {
		if (this.#turnStatsBaseline) {
			return subtractStats(this.getAggregatedStats(), this.#turnStatsBaseline)
		}
		return subtractStats(this.#lastTurnStats)
	}

	getLatestTurnExecutionTimeMs(): number {
		if (typeof this.#turnStartedAt === 'number') {
			return Math.max(0, Date.now() - this.#turnStartedAt)
		}
		return this.#lastTurnExecutionTimeMs
	}

	getLatestTurnWrittenItemsRecursive(): ToolWrittenItem[] {
		return this.subAgents.getLatestTurnWrittenItemsRecursive(this.messages)
	}

	hasVersionControl(): boolean {
		return Boolean(this.#versionControl)
	}

	canRestoreLatestUserTurnSnapshot(): boolean {
		if (!this.#versionControl) return false
		const latestUser = this.#getLatestUserMessage()
		if (!latestUser) return false
		const turnId = String(latestUser.turnId ?? '').trim()
		if (!turnId) return false
		return this.#versionSnapshotsByTurnId.has(turnId)
	}

	async restoreLatestUserTurnSnapshot(): Promise<boolean> {
		if (!this.#versionControl) return false
		const latestUser = this.#getLatestUserMessage()
		if (!latestUser) return false
		const turnId = String(latestUser.turnId ?? '').trim()
		if (!turnId) return false
		if (!this.#versionSnapshotsByTurnId.has(turnId)) return false
		const snapshot = this.#versionSnapshotsByTurnId.get(turnId)
		await Promise.resolve(this.#versionControl.restoreSnapshot(snapshot))
		return true
	}

	async sendUserMessage(instruction: string, extra?: ChatAgentInstructionContext) {
		const turnId = this.#versionControl ? this.#makeTurnId() : undefined
		this.state.status = 'request'
		this.state.streamText = ''
		this.state.streamReasoningChars = 0
		const normalizedContext = this.normalizeInstructionContext(instruction, extra, { warnOnLargeContext: false })
		const pendingMessage: UserMessage = {
			role: 'user',
			instruction,
			turnId,
			context: normalizedContext?.context,
			status: extra?.status,
			images: normalizedContext?.images,
			imageDetail: normalizedContext?.imageDetail,
		}
		this.setMessages([...this.messages, pendingMessage], { syncLLM: false })

		if (this.#versionControl && turnId) {
			try {
				const snapshot = await Promise.resolve(this.#versionControl.getSnapshot())
				this.#versionSnapshotsByTurnId.set(turnId, snapshot)
			} catch (error) {
				if (this.debugEnabled) console.warn('Failed to capture version snapshot before user message', { error })
			}
		}

		const mergedContext = mergeCurrentTimeContext(mergeUserContextWithAttachedAssets(normalizedContext?.context, normalizedContext?.images))
		const prepared = await this.prepareInitialInstruction(instruction, {
			...normalizedContext,
			context: mergedContext,
		})
		const preparedMessage: UserMessage = {
			role: 'user',
			instruction: prepared.instruction,
			turnId,
			context: prepared.context?.context,
			status: extra?.status,
			images: prepared.context?.images,
			imageDetail: prepared.context?.imageDetail,
		}

		const preparedImages = await this.prepareImagesForModel(prepared.context?.images)
		const msg: UserMessage = preparedImages === preparedMessage.images
			? preparedMessage
			: {
				...preparedMessage,
				images: preparedImages,
			}
		this.#replaceTurnMessage(turnId, msg)
		this.#resetLLMHistoryForNextUserTurn()
		this.#beginTurnStatsTracking()
		try {
			return await this.#runTopLevelTurn(msg, { messageAlreadyPersisted: true })
		} finally {
			this.#finishTurnStatsTracking()
		}
	}

	override async sendInstruction(instruction: string, context?: AgentInstructionInput | ChatAgentInstructionContext) {
		this.#resetLLMHistoryForNextUserTurn()
		this.#beginTurnStatsTracking()
		try {
			const normalizedContext = this.normalizeInstructionContext(instruction, context)
			const status = context && typeof context === 'object' && 'status' in context
				? context.status
				: undefined
			const prepared = await this.prepareInitialInstruction(instruction, {
				...normalizedContext,
				context: mergeCurrentTimeContext(normalizedContext?.context),
			})
			const msg: UserMessage = {
				role: 'user',
				instruction: prepared.instruction,
				context: prepared.context?.context,
				status,
				images: await this.prepareImagesForModel(prepared.context?.images),
				imageDetail: prepared.context?.imageDetail,
			}
			this.state.status = 'request'
			this.state.streamText = ''
			this.state.streamReasoningChars = 0
			return await this.#runTopLevelTurn(msg)
		} finally {
			this.#finishTurnStatsTracking()
		}
	}

	async retryUserAt(userIndex: number, instructionOverride?: string, extra?: ChatAgentInstructionContext) {
		const target = this.messages[userIndex]
		if (!target || target.role !== 'user') throw new Error(`Invalid user message at index ${userIndex}`)
		this.sliceMessages(0, userIndex)
		const nextInstruction = typeof instructionOverride === 'string' ? instructionOverride : target.instruction
		return await this.sendUserMessage(nextInstruction, {
			context: extra?.context ?? target.context,
			status: extra?.status ?? target.status,
			images: extra?.images ?? target.images,
			imageDetail: extra?.imageDetail ?? target.imageDetail,
		})
	}

	override clear() {
		super.clear()
		this.#turnStatsBaseline = undefined
		this.#lastTurnStats = zeroStats()
		this.#versionSnapshotsByTurnId.clear()
		this.backend.clearMessages()
		void this.backend.clearAssets()
	}
}

