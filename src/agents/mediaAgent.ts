import { z } from 'zod'

import type { LLM } from './llm.js'
import { AgentBase, formatInstructionWithContext, type AgentBackend, type AgentConfig } from './agent.js'
import { WorkerAgent } from './workerAgent.js'
import type { ChatMessage, ToolMessage } from './chatTypes.js'
import type { CogCoreMediaConfig, MediaImageResult } from './mediaConfig.js'

type MediaAgentConfig = Pick<AgentConfig, 'cog' | 'session' | 'llm'> & {
	llm?: LLM
	assetBackend: AgentBackend
	media: CogCoreMediaConfig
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

type AvailableMediaTool = 'draw_image' | 'edit_image' | 'search_stock_images' | 'fetch_asset'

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
			llm: args.llm ?? args.cog?.resolveLLM(['media', 'worker', 'chat']),
			cog: args.cog,
			session: args.session,
			systemPrompt,
			persistence: false,
			media: false,
			debug: false,
		})

		registerMediaAgentTools(this, args.assetBackend, args.media)
	}
}

function getAvailableMediaTools(media: CogCoreMediaConfig): AvailableMediaTool[] {
	const tools: AvailableMediaTool[] = ['fetch_asset']
	if (media.generateImage) tools.push('draw_image')
	if (media.editImage || media.removeBackground) tools.push('edit_image')
	if (media.searchImages) tools.push('search_stock_images')
	return tools
}

async function normalizeMediaUrl(value: string | Blob): Promise<string> {
	if (typeof value === 'string') return value
	return await blobToDataUrl(value)
}

function normalizeSearchResults(results: MediaImageResult[]): MediaImageResult[] {
	return [...results]
		.filter((result) => typeof result?.url === 'string' && result.url.trim().length > 0)
		.toSorted((a, b) => (b.score ?? Number.NEGATIVE_INFINITY) - (a.score ?? Number.NEGATIVE_INFINITY))
}

function registerMediaAgentTools(agent: AgentBase, assetBackend: AgentBackend, media: CogCoreMediaConfig): void {
	const availableTools = getAvailableMediaTools(media)

	if (media.generateImage) agent.addTool({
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
			const imageUrl = await Promise.resolve(media.generateImage!({
				prompt: description,
				width,
				height,
				signal: stopSignal,
			}))

			let finalImageUrl = imageUrl
			if (backgroundTransparent) {
				if (!media.removeBackground) throw new Error('backgroundTransparent requires configured media.removeBackground')
				throwIfAborted(stopSignal)
				setToolState({ forUser: 'Removing background...' })
				finalImageUrl = await normalizeMediaUrl(await Promise.resolve(media.removeBackground({ imageUrl, signal: stopSignal })))
			}

			throwIfAborted(stopSignal)
			const stored = await assetBackend.saveAsset({ name, url: finalImageUrl, cacheUploadUrl: false, signal: stopSignal })
			const assetName = stored.name

			return {
				forUser: `Image "${assetName}" generated${backgroundTransparent ? ' with transparent background' : ''}${formatNaturalSize(stored.naturalSize)}`,
				forAI: { source: assetName, naturalSize: stored.naturalSize, backgroundTransparent: Boolean(backgroundTransparent) },
				assets: [{ name: assetName, mimeType: stored.mimeType, kind: 'image' }],
			}
		},
	})

	if (media.editImage || media.removeBackground) agent.addTool({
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
			let finalImageUrl = media.editImage
				? await Promise.resolve(media.editImage({
					prompt: description,
					imageUrl: sourceImageUrl,
					width: size?.width,
					height: size?.height,
					signal: stopSignal,
				}))
				: sourceImageUrl

			if (backgroundTransparent) {
				if (!media.removeBackground) throw new Error('backgroundTransparent requires configured media.removeBackground')
				throwIfAborted(stopSignal)
				setToolState({ forUser: 'Removing background...' })
				finalImageUrl = await normalizeMediaUrl(await Promise.resolve(media.removeBackground({ imageUrl: finalImageUrl, signal: stopSignal })))
			}

			throwIfAborted(stopSignal)
			const stored = await assetBackend.saveAsset({
				name: String(name ?? '').trim() || inferEditedAssetName(requestedImageName),
				url: finalImageUrl,
				cacheUploadUrl: false,
				signal: stopSignal,
			})

			return {
				forUser: `Image "${stored.name}" created by editing "${requestedImageName}"${backgroundTransparent ? ' with transparent background' : ''}${formatNaturalSize(stored.naturalSize)}`,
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

	if (media.searchImages) agent.addTool({
		name: 'search_stock_images',
		description: 'Search configured stock-image sources, rank the matches against the description, and save the best image to ChatBackend storage.',
		parameters: z.object({
			description: z.string().min(1, 'description is required'),
			source: z.string().min(1, 'source must be non-empty').optional(),
			name: z.string().min(1, 'name must be non-empty').optional(),
		}),
		callback: async ({ description, source, name }, { setToolState, stopSignal }) => {
			const requestedDescription = String(description ?? '').trim()
			throwIfAborted(stopSignal)
			setToolState({ forUser: 'Searching stock images...' })
			const results = normalizeSearchResults(await Promise.resolve(media.searchImages!({
				query: requestedDescription,
				source,
				signal: stopSignal,
			})))

			if (results.length === 0) {
				return {
					forUser: `No stock images found for "${requestedDescription}".`,
					forAI: {
						description: requestedDescription,
						bestMatch: undefined,
						candidates: [],
					},
				}
			}

			throwIfAborted(stopSignal)
			const candidates = results.slice(0, 20)
			const bestMatch = candidates[0]

			if (!bestMatch) {
				return {
					forUser: `No stock images found for "${requestedDescription}" after filtering configured search results.`,
					forAI: {
						description: requestedDescription,
						bestMatch: undefined,
						candidates: [],
					},
				}
			}

			throwIfAborted(stopSignal)
			setToolState({ forUser: 'Importing best stock image...' })
			const storedAsset = await storeRemoteAsset(assetBackend, { url: bestMatch.url, name }, { signal: stopSignal })
			const storedPayload = createStoredAssetPayload(storedAsset)

			return {
				forUser: `Best stock image "${storedAsset.stored.name}" saved from ${bestMatch.source ?? 'configured media search'}${formatNaturalSize(storedAsset.stored.naturalSize)}. Ranked ${candidates.length} candidate${candidates.length === 1 ? '' : 's'}.`,
				forAI: {
					...storedPayload.forAI,
					description: requestedDescription,
					bestMatch: {
						provider: bestMatch.source,
						url: bestMatch.url,
						previewURL: bestMatch.previewUrl,
						description: bestMatch.description,
						score: bestMatch.score,
					},
					candidates: candidates.map((candidate) => ({
						provider: candidate.source,
						url: candidate.url,
						previewURL: candidate.previewUrl,
						description: candidate.description,
						score: candidate.score,
					})),
				},
				assets: storedPayload.assets,
			}
		},
	})

	agent.addTool({
		name: 'fetch_asset',
		description: `Download an asset from a URL and save it to ChatBackend storage. Available media tools: ${availableTools.join(', ')}.`,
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
