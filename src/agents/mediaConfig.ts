export type MediaImageResult = {
	url: string
	previewUrl?: string
	description?: string
	source?: string
	score?: number
}

export type CogCoreMediaConfig = {
	generateImage?: (args: {
		prompt: string
		width: number
		height: number
		signal?: AbortSignal
	}) => Promise<string> | string
	editImage?: (args: {
		prompt: string
		imageUrl: string
		width?: number
		height?: number
		signal?: AbortSignal
	}) => Promise<string> | string
	removeBackground?: (args: {
		imageUrl: string
		signal?: AbortSignal
	}) => Promise<string | Blob> | string | Blob
	searchImages?: (args: {
		query: string
		source?: string
		signal?: AbortSignal
	}) => Promise<MediaImageResult[]> | MediaImageResult[]
}

let configuredMedia: CogCoreMediaConfig | undefined

export function configureMedia(config?: CogCoreMediaConfig): CogCoreMediaConfig | undefined {
	configuredMedia = config
	return configuredMedia
}

export function getConfiguredMedia(): CogCoreMediaConfig | undefined {
	return configuredMedia
}

export function clearConfiguredMedia(): void {
	configuredMedia = undefined
}
