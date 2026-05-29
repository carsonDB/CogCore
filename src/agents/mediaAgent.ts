import { z } from 'zod'

import { editImage, type LLM } from './llm'
import { AgentBase, formatInstructionWithContext, type AgentBackend } from './agent'
import { WorkerAgent } from './workerAgent'
import type { ChatMessage, ToolMessage } from './chatTypes'
import { STOCK_IMAGE_SOURCE, searchStockMaterials, sortImageMaterials } from '../../../shared/mediaUtils'
import { removeBackground } from '../../../shared/visionUtils'
import { isDev } from '../../../shared/env-utils'

type MediaAgentConfig = {
	llm: LLM
	assetBackend: AgentBackend
	systemPrompt?: string
}

export type MediaAgentToolResult = Pick<ToolMessage, 'forUser' | 'forAI' | 'assets'>

type StoredRemoteAsset = {
	stored: Awaited<ReturnType<AgentBackend['saveAsset']>>
	sourceUrl: string
	isImage: boolean
}

const DEFAULT_MEDIA_AGENT_SYSTEM_PROMPT = [
	'You are Media Agent, a specialist for creating, editing, or retrieving assets.',
	'Do not invent URLs, asset names, sizes, or metadata.',
].join('\n')

function throwIfAborted(signal?: AbortSignal): void {
	if (!signal?.aborted) return
	const error = new Error('Aborted') as Error & { name: string }
	error.name = 'AbortError'
	throw error
}

function sanitizeAssetName(name: string | undefined): string {
	const trimmed = (name ?? '').trim()
	const safe = trimmed
		.replace(/\s+/g, '_')
		.replace(/[^a-zA-Z0-9._\-]/g, '')
		.replace(/_+/g, '_')
		.replace(/\-+/g, '-')
		.replace(/\.{2,}/g, '.')
		.slice(0, 120)
	return safe || 'asset'
}

function inferAssetNameFromUrl(url: string): string {
	const s = String(url ?? '').trim()
	if (!s) return 'asset'
	try {
		const u = new URL(s)
		const parts = u.pathname.split('/').filter(Boolean)
		const raw = parts.length > 0 ? decodeURIComponent(parts[parts.length - 1] ?? '') : ''
		return sanitizeAssetName(raw || 'asset')
	} catch {
		return 'asset'
	}
}

async function blobToDataUrl(blob: Blob): Promise<string> {
	return await new Promise((resolve, reject) => {
		const reader = new FileReader()
		reader.onerror = () => reject(new Error('Failed to read blob as data URL'))
		reader.onload = () => resolve(String(reader.result || ''))
		reader.readAsDataURL(blob)
	})
}

function formatNaturalSize(naturalSize?: { width: number; height: number }): string {
	return naturalSize ? ` (${naturalSize.width}x${naturalSize.height}px)` : ''
}

function inferEditedAssetName(name: string): string {
	const trimmed = String(name ?? '').trim() || 'image'
	const lastDot = trimmed.lastIndexOf('.')
	if (lastDot <= 0 || lastDot === trimmed.length - 1) {
		return `${trimmed}-edited`
	}
	return `${trimmed.slice(0, lastDot)}-edited${trimmed.slice(lastDot)}`
}

function createStoredAssetPayload(result: StoredRemoteAsset) {
	return {
		forAI: {
			source: result.stored.name,
			mimeType: result.stored.mimeType,
			naturalSize: result.stored.naturalSize,
			url: result.sourceUrl,
		},
		assets: [{
			name: result.stored.name,
			mimeType: result.stored.mimeType,
			upload: result.isImage,
			kind: result.isImage ? 'image' : 'file' as const,
		}],
	}
}

function summarizeFailedSources(failedSources: Array<{ source: string }>): string {
	if (failedSources.length === 0) return ''
	return ` ${failedSources.length} source${failedSources.length === 1 ? '' : 's'} unavailable.`
}

async function storeRemoteAsset(
	assetBackend: AgentBackend,
	args: { url: string; name?: string },
	options?: { signal?: AbortSignal },
): Promise<StoredRemoteAsset> {
	const sourceUrl = String(args.url ?? '').trim()
	if (!/^https?:\/\//i.test(sourceUrl)) {
		throw new Error('fetch_asset only supports http(s) URLs')
	}
	throwIfAborted(options?.signal)

	const desiredName = String(args.name ?? '').trim() || inferAssetNameFromUrl(sourceUrl)
	const stored = await assetBackend.saveAsset({
		name: desiredName,
		url: sourceUrl,
		cacheUploadUrl: true,
		signal: options?.signal,
	})
	return {
		stored,
		sourceUrl,
		isImage: stored.mimeType.startsWith('image/'),
	}
}

export function buildMediaAgentInstruction(args: { instruction: string; context?: string }): string {
	const instruction = String(args.instruction ?? '').trim()
	if (!instruction) throw new Error('mediaAgent: instruction is required')
	const context = String(args.context ?? '').trim()
	return formatInstructionWithContext({
		preamble: 'Complete the following media task using the available media tools.',
		context,
		instruction,
	})
}

