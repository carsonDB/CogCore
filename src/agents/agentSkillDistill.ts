import { z } from 'zod'

import type { ChatMessage } from './chatTypes.js'
import type { AgentSkillDraft, AgentSkillEvidenceKind, AgentSkillItem, AgentSkillMode, AgentSkillMutation } from './agentSkillStore.js'
import { countEstimatedTokens, truncateTextToTokenLimit } from './tokenUtils.js'

export type AgentSkillDistillInput = {
	agentType: string
	entryPoint?: string
	mode?: AgentSkillMode
	instruction: string
	messages: ChatMessage[]
	finalResponse?: unknown
	evidenceKind: AgentSkillEvidenceKind
	relatedSkills?: Array<Pick<AgentSkillItem, 'query' | 'skill'>>
}

const MAX_TRACE_ITEMS = 12
const MAX_TEXT_TOKENS = 175

export const distilledSkillSchema = z.object({
	items: z.array(z.object({
		action: z.enum(['upsert', 'delete']).optional(),
		query: z.string().trim().min(1),
		skill: z.string().trim().min(1).optional(),
		reason: z.string().trim().min(1).optional(),
	})).max(5),
})

export type DistilledSkillResponse = z.infer<typeof distilledSkillSchema>

export const DISTILL_AGENT_SYSTEM_PROMPT = [
	'You are SkillAgent, a strict maintainer of reusable agent skills.',
	'Return compact skill mutations. Return zero items when there is no reusable store change.',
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
		args.evidenceKind === 'failed-run'
			? 'Failed run. Extract only reusable corrections to the skill store.'
			: 'Successful run. Extract reusable learned shortcuts only.',
		'Return at most 5 atomic skill mutations.',
		'Each query should describe the future request pattern that should retrieve the skill.',
		'For upsert, each skill should state the fastest verified future action or constraint, not a recap of the whole run.',
		'For delete, identify a stored skill by its exact query when the trace proves it is wrong or harmful.',
		'When refining or correcting a related stored skill, use action "upsert" with its exact query instead of adding a differently worded duplicate.',
		'Preserve the existing query when only the skill value changes. Change the query only when the trigger itself is proven wrong.',
		'If a stable exact identifier, path, command, or argument was verified, preserve it so future runs can skip broad lookup.',
		'Keep one trigger and one behavior per item. Do not merge unrelated lessons.',
		'Only upsert skills directly supported by successful tool results or the final successful path.',
		'Do not infer reusable behavior from unsuccessful attempts or unsupported observations.',
		'Use delete only for stale or contradicted skills directly implicated by the run.',
		'Do not copy task-specific content, long code, failed guesses, or incidental object names.',
		`Agent type: ${args.agentType}`,
		args.entryPoint ? `Entry point: ${args.entryPoint}` : '',
		args.mode ? `Mode: ${args.mode}` : '',
		`Evidence kind: ${args.evidenceKind}`,
		`Instruction:\n${args.instruction}`,
		args.finalResponse !== undefined ? `Final response:\n${clipText(args.finalResponse, 500)}` : '',
		args.relatedSkills?.length
			? `Related canonical skills loaded for this run:\n${JSON.stringify(args.relatedSkills, null, 2)}`
			: '',
		`Trace:\n${JSON.stringify(serializeTrace(args.messages), null, 2)}`,
	].filter(Boolean).join('\n\n')
}

export function normalizeDistilledSkillMutation(
	args: Pick<AgentSkillDistillInput, 'agentType' | 'entryPoint' | 'mode'>,
	item: DistilledSkillResponse['items'][number],
): AgentSkillMutation | null {
	const action = item.action ?? 'upsert'
	if (action === 'delete') {
		return {
			action: 'delete',
			agentType: args.agentType,
			entryPoint: args.entryPoint,
			mode: args.mode,
			query: String(item.query ?? '').trim().replace(/\s+/g, ' '),
			reason: item.reason ? String(item.reason).trim().replace(/\s+/g, ' ') : undefined,
		}
	}
	const skill = String(item.skill ?? '').trim().replace(/\s+/g, ' ')
	if (!skill) return null
	return {
		action: 'upsert',
		item: {
			agentType: args.agentType,
			entryPoint: args.entryPoint,
			mode: args.mode,
			query: String(item.query ?? '').trim().replace(/\s+/g, ' '),
			skill,
		},
	}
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
