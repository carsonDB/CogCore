import { z } from 'zod'

import { AgentBase, formatInstructionWithContext, type AgentConfig } from './agent.js'
import { WorkerAgent } from './workerAgent.js'
import type { ChatAgent } from './chatAgent.js'
import type { ChatMessage, ToolState } from './chatTypes.js'
import { countEstimatedTokens, truncateTextToTokenLimit } from './tokenUtils.js'

type RecallAgentConfig = Pick<AgentConfig, 'cog' | 'session' | 'llm'> & {
	historyMessages: ChatMessage[]
	systemPrompt?: string
}

type RecallHistoryMessage =
	| Extract<ChatMessage, { role: 'user' }>
	| Extract<ChatMessage, { role: 'assistant' }>

const MAX_RECALL_WINDOW_MESSAGES = 20
const DEFAULT_RECALL_WINDOW_MESSAGES = 8
const DEFAULT_RECALL_TEXT_TOKENS = 400

const DEFAULT_RECALL_AGENT_SYSTEM_PROMPT = [
	'You are Recall Agent, a specialist for retrieving useful facts from prior chat history.',
	'You do not have direct access to prior history unless you call recall_recent_messages.',
	'Start with the latest relevant history and move backward only as far as needed.',
	'Return concise, factual recall notes that help the main agent answer the current request.',
	'Cite message indexes when helpful, and never invent details that are not present in history.',
].join('\n')

function isRecallHistoryMessage(message: ChatMessage | null | undefined): message is RecallHistoryMessage {
	return message?.role === 'user' || message?.role === 'assistant'
}

function clipText(text: string, maxTokens = DEFAULT_RECALL_TEXT_TOKENS): string {
	const input = String(text ?? '')
	if (countEstimatedTokens(input) <= maxTokens) return input
	return truncateTextToTokenLimit(input, maxTokens)
}

function summarizeUnknown(value: unknown, maxTokens = DEFAULT_RECALL_TEXT_TOKENS): string | undefined {
	if (value == null) return undefined
	if (typeof value === 'string') {
		const text = value.trim()
		return text ? clipText(text, maxTokens) : undefined
	}
	try {
		const json = JSON.stringify(value, null, 2)
		return typeof json === 'string' && json.trim() ? clipText(json, maxTokens) : undefined
	} catch {
		const text = String(value ?? '').trim()
		return text ? clipText(text, maxTokens) : undefined
	}
}

function serializeHistoryMessage(message: RecallHistoryMessage, index: number) {
	if (message.role === 'user') {
		return {
			index,
			role: 'user' as const,
			instruction: clipText(message.instruction),
			statusForAI: summarizeUnknown(message.status?.forAI),
			statusForUser: Array.isArray(message.status?.forUser) ? message.status?.forUser : undefined,
			images: Array.isArray(message.images) ? message.images : undefined,
		}
	}

	if (message.role === 'assistant') {
		return {
			index,
			role: 'assistant' as const,
			content: clipText(message.content),
			toolCalls: Array.isArray(message.toolCalls)
				? message.toolCalls
					.map((toolCall) => String(toolCall?.function?.name ?? '').trim())
					.filter(Boolean)
				: undefined,
		}
	}
}

export function getPriorHistoryMessages(messages: ChatMessage[]): RecallHistoryMessage[] {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const message = messages[i]
		if (message?.role !== 'user') continue
		return i <= 0 ? [] : messages.slice(0, i).filter(isRecallHistoryMessage)
	}
	return messages.filter(isRecallHistoryMessage)
}

function buildRecallToolStateFromMessages(messages: ChatMessage[], setToolState: (state?: ToolState | null) => void): void {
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
}

function getIndexedHistoryWindow(
	historyMessages: RecallHistoryMessage[],
	args: { latestOffset?: number; count?: number },
) {
	const latestOffset = Math.max(0, Math.floor(Number(args.latestOffset ?? 0)))
	const count = Math.max(1, Math.min(MAX_RECALL_WINDOW_MESSAGES, Math.floor(Number(args.count ?? DEFAULT_RECALL_WINDOW_MESSAGES))))
	const indexed = historyMessages.map((message, index) => ({ index, message }))

	if (indexed.length === 0) {
		return {
			latestOffset,
			count,
			indexed,
			items: [] as typeof indexed,
			hasOlder: false,
			hasNewer: false,
		}
	}

	const endExclusive = Math.max(0, indexed.length - latestOffset)
	const start = Math.max(0, endExclusive - count)
	const items = start >= endExclusive ? [] : indexed.slice(start, endExclusive)

	return {
		latestOffset,
		count,
		indexed,
		items,
		hasOlder: start > 0,
		hasNewer: endExclusive < indexed.length,
	}
}

