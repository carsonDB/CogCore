import type { OpenAIMessage, OpenAIToolCall } from './llm.js'

export type ToolAIObject = { [key: string]: ToolAIResult | undefined }

export type ToolAINormalResult = string | number | boolean | null | ToolAIObject | ToolAIResult[]

export type ToolAIErrorResult = ToolAIObject & {
	ok?: false
	error: string
	message?: string
	stage?: string
}

export type ToolAIResult = ToolAINormalResult | ToolAIErrorResult

export function isToolAIErrorResult(value: unknown): value is ToolAIErrorResult {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false
	const error = (value as { error?: unknown }).error
	return typeof error === 'string' && error.trim().length > 0
}

export function getToolAIErrorText(value: unknown): string | null {
	if (typeof value === 'string') {
		const text = value.trim()
		return text || null
	}
	if (!isToolAIErrorResult(value)) return null
	const error = value.error.trim()
	const message = typeof value.message === 'string' ? value.message.trim() : ''
	return message ? `${error}: ${message}` : error
}

export type UserMessage = {
	role: 'user'
	instruction: string
	turnId?: string
	context?: string
	status?: ChatStatus
	images?: string[]
	imageDetail?: 'low' | 'high'
}

export type ChatStatus = {
	forAI: ToolAIResult
	forUser: string[]
}

export type AssistantMessage = {
	role: 'assistant'
	content: string
	toolCalls?: OpenAIToolCall[]
}

export type ToolMessage = {
	role: 'tool'
	toolCallId?: string
	messageId?: string
	forUser: string
	forAI: ToolAIResult
	written?: ToolWrittenItem[]
	/**
	 * Unified tool-produced asset references.
	 *
	 * - `name` is the stable identifier carried in chat history.
	 * - The real bytes/URL are stored and resolved by `ChatAgentBackend` (OPFS/memory).
	 * - If `upload=true`, the asset may be attached to the next model request for multimodal reasoning.
	 */
	assets?: Array<{ name: string; mimeType: string; upload?: boolean; kind?: 'image' | 'file'; url?: string }>
}

export type ToolWrittenOperation = 'add' | 'edit' | 'remove'

export type ToolWrittenItem = {
	operation: ToolWrittenOperation
	name: string
}

export type ToolStateTreeNode = {
	label: string
	message?: string
	status?: 'success' | 'failure' | 'running'
	messages?: string[]
	messageCount?: number
	children?: ToolStateTreeNode[]
}

export type ToolState = {
	forUser: string
	path?: string[]
	tree?: ToolStateTreeNode[]
}

export type ChatMessage = UserMessage | AssistantMessage | ToolMessage

export interface MessageCodec<TMsg> {
	toOpenAIMessage(msg: TMsg): OpenAIMessage | OpenAIMessage[]
	fromOpenAIMessage(msg: OpenAIMessage): TMsg
}

export type RunningTool = {
	callId: string
	toolName: string
}

export type PlanStep = {
	title: string
	description: string
	completed?: boolean
}

/**
 * Single, mutually-exclusive agent lifecycle status.
 *
 * This is intentionally a string union (not an enum) to keep state simple
 * and to map 1:1 with LLM lifecycle phases (request/stream/tool).
 */
export type AgentStatus =
	| 'idle'
	| 'request'
	| 'stream'
	| 'tool_calls'
	| 'tool'

export type ChatSessionState = {
	status: AgentStatus
	streamText: string
	streamReasoningChars: number
	runningTools: RunningTool[]
	toolState?: ToolState
	toolCallingApproval?: {
		currentStepLimit: number
		nextStepLimit: number
	}
	planSteps?: PlanStep[]
	currentPlanStep?: number
}


