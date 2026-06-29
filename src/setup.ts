import {
	buildAgentRoleTransport,
	normalizeAgentModelRoleFallbacks,
	type AgentModelRole,
	type AgentModelRoleFallback,
	type AgentRoleModelConfig,
	type AgentRoleModelConfigMap,
	type AgentRoleModelInput,
	type AgentRoleModelInputMap,
	normalizeAgentRoleModelConfigs,
} from './agents/modelRoles.js'
import {
	LLM,
	OpenRouterProvider,
	type LLMTransportConfig,
	type MODEL_NAME,
	type Provider,
} from './agents/llm.js'
import {
	clearApiSpecLoaders,
	configureApiSpecLoaders,
	registerApiSpecLoader,
	type ApiSpecLoader,
} from './agents/apiSpecRegistry.js'
import type { CogCoreMediaConfig } from './agents/mediaConfig.js'
import {
	normalizeEmbeddingConfig,
	type CogCoreEmbeddingConfig,
} from './agents/embeddingConfig.js'
import type { CogCoreSkillConfig } from './agents/agentSkillStore.js'

export type CogCoreRoleLLMInput = MODEL_NAME | (AgentRoleModelInput & {
	transport?: CogCoreLLMTransportInput
})

export type CogCoreRoleLLMMap = {
	chat: CogCoreRoleLLMInput
} & Partial<Record<AgentModelRole, CogCoreRoleLLMInput>>

export type CogCoreLLMTransportInput = LLMTransportConfig & {
	apiKey?: string
}

export type CogCoreLLMConfig = {
	provider?: Provider
	transport?: CogCoreLLMTransportInput
	roles: CogCoreRoleLLMMap
	transports?: Partial<Record<AgentModelRole, CogCoreLLMTransportInput>>
}

export type CogCoreConfig = {
	llm: CogCoreLLMConfig
	apiSpecs?: Record<string, ApiSpecLoader | undefined>
	media?: CogCoreMediaConfig
	embedding?: CogCoreEmbeddingConfig
	skills?: CogCoreSkillConfig
}

export type CogCoreSnapshot = {
	models: AgentRoleModelConfigMap
	transports: Partial<Record<AgentModelRole, LLMTransportConfig>>
	provider: Provider
	media?: CogCoreMediaConfig
	embedding?: CogCoreEmbeddingConfig
	skills?: CogCoreSkillConfig
}

export type CogCore = {
	readonly snapshot: CogCoreSnapshot
	readonly provider: Provider
	readonly media?: CogCoreMediaConfig
	readonly embedding?: CogCoreEmbeddingConfig
	readonly skills?: CogCoreSkillConfig
	hasRole(role: AgentModelRole): boolean
	resolveLLM(fallbacks: AgentModelRoleFallback, options?: { systemPrompt?: string }): LLM
	getRole(role: AgentModelRole): AgentRoleModelConfig
	getRoleTransport(role: AgentModelRole): LLMTransportConfig | undefined
	registerApiSpec(entryPoint: string, loader: ApiSpecLoader): void
	setApiSpecs(loaders: Record<string, ApiSpecLoader | undefined>): void
}

export type CogCoreRuntimeConfig = CogCoreConfig
export type CogCoreRuntimeSnapshot = CogCoreSnapshot

export function createCogCore(config: CogCoreConfig): CogCore {
	return new LocalCogCore(config)
}

class LocalCogCore implements CogCore {
	readonly #models: AgentRoleModelConfigMap
	readonly #transports: Partial<Record<AgentModelRole, LLMTransportConfig>>
	readonly #provider: Provider
	readonly #media?: CogCoreMediaConfig
	readonly #embedding?: CogCoreEmbeddingConfig
	readonly #skills?: CogCoreSkillConfig

	constructor(config: CogCoreConfig) {
		this.#provider = config.llm.provider ?? new OpenRouterProvider()
		const modelsInput = resolveRoleModelInputs(config.llm)
		this.#models = normalizeAgentRoleModelConfigs(modelsInput)
		this.#transports = resolveRoleTransports(config.llm, modelsInput)
		if (config.apiSpecs) configureApiSpecLoaders(config.apiSpecs)
		this.#media = config.media
		this.#embedding = normalizeEmbeddingConfig(config.embedding)
		this.#skills = config.skills
	}