export function buildRecallAgentInstruction(args: { instruction: string; context?: string }): string {
	const instruction = String(args.instruction ?? '').trim()
	if (!instruction) throw new Error('recallAgent: instruction is required')
	const context = String(args.context ?? '').trim()
	return formatInstructionWithContext({
		preamble: [
			'Retrieve only the prior user and assistant details that matter for the latest user request.',
			'Use recall_recent_messages before answering unless history is empty.',
		],
		context,
		instruction,
	})
}

export class RecallAgent extends WorkerAgent {
	constructor(args: RecallAgentConfig) {
		const systemPrompt = [
			DEFAULT_RECALL_AGENT_SYSTEM_PROMPT,
			args.systemPrompt,
		].filter((text): text is string => typeof text === 'string' && text.trim().length > 0).join('\n\n')

		super({
			llm: args.llm ?? args.cog?.resolveLLM(['text', 'worker', 'chat']),
			cog: args.cog,
			session: args.session,
			systemPrompt,
			persistence: false,
			media: false,
		})

		registerRecallAgentTools(this, args.historyMessages)
	}
}

function registerRecallAgentTools(agent: AgentBase, historyMessages: ChatMessage[]): void {
	const safeHistory = historyMessages.filter(isRecallHistoryMessage)

	agent.addTool({
		name: 'recall_recent_messages',
		description: [
			'Read a window of prior user and assistant messages, starting from the latest history and moving backward.',
			'Use latest_offset to walk farther back in history when needed.',
			'This tool provides background for the latest user message and omits tool-result turns to save tokens.',
		].join('\n'),
		parameters: z.object({
			latest_offset: z.number().int().min(0).optional(),
			count: z.number().int().min(1).max(MAX_RECALL_WINDOW_MESSAGES).optional(),
		}),
		callback: ({ latest_offset, count }) => {
			const window = getIndexedHistoryWindow(safeHistory, {
				latestOffset: latest_offset,
				count,
			})
			const items = window.items.map(({ message, index }) => serializeHistoryMessage(message, index))

			if (items.length === 0) {
				return {
					forUser: 'No matching historical messages found.',
					forAI: {
						totalHistoryMessages: safeHistory.length,
						matchedHistoryMessages: window.indexed.length,
						latestOffset: window.latestOffset,
						count: window.count,
						hasOlder: false,
						hasNewer: false,
						items: [],
					},
				}
			}

			return {
				forUser: `Retrieved ${items.length} historical message${items.length === 1 ? '' : 's'} from prior chat history.`,
				forAI: {
					totalHistoryMessages: safeHistory.length,
					matchedHistoryMessages: window.indexed.length,
					latestOffset: window.latestOffset,
					count: window.count,
					hasOlder: window.hasOlder,
					hasNewer: window.hasNewer,
					items,
				},
			}
		},
	})
}

export function registerRecallTool(agent: ChatAgent): void {
	agent.addTool({
		name: 'recall_agent',
		description: [
			'Reach back into previous chat history when earlier user requirements or assistant answers matter for the latest user message.',
			'Use this because previous turns are not automatically included in the current model context.',
			'Provide a concrete recall instruction and any current-turn context so Recall Agent can fetch only relevant prior user and assistant details.',
		].join('\n'),
		parameters: z.object({
			instruction: z.string().min(1, 'instruction is required'),
			context: z.string().min(1, 'context must be non-empty').optional(),
		}),
		callback: async ({ instruction, context }, { setToolState, subAgent }) => {
			const recallInstruction = String(instruction ?? '').trim()
			const recallContext = String(context ?? '').trim() || undefined
			const priorHistory = getPriorHistoryMessages(agent.messages)

			if (priorHistory.length === 0) {
				return {
					forUser: 'No prior chat history is available to recall.',
					forAI: {
						instruction: recallInstruction,
						context: recallContext,
						reply: undefined,
						historyMessageCount: 0,
					},
				}
			}

			setToolState({ forUser: 'Reaching back into prior conversation...', path: ['recallAgent'] })

			const recallAgent = subAgent(RecallAgent, {
				historyMessages: priorHistory,
			})

			const offUpdate = recallAgent.onUpdate((messages) => {
				buildRecallToolStateFromMessages(messages, setToolState)
			})

			try {
				recallAgent.clear()
				const { resultText } = await recallAgent.sendInstruction(buildRecallAgentInstruction({
					instruction: recallInstruction,
					context: recallContext,
				}))
				const reply = String(resultText ?? '').trim()

				return {
					forUser: reply ? `Recall agent response:\n${reply}` : 'Recall agent found no relevant prior details.',
					forAI: {
						instruction: recallInstruction,
						context: recallContext,
						reply: reply || undefined,
						historyMessageCount: priorHistory.length,
					},
				}
			} finally {
				offUpdate()
			}
		},
	})
}
