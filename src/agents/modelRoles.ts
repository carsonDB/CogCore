import type { LLMProviderName, LLMTransportConfig, MODEL_NAME } from './llm.js'

export const AGENT_MODEL_ROLE_ORDER = ['chat', 'execute', 'text'] as const

export type AgentModelRole = typeof AGENT_MODEL_ROLE_ORDER[number]

export type AgentModelRoleDefinition = {
	role: AgentModelRole
	label: string
	description: string
}

export type AgentRoleModelConfig = AgentModelRoleDefinition & {
	provider: LLMProviderName
	model: MODEL_NAME
}

export type AgentRoleModelInput = {
	provider?: LLMProviderName
	model: MODEL_NAME
}

export type AgentRoleModelConfigMap = Record<AgentModelRole, AgentRoleModelConfig>
export type AgentRoleModelInputMap = Record<AgentModelRole, AgentRoleModelInput>

export const AGENT_MODEL_ROLE_DEFINITIONS: Record<AgentModelRole, AgentModelRoleDefinition> = {
	chat: {
		role: 'chat',
		label: 'Chat',
		description: 'Smart premium model for user chat, intent understanding, planning, and top-level coordination.',
	},
	execute: {
		role: 'execute',
		label: 'Executor',
		description: 'Balanced model for accurate and efficient execution. Must support multimodal inputs for image-aware agent work.',
	},
	text: {
		role: 'text',
		label: 'Text',
		description: 'Fast low-cost model for text processing such as retrieval, summarization, and distillation.',
	},
}

function requireRoleProvider(role: AgentModelRole, provider: LLMProviderName | undefined): LLMProviderName {
	const normalized = typeof provider === 'string' ? provider.trim() : ''
	if (!normalized) {
		throw new Error(`Agent role "${role}" requires an explicit provider.`)
	}
	return normalized
}

export function normalizeAgentRoleModelConfigs(configs: AgentRoleModelInputMap): AgentRoleModelConfigMap {
	return {
		chat: {
			...AGENT_MODEL_ROLE_DEFINITIONS.chat,
			provider: requireRoleProvider('chat', configs.chat.provider),
			model: configs.chat.model,
		},
		execute: {
			...AGENT_MODEL_ROLE_DEFINITIONS.execute,
			provider: requireRoleProvider('execute', configs.execute.provider),
			model: configs.execute.model,
		},
		text: {
			...AGENT_MODEL_ROLE_DEFINITIONS.text,
			provider: requireRoleProvider('text', configs.text.provider),
			model: configs.text.model,
		},
	}
}

export function configureAgentRoleModels(configs: AgentRoleModelInputMap): AgentRoleModelConfigMap {
	void configs
	throw new Error('Global agent role configuration has been removed. Use createCogCore({ llm }) and pass { cog } to agents.')
}

export function clearConfiguredAgentRoleModels(): void {
}

export function configureAgentRoleTransports(transports: Partial<Record<AgentModelRole, LLMTransportConfig>>): Partial<Record<AgentModelRole, LLMTransportConfig>> {
	void transports
	throw new Error('Global agent role transports have been removed. Use createCogCore({ llm }) and pass { cog } to agents.')
}

export function clearConfiguredAgentRoleTransports(): void {
}

export function getConfiguredAgentRoleTransports(): Partial<Record<AgentModelRole, LLMTransportConfig>> {
	return {}
}

export function getConfiguredAgentRoleModels(): AgentRoleModelConfigMap {
	throw new Error('Agent role models are not globally configured. Use createCogCore({ llm }) and pass { cog } to agents.')
}

export function getAgentRoleModel(role: AgentModelRole): MODEL_NAME {
	return getConfiguredAgentRoleModels()[role].model
}

export function getAgentRoleTransport(role: AgentModelRole): LLMTransportConfig | undefined {
	void role
	return undefined
}

export function isAgentModelRole(value: unknown): value is AgentModelRole {
	return typeof value === 'string' && (AGENT_MODEL_ROLE_ORDER as readonly string[]).includes(value)
}

export function buildAgentRoleTransport(args: {
	baseUrl: string
	apiKey?: string
	role: AgentModelRole
	modelConfigs?: AgentRoleModelInputMap
}): LLMTransportConfig {
	const config = args.modelConfigs
		? normalizeAgentRoleModelConfigs(args.modelConfigs)[args.role]
		: getConfiguredAgentRoleModels()[args.role]
	const metadata = {
		provider: config.provider,
		model: config.model,
		requestType: args.role,
	}
	return {
		baseUrl: args.baseUrl,
		active: args.role,
		llms: [{
			id: args.role,
			provider: config.provider,
			model: config.model,
			...(args.apiKey ? { apiKey: args.apiKey } : {}),
			metadata,
		}],
		metadata,
	}
}

