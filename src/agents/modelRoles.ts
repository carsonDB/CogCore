import type { LLMProviderName, LLMTransportConfig, MODEL_NAME } from './llm.js'

export const AGENT_MODEL_ROLE_ORDER = ['chat', 'worker', 'code', 'text'] as const

export type BuiltInAgentModelRole = typeof AGENT_MODEL_ROLE_ORDER[number]
export type AgentModelRole = BuiltInAgentModelRole | (string & {})
export type AgentModelRoleFallback = AgentModelRole | readonly AgentModelRole[]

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
	label?: string
	description?: string
}

export type AgentRoleModelConfigMap = {
	chat: AgentRoleModelConfig
} & Partial<Record<AgentModelRole, AgentRoleModelConfig>>

export type AgentRoleModelInputMap = {
	chat: AgentRoleModelInput
} & Partial<Record<AgentModelRole, AgentRoleModelInput>>

export const AGENT_MODEL_ROLE_DEFINITIONS: Record<BuiltInAgentModelRole, AgentModelRoleDefinition> = {
	chat: {
		role: 'chat',
		label: 'Chat',
		description: 'User-facing conversation, intent understanding, planning, and top-level coordination.',
	},
	worker: {
		role: 'worker',
		label: 'Worker',
		description: 'General delegated agent work when no more specialized model role is configured.',
	},
	code: {
		role: 'code',
		label: 'Code',
		description: 'Code generation, API-aware automation, and other implementation-heavy agent work.',
	},
	text: {
		role: 'text',
		label: 'Text',
		description: 'Fast text processing such as retrieval, summarization, recall, and distillation.',
	},
}

function requireRoleProvider(role: AgentModelRole, provider: LLMProviderName | undefined): LLMProviderName {
	const normalized = typeof provider === 'string' ? provider.trim() : ''
	if (!normalized) {
		throw new Error(`Agent role "${role}" requires an explicit provider.`)
	}
	return normalized
}

function normalizeRoleDefinition(role: AgentModelRole, input: AgentRoleModelInput): AgentModelRoleDefinition {
	const builtIn = AGENT_MODEL_ROLE_DEFINITIONS[role as BuiltInAgentModelRole]
	return {
		role,
		label: String(input.label ?? builtIn?.label ?? role).trim() || role,
		description: String(input.description ?? builtIn?.description ?? `Application-defined model role "${role}".`).trim(),
	}
}

export function normalizeAgentRoleModelConfigs(configs: AgentRoleModelInputMap): AgentRoleModelConfigMap {
	if (!configs?.chat) {
		throw new Error('CogCore requires the "chat" LLM role.')
	}
	const normalized: Partial<Record<AgentModelRole, AgentRoleModelConfig>> = {}
	for (const [rawRole, input] of Object.entries(configs)) {
		const role = String(rawRole ?? '').trim()
		if (!role || !input) continue
		normalized[role] = {
			...normalizeRoleDefinition(role, input),
			provider: requireRoleProvider(role, input.provider),
			model: input.model,
		}
	}
	return normalized as AgentRoleModelConfigMap
}

export function normalizeAgentModelRoleFallbacks(fallbacks: AgentModelRoleFallback): AgentModelRole[] {
	const values = Array.isArray(fallbacks) ? fallbacks : [fallbacks]
	const seen = new Set<string>()
	const normalized: AgentModelRole[] = []
	for (const value of values) {
		const role = String(value ?? '').trim()
		if (!role || seen.has(role)) continue
		seen.add(role)
		normalized.push(role)
	}
	if (normalized.length === 0) {
		throw new Error('At least one model role is required.')
	}
	return normalized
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
	const config = getConfiguredAgentRoleModels()[role]
	if (!config) throw new Error(`Agent role "${role}" is not configured.`)
	return config.model
}

export function getAgentRoleTransport(role: AgentModelRole): LLMTransportConfig | undefined {
	void role
	return undefined
}

export function isAgentModelRole(value: unknown): value is BuiltInAgentModelRole {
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
	if (!config) throw new Error(`Agent role "${args.role}" is not configured.`)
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
