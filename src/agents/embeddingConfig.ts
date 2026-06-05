import { parseJsonWithRepair } from './jsonUtils.js'
import type { EmbeddingInput, RETRIEVAL_MODELS } from './retrieval.js'

export type EmbeddingInputType = 'document' | 'query'
export type CogCoreEmbeddingProvider = 'openrouter' | 'voyage'

export type CogCoreEmbeddingRequest = {
	model: RETRIEVAL_MODELS | string
	inputType: EmbeddingInputType
	contents: EmbeddingInput[]
	multiModal: boolean
	signal?: AbortSignal
}

export type CogCoreEmbeddingConfig = {
	embed?: (request: CogCoreEmbeddingRequest) => Promise<number[][]> | number[][]
	baseUrl?: string
	provider?: CogCoreEmbeddingProvider
	model?: RETRIEVAL_MODELS | string
	apiKey?: string
}

type AIServiceEmbeddingRequestBody = {
	service: 'embedding'
	provider: CogCoreEmbeddingProvider
	model: RETRIEVAL_MODELS | string
	input_type: EmbeddingInputType
	apiKey?: string
} & (
	{ input: string[] }
	| { inputs: Array<{ content: EmbeddingInput[] }> }
)

export function configureEmbedding(config: CogCoreEmbeddingConfig | undefined): CogCoreEmbeddingConfig | undefined {
	void config
	throw new Error('Global embedding configuration has been removed. Use createCogCore({ embedding, llm }) and pass { cog } to agents or Retrieval.')
}

export function getConfiguredEmbedding(): CogCoreEmbeddingConfig | undefined {
	return undefined
}

export function clearConfiguredEmbedding(): void {
}

export async function requestEmbedding(request: CogCoreEmbeddingRequest, config?: CogCoreEmbeddingConfig): Promise<number[][]> {
	const embedding = normalizeEmbeddingConfig(config)
	if (!embedding) {
		throw new Error('Embedding is not configured. Create a local runtime with createCogCore({ embedding, llm }) and pass it to the caller.')
	}
	if (typeof embedding.embed === 'function') {
		return await embedding.embed(request)
	}
	const baseUrl = String(embedding.baseUrl ?? '').trim()
	if (!baseUrl) {
		throw new Error('Embedding baseUrl is not configured. Provide createCogCore({ embedding: { baseUrl }, llm }) or an embedding.embed callback.')
	}
	const body = buildEmbeddingRequestBody(request, embedding)
	const response = await fetchWithRetry(baseUrl, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		signal: request.signal,
		body: JSON.stringify(body),
	})
	interface Embedding { object: string, embedding: number[], index: number }
	interface EmbeddingsResponse { object: string, data: Embedding[], model: string, usage: { total_tokens: number } }
	const { data }: EmbeddingsResponse = await parseJsonWithRepair<EmbeddingsResponse>(await response.text(), 'Embedding response')
	return data.map(d => d.embedding)
}

export function normalizeEmbeddingConfig(config: CogCoreEmbeddingConfig | undefined): CogCoreEmbeddingConfig | undefined {
	if (!config) return undefined
	const baseUrl = String(config.baseUrl ?? '').trim()
	const provider = normalizeEmbeddingProvider(config.provider)
	const model = String(config.model ?? '').trim()
	const apiKey = String(config.apiKey ?? '').trim()
	const normalized: CogCoreEmbeddingConfig = {}
	if (typeof config.embed === 'function') normalized.embed = config.embed
	if (baseUrl) normalized.baseUrl = baseUrl
	if (provider) normalized.provider = provider
	if (model) normalized.model = model
	if (apiKey) normalized.apiKey = apiKey
	return Object.keys(normalized).length > 0 ? normalized : undefined
}

function normalizeEmbeddingProvider(value: unknown): CogCoreEmbeddingProvider | undefined {
	const provider = String(value ?? '').trim()
	if (!provider) return undefined
	if (provider === 'openrouter' || provider === 'voyage') return provider
	throw new Error(`Unsupported embedding provider "${provider}".`)
}

function buildEmbeddingRequestBody(request: CogCoreEmbeddingRequest, embedding: CogCoreEmbeddingConfig): AIServiceEmbeddingRequestBody {
	if (!embedding.provider) {
		throw new Error('Embedding provider is not configured. Use provider "openrouter" or "voyage".')
	}
	const model = String(embedding.model ?? request.model ?? '').trim()
	if (!model) {
		throw new Error('Embedding model is not configured.')
	}
	if (request.multiModal) {
		return {
			service: 'embedding',
			provider: embedding.provider,
			inputs: request.contents.map(content => ({ content: [content] })),
			model,
			input_type: request.inputType,
			...(embedding.apiKey ? { apiKey: embedding.apiKey } : {}),
		}
	}
	return {
		service: 'embedding',
		provider: embedding.provider,
		input: request.contents.map(content => {
			if (content.type !== 'text') throw new Error('Non-text input for non-multimodal model')
			return content.text
		}),
		model,
		input_type: request.inputType,
		...(embedding.apiKey ? { apiKey: embedding.apiKey } : {}),
	}
}

async function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
	if (!signal) {
		await new Promise(resolve => setTimeout(resolve, ms))
		return
	}
	if (signal.aborted) throw createAbortError()
	await new Promise<void>((resolve, reject) => {
		const timeoutId = setTimeout(() => {
			signal.removeEventListener('abort', onAbort)
			resolve()
		}, ms)
		const onAbort = () => {
			clearTimeout(timeoutId)
			signal.removeEventListener('abort', onAbort)
			reject(createAbortError())
		}
		signal.addEventListener('abort', onAbort, { once: true })
	})
}

async function fetchWithRetry(url: string, options?: RequestInit, retryCount = 0): Promise<Response> {
	if (options?.signal?.aborted) throw createAbortError()
	const response = await fetch(url, options)
	if (![429, 500, 502, 503, 504].includes(response.status)) return response

	const waitTime = Math.min(1000 * Math.pow(2, retryCount), 60000)
	console.warn(`Embedding request returned ${response.status}; retrying in ${waitTime / 1000}s.`)
	await waitWithAbort(waitTime, options?.signal ?? undefined)
	return await fetchWithRetry(url, options, retryCount + 1)
}

function createAbortError() {
	if (typeof DOMException !== 'undefined') {
		return new DOMException('Aborted', 'AbortError')
	}
	const error = new Error('Aborted') as Error & { name: string }
	error.name = 'AbortError'
	return error
}
