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

export type CogCoreRoleLLMInput = MODEL_NAME | (AgentRoleModelInput & {
	transport?: LLMTransportConfig
	baseUrl?: string
	apiKey?: string
})

export type CogCoreLLMConfig = {
	provider?: Provider
	baseUrl?: string
	apiKey?: string
	roles: Record<AgentModelRole, CogCoreRoleLLMInput>
	transports?: Partial<Record<AgentModelRole, LLMTransportConfig>>
}

export type CogCoreRuntimeConfig = {
	llm: CogCoreLLMConfig
	apiSpecs?: Record<string, ApiSpecLoader | undefined>
}

export type CogCoreRuntimeSnapshot = {
	models: AgentRoleModelConfigMap
	transports: Partial<Record<AgentModelRole, LLMTransportConfig>>
	provider: Provider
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

		return {
			models,
			transports,
			provider,
		}
	}

	reset(): void {
		clearConfiguredAgentRoleModels()
		clearConfiguredAgentRoleTransports()
		resetDefaultProvider()
		clearApiSpecLoaders()
	}

	get snapshot(): CogCoreRuntimeSnapshot {
		return {
			models: getConfiguredAgentRoleModels(),
			transports: getConfiguredAgentRoleTransports(),
			provider: getDefaultProvider(),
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
		const explicitTransport = roleObject?.transport ?? llm.transports?.[role]
		if (explicitTransport) {
			transports[role] = explicitTransport
			continue
		}

		const baseUrl = roleObject?.baseUrl ?? llm.baseUrl
		const apiKey = roleObject?.apiKey ?? llm.apiKey
		if (baseUrl && apiKey) {
			transports[role] = buildAgentRoleTransport({
				baseUrl,
				apiKey,
				role,
				modelConfigs: models,
				fallbackProvider,
			})
		}
	}
	return configureAgentRoleTransports(transports)
}

export const cogCore = new CogCoreRuntime()
