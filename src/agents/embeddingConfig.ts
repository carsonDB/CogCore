import { parseJsonWithRepair } from './jsonUtils'
import type { EmbeddingInput, RETRIEVAL_MODELS } from './retrieval'

export type EmbeddingInputType = 'document' | 'query'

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
	apiKey?: string
}

type AIServiceEmbeddingRequestBody = {
	service: 'embedding'
	model: RETRIEVAL_MODELS | string
	input_type: EmbeddingInputType
	apiKey?: string
} & (
	{ input: string[] }
	| { inputs: Array<{ content: EmbeddingInput[] }> }
)

let configuredEmbedding: CogCoreEmbeddingConfig | undefined

export function configureEmbedding(config: CogCoreEmbeddingConfig | undefined): CogCoreEmbeddingConfig | undefined {
	configuredEmbedding = normalizeEmbeddingConfig(config)
	return configuredEmbedding
}

export function getConfiguredEmbedding(): CogCoreEmbeddingConfig | undefined {
	return configuredEmbedding
}

export function clearConfiguredEmbedding(): void {
	configuredEmbedding = undefined
}

export async function requestEmbedding(request: CogCoreEmbeddingRequest): Promise<number[][]> {
	const embedding = getConfiguredEmbedding()
	if (!embedding) {
		throw new Error('Embedding is not configured. Call cogCore.configure({ embedding }) before using Retrieval.')
	}
	if (typeof embedding.embed === 'function') {
		return await embedding.embed(request)
	}
	const baseUrl = String(embedding.baseUrl ?? '').trim()
	if (!baseUrl) {
		throw new Error('Embedding baseUrl is not configured. Provide cogCore.configure({ embedding: { baseUrl } }) or an embedding.embed callback.')
	}
	const body = buildEmbeddingRequestBody(request, embedding.apiKey)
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

function normalizeEmbeddingConfig(config: CogCoreEmbeddingConfig | undefined): CogCoreEmbeddingConfig | undefined {
	if (!config) return undefined
	const baseUrl = String(config.baseUrl ?? '').trim()
	const apiKey = String(config.apiKey ?? '').trim()
	const normalized: CogCoreEmbeddingConfig = {}
	if (typeof config.embed === 'function') normalized.embed = config.embed
	if (baseUrl) normalized.baseUrl = baseUrl
	if (apiKey) normalized.apiKey = apiKey
	return Object.keys(normalized).length > 0 ? normalized : undefined
}

function buildEmbeddingRequestBody(request: CogCoreEmbeddingRequest, apiKey?: string): AIServiceEmbeddingRequestBody {
	if (request.multiModal) {
		return {
			service: 'embedding',
			inputs: request.contents.map(content => ({ content: [content] })),
			model: request.model,
			input_type: request.inputType,
			...(apiKey ? { apiKey } : {}),
		}
	}
	return {
		service: 'embedding',
		input: request.contents.map(content => {
			if (content.type !== 'text') throw new Error('Non-text input for non-multimodal model')
			return content.text
		}),
		model: request.model,
		input_type: request.inputType,
		...(apiKey ? { apiKey } : {}),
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
