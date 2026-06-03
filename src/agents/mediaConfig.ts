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

export function configureMedia(config?: CogCoreMediaConfig): CogCoreMediaConfig | undefined {
	void config
	throw new Error('Global media configuration has been removed. Use createCogCore({ media, llm }) and pass { cog } to agents.')
}

export function getConfiguredMedia(): CogCoreMediaConfig | undefined {
	return undefined
}

export function clearConfiguredMedia(): void {
}
