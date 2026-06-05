import { z } from 'zod'

import type { ChatMessage } from './chatTypes.js'
import type { AgentSkillDraft, AgentSkillEvidenceKind, AgentSkillMode } from './agentSkillStore.js'
import { countEstimatedTokens, truncateTextToTokenLimit } from './tokenUtils.js'

export type AgentSkillDistillInput = {
	agentType: string
	entryPoint?: string
	mode?: AgentSkillMode
	instruction: string
	messages: ChatMessage[]
	finalResponse?: unknown
	evidenceKind: AgentSkillEvidenceKind
}

const MAX_TRACE_ITEMS = 12
const MAX_TEXT_TOKENS = 175

export const distilledSkillSchema = z.object({
	items: z.array(z.object({
		query: z.string().trim().min(1),
		skill: z.string().trim().min(1),
	})).max(5),
})

export type DistilledSkillResponse = z.infer<typeof distilledSkillSchema>

export const DISTILL_AGENT_SYSTEM_PROMPT = [
	'You are DistillAgent, a strict extractor of reusable skills from successful agent runs.',
	'Return only compact query/skill pairs. Return zero items when there is no reusable skill.',
].join('\n')

function clipText(value: unknown, maxTokens = MAX_TEXT_TOKENS): string | undefined {
	const text = typeof value === 'string'
		? value.trim()
		: (() => {
			try {
				return JSON.stringify(value, null, 2)
			} catch {
				return String(value ?? '').trim()
			}
		})()
	if (!text) return undefined
	if (countEstimatedTokens(text) <= maxTokens) return text
	return truncateTextToTokenLimit(text, maxTokens)
}

function serializeTrace(messages: ChatMessage[]): Array<Record<string, unknown>> {
	const out: Array<Record<string, unknown>> = []
	for (const message of messages.slice(-MAX_TRACE_ITEMS)) {
		if (message.role === 'user') {
			out.push({
				role: 'user',
				instruction: clipText(message.instruction),
			})
			continue
		}
		if (message.role === 'assistant') {
			out.push({
				role: 'assistant',
				content: clipText(message.content),
				toolCalls: Array.isArray(message.toolCalls)
					? message.toolCalls.map((toolCall) => String(toolCall?.function?.name ?? '').trim()).filter(Boolean)
					: undefined,
			})
			continue
		}
		out.push({
			role: 'tool',
			forUser: clipText(message.forUser, 240),
			forAI: clipText(message.forAI),
		})
	}
	return out
}

export function buildSkillDistillPrompt(args: AgentSkillDistillInput): string {
	return [
		'Successful run. Extract reusable learned shortcuts only.',
		'Return at most 5 atomic query/skill pairs.',
		'Each query should describe the future request pattern that should retrieve the skill.',
		'Each skill should state the fastest successful future action or constraint, not a recap of the whole run.',
		'If a stable exact identifier, path, command, or argument was verified, preserve it so future runs can skip broad lookup.',
		'Keep one trigger and one behavior per item. Do not merge unrelated lessons.',
		'Only keep skills directly supported by successful tool results or the final successful path.',
		'Do not copy task-specific content, long code, failed guesses, or incidental object names.',
		`Agent type: ${args.agentType}`,
		args.entryPoint ? `Entry point: ${args.entryPoint}` : '',
		args.mode ? `Mode: ${args.mode}` : '',
		`Evidence kind: ${args.evidenceKind}`,
		`Instruction:\n${args.instruction}`,
		args.finalResponse !== undefined ? `Final response:\n${clipText(args.finalResponse, 500)}` : '',
		`Trace:\n${JSON.stringify(serializeTrace(args.messages), null, 2)}`,
	].filter(Boolean).join('\n\n')
}

export function normalizeDistilledSkillItem(
	args: Pick<AgentSkillDistillInput, 'agentType' | 'entryPoint' | 'mode'>,
	item: DistilledSkillResponse['items'][number],
): AgentSkillDraft {
	return {
		agentType: args.agentType,
		entryPoint: args.entryPoint,
		mode: args.mode,
		query: String(item.query ?? '').trim().replace(/\s+/g, ' '),
		skill: String(item.skill ?? '').trim().replace(/\s+/g, ' '),
	}
}
