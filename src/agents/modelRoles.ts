import type { LLMProviderName, LLMTransportConfig, MODEL_NAME } from './llm'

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

let configuredAgentRoleModelConfigs: AgentRoleModelConfigMap | undefined
let configuredAgentRoleTransports: Partial<Record<AgentModelRole, LLMTransportConfig>> = {}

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

export function normalizeAgentRoleModelConfigs(configs: AgentRoleModelInputMap, options?: { fallbackProvider?: LLMProviderName }): AgentRoleModelConfigMap {
	const fallbackProvider = options?.fallbackProvider ?? 'openrouter'
	return {
		chat: {
			...AGENT_MODEL_ROLE_DEFINITIONS.chat,
			provider: configs.chat.provider ?? fallbackProvider,
			model: configs.chat.model,
		},
		execute: {
			...AGENT_MODEL_ROLE_DEFINITIONS.execute,
			provider: configs.execute.provider ?? fallbackProvider,
			model: configs.execute.model,
		},
		text: {
			...AGENT_MODEL_ROLE_DEFINITIONS.text,
			provider: configs.text.provider ?? fallbackProvider,
			model: configs.text.model,
		},
	}
}

export function configureAgentRoleModels(configs: AgentRoleModelInputMap, options?: { fallbackProvider?: LLMProviderName }): AgentRoleModelConfigMap {
	const normalized = normalizeAgentRoleModelConfigs(configs, options)
	configuredAgentRoleModelConfigs = {
		chat: { ...normalized.chat },
		execute: { ...normalized.execute },
		text: { ...normalized.text },
	}
	return getConfiguredAgentRoleModels()
}

export function clearConfiguredAgentRoleModels(): void {
	configuredAgentRoleModelConfigs = undefined
}

export function configureAgentRoleTransports(transports: Partial<Record<AgentModelRole, LLMTransportConfig>>): Partial<Record<AgentModelRole, LLMTransportConfig>> {
	configuredAgentRoleTransports = { ...transports }
	return { ...configuredAgentRoleTransports }
}

export function clearConfiguredAgentRoleTransports(): void {
	configuredAgentRoleTransports = {}
}

export function getConfiguredAgentRoleTransports(): Partial<Record<AgentModelRole, LLMTransportConfig>> {
	return { ...configuredAgentRoleTransports }
}

export function getConfiguredAgentRoleModels(): AgentRoleModelConfigMap {
	if (!configuredAgentRoleModelConfigs) {
		throw new Error('Agent role models are not configured. Configure them in the consuming app before creating agents.')
	}
	return {
		chat: { ...configuredAgentRoleModelConfigs.chat },
		execute: { ...configuredAgentRoleModelConfigs.execute },
		text: { ...configuredAgentRoleModelConfigs.text },
	}
}

export function getAgentRoleModel(role: AgentModelRole): MODEL_NAME {
	return getConfiguredAgentRoleModels()[role].model
}

export function getAgentRoleTransport(role: AgentModelRole): LLMTransportConfig | undefined {
	return configuredAgentRoleTransports[role]
}

export function isAgentModelRole(value: unknown): value is AgentModelRole {
	return typeof value === 'string' && (AGENT_MODEL_ROLE_ORDER as readonly string[]).includes(value)
}

export function buildAgentRoleTransport(args: {
	baseUrl: string
	apiKey?: string
	role: AgentModelRole
	modelConfigs?: AgentRoleModelInputMap
	fallbackProvider?: LLMProviderName
}): LLMTransportConfig {
	const config = args.modelConfigs
		? normalizeAgentRoleModelConfigs(args.modelConfigs, { fallbackProvider: args.fallbackProvider })[args.role]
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

