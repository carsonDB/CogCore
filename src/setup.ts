import {
	buildAgentRoleTransport,
	clearConfiguredAgentRoleModels,
	clearConfiguredAgentRoleTransports,
	configureAgentRoleModels,
	configureAgentRoleTransports,
	getConfiguredAgentRoleModels,
	getConfiguredAgentRoleTransports,
	type AgentModelRole,
	type AgentRoleModelConfig,
	type AgentRoleModelConfigMap,
	type AgentRoleModelInput,
	type AgentRoleModelInputMap,
} from './agents/modelRoles'
import {
	configureDefaultProvider,
	getDefaultProvider,
	resetDefaultProvider,
	type LLMTransportConfig,
	type LLMProviderName,
	type MODEL_NAME,
	type Provider,
} from './agents/llm'
import {
	clearApiSpecLoaders,
	configureApiSpecLoaders,
	registerApiSpecLoader,
	type ApiSpecLoader,
} from './agents/apiSpecRegistry'
import {
	clearConfiguredMedia,
	configureMedia,
	getConfiguredMedia,
	type CogCoreMediaConfig,
} from './agents/mediaConfig'
import {
	clearConfiguredEmbedding,
	configureEmbedding,
	getConfiguredEmbedding,
	type CogCoreEmbeddingConfig,
} from './agents/embeddingConfig'

export type CogCoreRoleLLMInput = MODEL_NAME | (AgentRoleModelInput & {
	transport?: CogCoreLLMTransportInput
})

export type CogCoreLLMTransportInput = LLMTransportConfig & {
	apiKey?: string
}

export type CogCoreLLMConfig = {
	provider?: Provider
	transport?: CogCoreLLMTransportInput
	roles: Record<AgentModelRole, CogCoreRoleLLMInput>
	transports?: Partial<Record<AgentModelRole, CogCoreLLMTransportInput>>
}

export type CogCoreRuntimeConfig = {
	llm: CogCoreLLMConfig
	apiSpecs?: Record<string, ApiSpecLoader | undefined>
	media?: CogCoreMediaConfig
	embedding?: CogCoreEmbeddingConfig
}

export type CogCoreRuntimeSnapshot = {
	models: AgentRoleModelConfigMap
	transports: Partial<Record<AgentModelRole, LLMTransportConfig>>
	provider: Provider
	media?: CogCoreMediaConfig
	embedding?: CogCoreEmbeddingConfig
}

export class CogCoreRuntime {
	configure(config: CogCoreRuntimeConfig): CogCoreRuntimeSnapshot {
		const providerInput = config.llm.provider
		const provider = providerInput
			? configureDefaultProvider(providerInput)
			: getDefaultProvider()
		const modelsInput = resolveRoleModelInputs(config.llm, provider.id)
		const models = configureAgentRoleModels(modelsInput, { fallbackProvider: provider.id })
		const transports = resolveRoleTransports(config.llm, modelsInput, provider.id)
		if (config.apiSpecs) configureApiSpecLoaders(config.apiSpecs)
		const media = configureMedia(config.media)
		const embedding = configureEmbedding(config.embedding)

		return {
			models,
			transports,
			provider,
			media,
			embedding,
		}
	}

	reset(): void {
		clearConfiguredAgentRoleModels()
		clearConfiguredAgentRoleTransports()
		resetDefaultProvider()
		clearApiSpecLoaders()
		clearConfiguredMedia()
		clearConfiguredEmbedding()
	}

	get snapshot(): CogCoreRuntimeSnapshot {
		return {
			models: getConfiguredAgentRoleModels(),
			transports: getConfiguredAgentRoleTransports(),
			provider: getDefaultProvider(),
			media: getConfiguredMedia(),
			embedding: getConfiguredEmbedding(),
		}
	}

	get provider(): Provider {
		return getDefaultProvider()
	}

	getRole(role: AgentModelRole): AgentRoleModelConfig {
		return getConfiguredAgentRoleModels()[role]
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

function normalizeRoleModelInput(value: CogCoreRoleLLMInput, fallbackProvider: LLMProviderName): AgentRoleModelInput {
	if (typeof value === 'string') {
		return {
			provider: fallbackProvider,
			model: value,
		}
	}
	return {
		provider: value.provider ?? fallbackProvider,
		model: value.model,
	}
}

function resolveRoleModelInputs(llm: CogCoreLLMConfig, fallbackProvider: LLMProviderName): AgentRoleModelInputMap {
	return {
		chat: normalizeRoleModelInput(llm.roles.chat, fallbackProvider),
		execute: normalizeRoleModelInput(llm.roles.execute, fallbackProvider),
		text: normalizeRoleModelInput(llm.roles.text, fallbackProvider),
	}
}

function resolveRoleTransports(
	llm: CogCoreLLMConfig,
	models: AgentRoleModelInputMap,
	fallbackProvider: LLMProviderName,
): Partial<Record<AgentModelRole, LLMTransportConfig>> {
	const transports: Partial<Record<AgentModelRole, LLMTransportConfig>> = {}
	for (const role of ['chat', 'execute', 'text'] as const) {
		const roleConfig = llm.roles[role]
		const roleObject = isRoleObject(roleConfig) ? roleConfig : undefined
		const roleTransport = roleObject?.transport ?? llm.transports?.[role]
		const transport = mergeTransportInputs(llm.transport, roleTransport)
		if (!transport) {
			continue
		}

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
				fallbackProvider,
			}),
		}
	}
	return configureAgentRoleTransports(transports)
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

export const cogCore = new CogCoreRuntime()