export function getLatestMediaAgentToolResult(messages: ChatMessage[]): MediaAgentToolResult | undefined {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const message = messages[i]
		if (message?.role !== 'tool') continue
		const hasAssets = Array.isArray(message.assets) && message.assets.length > 0
		if (!String(message.forUser ?? '').trim() && typeof message.forAI === 'undefined' && !hasAssets) continue
		return {
			forUser: String(message.forUser ?? ''),
			forAI: message.forAI,
			assets: Array.isArray(message.assets) ? message.assets : undefined,
		}
	}
	return undefined
}

export class MediaAgent extends WorkerAgent {
	constructor(args: MediaAgentConfig) {
		const systemPrompt = [
			DEFAULT_MEDIA_AGENT_SYSTEM_PROMPT,
			args.systemPrompt,
		].filter((text): text is string => typeof text === 'string' && text.trim().length > 0).join('\n\n')

		super({
			llm: args.llm,
			systemPrompt,
			persistence: false,
			media: false,
			debug: true,
		})

		registerMediaAgentTools(this, args.assetBackend)
	}
}

function registerMediaAgentTools(agent: AgentBase, assetBackend: AgentBackend): void {
	agent.addTool({
		name: 'draw_image',
		description: 'Generate an image given a text description. Returns a generated image asset name and metadata.',
		parameters: z.object({
			name: z.string().min(1, 'name is required'),
			description: z.string().min(1, 'description is required'),
			width: z.number().int().positive(),
			height: z.number().int().positive(),
			backgroundTransparent: z.boolean().optional(),
		}),
		callback: async ({ name, description, width, height, backgroundTransparent }, { setToolState, stopSignal }) => {
			throwIfAborted(stopSignal)
			setToolState({ forUser: 'Generating image...' })
			const imageUrl = await editImage(description, {
				size: { width, height },
				forTest: isDev ? true : false,
				signal: stopSignal,
			})

			let finalImageUrl = imageUrl
			if (backgroundTransparent) {
				throwIfAborted(stopSignal)
				setToolState({ forUser: 'Removing background...' })
				const transparentBlob = await removeBackground({ url: imageUrl }, { signal: stopSignal })
				finalImageUrl = await blobToDataUrl(transparentBlob)
			}

			throwIfAborted(stopSignal)
			const stored = await assetBackend.saveAsset({ name, url: finalImageUrl, cacheUploadUrl: false, signal: stopSignal })
			const assetName = stored.name

			return {
				forUser: `Image "${assetName}" generated${backgroundTransparent ? ' with transparent background' : ''}${stored.naturalSize ? ` (${stored.naturalSize.width}脳${stored.naturalSize.height}px)` : ''}`,
				forAI: { source: assetName, naturalSize: stored.naturalSize, backgroundTransparent: Boolean(backgroundTransparent) },
				assets: [{ name: assetName, mimeType: stored.mimeType, kind: 'image' }],
			}
		},
	})

	agent.addTool({
		name: 'edit_image',
		description: 'Edit an existing saved image given its asset name. Returns the edited image asset name and metadata.',
		parameters: z.object({
			imageName: z.string().min(1, 'imageName is required'),
			name: z.string().min(1, 'name must be non-empty').optional(),
			description: z.string().min(1, 'description is required'),
			width: z.number().int().positive().optional(),
			height: z.number().int().positive().optional(),
			backgroundTransparent: z.boolean().optional(),
		}).refine(
			({ width, height }) => (typeof width === 'number') === (typeof height === 'number'),
			{ message: 'width and height must be provided together', path: ['width'] },
		),
		callback: async ({ imageName, name, description, width, height, backgroundTransparent }, { setToolState, stopSignal }) => {
			const requestedImageName = String(imageName ?? '').trim()
			const availableImageNames = assetBackend.listAssetNames({ mimePrefix: 'image/' })
			if (!availableImageNames.includes(requestedImageName)) {
				return {
					forUser: `Image "${requestedImageName}" was not found in chat storage.`,
					forAI: {
						error: 'image_not_found',
						sourceImage: requestedImageName,
						availableImages: availableImageNames,
					},
				}
			}

			throwIfAborted(stopSignal)
			setToolState({ forUser: 'Loading source image...' })
			const sourceImageUrl = await assetBackend.resolveAssetToDataUrl(requestedImageName, { signal: stopSignal })
			const size = typeof width === 'number' && typeof height === 'number'
				? { width, height }
				: undefined

			throwIfAborted(stopSignal)
			setToolState({ forUser: 'Editing image...' })
			let finalImageUrl = await editImage(description, {
				imageUrl: sourceImageUrl,
				size,
				signal: stopSignal,
			})

			if (backgroundTransparent) {
				throwIfAborted(stopSignal)
				setToolState({ forUser: 'Removing background...' })
				const transparentBlob = await removeBackground({ url: finalImageUrl }, { signal: stopSignal })
				finalImageUrl = await blobToDataUrl(transparentBlob)
			}

			throwIfAborted(stopSignal)
			const stored = await assetBackend.saveAsset({
				name: String(name ?? '').trim() || inferEditedAssetName(requestedImageName),
				url: finalImageUrl,
				cacheUploadUrl: false,
				signal: stopSignal,
			})

			return {
				forUser: `Image "${stored.name}" created by editing "${requestedImageName}"${backgroundTransparent ? ' with transparent background' : ''}${stored.naturalSize ? ` (${stored.naturalSize.width}脳${stored.naturalSize.height}px)` : ''}`,
				forAI: {
					source: stored.name,
					sourceImage: requestedImageName,
					description,
					naturalSize: stored.naturalSize,
					backgroundTransparent: Boolean(backgroundTransparent),
				},
				assets: [{ name: stored.name, mimeType: stored.mimeType, upload: true, kind: 'image' }],
			}
		},
	})

	agent.addTool({
		name: 'search_stock_images',
		description: 'Search configured stock-image sources, rank the matches against the description, and save the best image to ChatBackend storage.',
		parameters: z.object({
			description: z.string().min(1, 'description is required'),
			source: z.enum(STOCK_IMAGE_SOURCE).optional().default('pixabay'),
			name: z.string().min(1, 'name must be non-empty').optional(),
		}),
		callback: async ({ description, source, name }, { setToolState, stopSignal }) => {
			const requestedDescription = String(description ?? '').trim()
			throwIfAborted(stopSignal)
			setToolState({ forUser: 'Searching stock images...' })
			const { materials, requestedSources, failedSources } = await searchStockMaterials({
				description: requestedDescription,
				source,
				signal: stopSignal,
			})

			if (materials.length === 0) {
				return {
					forUser: `No stock images found for "${requestedDescription}".${summarizeFailedSources(failedSources)}`,
					forAI: {
						description: requestedDescription,
						requestedSources,
						failedSources,
						bestMatch: undefined,
						candidates: [],
					},
				}
			}

			throwIfAborted(stopSignal)
			setToolState({ forUser: 'Ranking stock images...' })
			const { rankedMaterials } = await sortImageMaterials(requestedDescription, materials, { signal: stopSignal })
			const candidates = rankedMaterials.slice(0, 20)
			const bestMatch = candidates[0]

			if (!bestMatch) {
				return {
					forUser: `No stock images found for "${requestedDescription}" after ranking.${summarizeFailedSources(failedSources)}`,
					forAI: {
						description: requestedDescription,
						requestedSources,
						failedSources,
						bestMatch: undefined,
						candidates: [],
					},
				}
			}

			throwIfAborted(stopSignal)
			setToolState({ forUser: 'Importing best stock image...' })
			const storedAsset = await storeRemoteAsset(assetBackend, { url: bestMatch.material.url, name }, { signal: stopSignal })
			const storedPayload = createStoredAssetPayload(storedAsset)

			return {
				forUser: `Best stock image "${storedAsset.stored.name}" saved from ${bestMatch.material.source}${formatNaturalSize(storedAsset.stored.naturalSize)}. Ranked ${candidates.length} candidate${candidates.length === 1 ? '' : 's'} across ${requestedSources.length} source${requestedSources.length === 1 ? '' : 's'}.${summarizeFailedSources(failedSources)}`,
				forAI: {
					...storedPayload.forAI,
					description: requestedDescription,
					requestedSources,
					failedSources,
					bestMatch: {
						provider: bestMatch.material.source,
						url: bestMatch.material.url,
						previewURL: bestMatch.material.previewURL,
						description: bestMatch.material.description,
						score: bestMatch.score,
					},
					candidates: candidates.map(({ material, score }) => ({
						provider: material.source,
						url: material.url,
						previewURL: material.previewURL,
						description: material.description,
						score,
					})),
				},
				assets: storedPayload.assets,
			}
		},
	})

	agent.addTool({
		name: 'fetch_asset',
		description: 'Download an asset from a URL and save it to ChatBackend storage. Returns the saved asset name and metadata.',
		parameters: z.object({
			url: z.string().url('url must be a valid URL'),
			name: z.string().min(1, 'name must be non-empty').optional(),
		}),
		callback: async ({ url, name }, { setToolState, stopSignal }) => {
			throwIfAborted(stopSignal)
			setToolState({ forUser: 'Fetching asset...' })
			const storedAsset = await storeRemoteAsset(assetBackend, { url, name }, { signal: stopSignal })
			const storedPayload = createStoredAssetPayload(storedAsset)

			return {
				forUser: `Asset "${storedAsset.stored.name}" saved${formatNaturalSize(storedAsset.stored.naturalSize)}`,
				forAI: storedPayload.forAI,
				assets: storedPayload.assets,
			}
		},
	})
}