	get snapshot(): CogCoreSnapshot {
		return {
			models: Object.fromEntries(
				Object.entries(this.#models).map(([role, config]) => [role, { ...config }]),
			) as AgentRoleModelConfigMap,
			transports: Object.fromEntries(
				Object.entries(this.#transports).map(([role, transport]) => [role, { ...transport }]),
			),
			provider: this.#provider,
			media: this.#media,
			embedding: this.#embedding,
			skills: this.#skills,
		}
	}

	get provider(): Provider {
		return this.#provider
	}

	get media(): CogCoreMediaConfig | undefined {
		return this.#media
	}

	get embedding(): CogCoreEmbeddingConfig | undefined {
		return this.#embedding
	}

	get skills(): CogCoreSkillConfig | undefined {
		return this.#skills
	}

	hasRole(role: AgentModelRole): boolean {
		return Boolean(this.#models[String(role ?? '').trim()])
	}

	private resolveRole(fallbacks: AgentModelRoleFallback): AgentRoleModelConfig {
		const roles = normalizeAgentModelRoleFallbacks(fallbacks)
		for (const role of roles) {
			const config = this.#models[role]
			if (config) return { ...config }
		}
		throw new Error(`None of the requested LLM roles are configured: ${roles.map((role) => `"${role}"`).join(', ')}.`)
	}

	getRole(role: AgentModelRole): AgentRoleModelConfig {
		const config = this.#models[role]
		if (!config) throw new Error(`LLM role "${role}" is not configured.`)
		return { ...config }
	}

	getRoleTransport(role: AgentModelRole): LLMTransportConfig | undefined {
		const transport = this.#transports[role]
		return transport ? { ...transport, provider: transport.provider ?? this.#provider } : undefined
	}

	resolveLLM(fallbacks: AgentModelRoleFallback, options: { systemPrompt?: string } = {}): LLM {
		const requestedRoles = normalizeAgentModelRoleFallbacks(fallbacks)
		const config = this.resolveRole(requestedRoles)
		return new LLM(config.model, options.systemPrompt ?? '', {
			streamResponse: requestedRoles[0] === 'chat',
			provider: this.#provider,
			transport: this.getRoleTransport(config.role),
		})
	}

	registerApiSpec(entryPoint: string, loader: ApiSpecLoader): void {
		registerApiSpecLoader(entryPoint, loader)
	}

	setApiSpecs(loaders: Record<string, ApiSpecLoader | undefined>): void {
		clearApiSpecLoaders()
		configureApiSpecLoaders(loaders)
	}
}

class LegacyCogCoreRuntime {
	configure(): never {
		throw new Error('cogCore.configure(...) has been removed. Create a local runtime with createCogCore(config) and pass it to root agents as { cog }.')
	}

	reset(): void {
		clearApiSpecLoaders()
	}

	registerApiSpec(entryPoint: string, loader: ApiSpecLoader): void {
		registerApiSpecLoader(entryPoint, loader)
	}

	setApiSpecs(loaders: Record<string, ApiSpecLoader | undefined>): void {
		clearApiSpecLoaders()
		configureApiSpecLoaders(loaders)
	}
}

function isRoleObject(value: CogCoreRoleLLMInput | undefined): value is Exclude<CogCoreRoleLLMInput, MODEL_NAME> {
	return Boolean(value && typeof value === 'object')
}

function normalizeRoleModelInput(role: AgentModelRole, value: CogCoreRoleLLMInput): AgentRoleModelInput {
	if (typeof value === 'string') {
		throw new Error(`LLM role "${role}" requires an explicit provider and model object.`)
	}
	return {
		provider: value.provider,
		model: value.model,
		label: value.label,
		description: value.description,
	}
}

function resolveRoleModelInputs(llm: CogCoreLLMConfig): AgentRoleModelInputMap {
	if (!llm.roles?.chat) throw new Error('CogCore requires the "chat" LLM role.')
	const models: Partial<Record<AgentModelRole, AgentRoleModelInput>> = {}
	for (const [rawRole, value] of Object.entries(llm.roles)) {
		const role = String(rawRole ?? '').trim()
		if (!role || value === undefined) continue
		models[role] = normalizeRoleModelInput(role, value)
	}
	return models as AgentRoleModelInputMap
}

function resolveRoleTransports(
	llm: CogCoreLLMConfig,
	models: AgentRoleModelInputMap,
): Partial<Record<AgentModelRole, LLMTransportConfig>> {
	const transports: Partial<Record<AgentModelRole, LLMTransportConfig>> = {}
	for (const role of Object.keys(models)) {
		const roleConfig = llm.roles[role]
		const roleObject = isRoleObject(roleConfig) ? roleConfig : undefined
		const roleTransport = roleObject?.transport ?? llm.transports?.[role]
		const transport = mergeTransportInputs(llm.transport, roleTransport)
		if (!transport) continue

		if (isCompleteTransport(transport)) {
			const { apiKey: _apiKey, ...completeTransport } = transport
			transports[role] = completeTransport
			continue
		}

		const { apiKey: transportApiKey, ...transportConfig } = transport
		const baseUrl = String(transportConfig.baseUrl ?? '').trim()
		if (!baseUrl) continue
		const apiKey = String(transportApiKey ?? '').trim()
		transports[role] = {
			...transportConfig,
			...buildAgentRoleTransport({
				baseUrl,
				apiKey: apiKey || undefined,
				role,
				modelConfigs: models,
			}),
		}
	}
	return transports
}

function mergeTransportInputs(
	base: CogCoreLLMTransportInput | undefined,
	override: CogCoreLLMTransportInput | undefined,
): CogCoreLLMTransportInput | undefined {
	if (!base) return override
	if (!override) return base
	return {
		...base,
		...override,
		metadata: {
			...base.metadata,
			...override.metadata,
		},
	}
}

function isCompleteTransport(transport: CogCoreLLMTransportInput): boolean {
	return Boolean(transport.llms?.length)
}

export const cogCore = new LegacyCogCoreRuntime()
