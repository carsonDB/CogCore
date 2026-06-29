import { LLM, type LLMTransportConfig, type MODEL_NAME } from './llm.js'
import { WorkerAgent } from './workerAgent.js'
import { formatInstructionWithContext, type AgentConfig } from './agent.js'

type ResearchAgentConfig = Pick<AgentConfig, 'cog' | 'session' | 'llm'> & {
	llm?: LLM
	systemPrompt?: string
}

const DEFAULT_RESEARCH_AGENT_SYSTEM_PROMPT = [
	'You are Research Agent, a specialist for internet research.',
	'Use the model\'s built-in online search capability when it improves accuracy or freshness.',
	'Respond with factual, concise results and avoid unsupported claims.',
].join('\n')

export const RESEARCH_AGENT_MODEL = 'openai/gpt-5.4-mini' as const


function toOnlineModel(model: MODEL_NAME = RESEARCH_AGENT_MODEL): MODEL_NAME {
	const normalized = String(model ?? '').trim()
	if (!normalized) throw new Error('ResearchAgent: model is required')
	return (normalized.endsWith(':online') ? normalized : `${normalized}:online`) as MODEL_NAME
}

function withOnlineTransport(transport: LLMTransportConfig | undefined, model: MODEL_NAME): LLMTransportConfig | undefined {
	if (!transport) return undefined
	return {
		...transport,
		llms: transport.llms?.map((llm) => ({
			...llm,
			model,
			metadata: {
				...llm.metadata,
				model,
			},
		})),
		metadata: {
			...transport.metadata,
			model,
		},
	}
}

function createResearchLLM(args: ResearchAgentConfig): LLM | undefined {
	if (args.llm) return args.llm
	if (!args.cog) return undefined
	const resolved = args.cog.resolveLLM(['research', 'worker', 'chat'])
	const model = toOnlineModel(resolved.model)
	return new LLM(model, '', {
		provider: args.cog.provider,
		transport: withOnlineTransport(resolved.transportConfig, model),
	})
}

export function buildResearchAgentInstruction(args: { instruction: string; context?: string }): string {
	const instruction = String(args.instruction ?? '').trim()
	if (!instruction) throw new Error('researchAgent: instruction is required')
	const context = String(args.context ?? '').trim()
	return formatInstructionWithContext({
		preamble: 'Complete the following research task using built-in web search when needed.',
		context,
		instruction,
	})
}

export class ResearchAgent extends WorkerAgent {
	constructor(args: ResearchAgentConfig) {
		const systemPrompt = [
			DEFAULT_RESEARCH_AGENT_SYSTEM_PROMPT,
			args.systemPrompt,
		].filter((text): text is string => typeof text === 'string' && text.trim().length > 0).join('\n\n')

		super({
			llm: createResearchLLM(args),
			cog: args.cog,
			session: args.session,
			systemPrompt,
			media: false,
		})
	}
}

