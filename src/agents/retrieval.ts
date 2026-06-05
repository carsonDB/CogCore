import { requestEmbedding, type EmbeddingInputType } from './embeddingConfig.js'
import type { CogCore } from '../setup.js'

export type EmbeddingInput =
	| { type: 'text', text: string }
	| { type: 'image_url', image_url: string }
	| { type: 'image_base64', image_base64: string }

export type RETRIEVAL_MODELS = 'voyage-multimodal-3' | 'voyage-3.5'

export class Retrieval {
	model: RETRIEVAL_MODELS
	multiModal: boolean
	cacheEmbedding: boolean
	caches: { [key: string]: number[] } = {}
	readonly cog?: CogCore

	constructor(model: RETRIEVAL_MODELS, cacheEmbedding = false, options?: { cog?: CogCore }) {
		this.model = model
		this.multiModal = model.includes('multimodal')
		this.cacheEmbedding = cacheEmbedding
		this.cog = options?.cog
	}

	async #fetchEmbedding(contents: EmbeddingInput[], inputType: EmbeddingInputType = 'query', options?: { signal?: AbortSignal }) {
		return await requestEmbedding({
			model: this.model,
			inputType,
			contents,
			multiModal: this.multiModal,
			signal: options?.signal,
		}, this.cog?.embedding)
	}

	async getEmbedding(inputs: EmbeddingInput[], inputType: EmbeddingInputType = 'query', options?: { signal?: AbortSignal }) {
		const toFetch: { input: EmbeddingInput, index: number }[] = []
		const embeddings: number[][] = new Array(inputs.length)

		inputs.forEach((input, index) => {
			const key = getCacheKey(input)
			if (this.caches[key]) {
				embeddings[index] = this.caches[key]
			} else {
				toFetch.push({ input, index })
			}
		})

		if (toFetch.length > 0) {
			const newEmbeddings = await this.#fetchEmbedding(
				toFetch.map(t => t.input),
				inputType,
				options,
			)

			newEmbeddings.forEach((embedding, i) => {
				const entry = toFetch[i]
				if (!entry) return
				embeddings[entry.index] = embedding

				if (this.cacheEmbedding) {
					this.caches[getCacheKey(entry.input)] = embedding
				}
			})
		}

		return embeddings
	}

	cosineSimilarity(a: number[], b: number[]): number {
		const dotProduct = a.reduce((sum, val, i) => sum + val * (b[i] ?? 0), 0)
		const magnitudeA = Math.sqrt(a.reduce((sum, val) => sum + val * val, 0))
		const magnitudeB = Math.sqrt(b.reduce((sum, val) => sum + val * val, 0))
		return dotProduct / (magnitudeA * magnitudeB)
	}

	async retrieve(content: string, options: EmbeddingInput[], requestOptions?: { signal?: AbortSignal }) {
		const optionEmbeddings = await this.getEmbedding(options, 'document', requestOptions)
		const [contentEmbedding] = await this.getEmbedding([{ type: 'text', text: content }], 'query', requestOptions)
		if (!contentEmbedding) return { bestIndex: -1, scores: [] }
		const scores = optionEmbeddings.map(e => this.cosineSimilarity(contentEmbedding, e))
		const bestIndex = scores.indexOf(Math.max(...scores))
		return { bestIndex, scores }
	}
}

export function getCacheKey(input: EmbeddingInput) {
	switch (input.type) {
		case 'text': return `text:${input.text}`
		case 'image_url': return `image_url:${input.image_url}`
		case 'image_base64': return `image_base64:${input.image_base64.slice(0, 100)}`
	}
}
