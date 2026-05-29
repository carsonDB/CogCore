export type ApiSpecJson = {
	nodes: Array<{
		id: string
		name: string
		kind: string
		signature?: string
		doc?: string
		meta?: Record<string, unknown>
		children?: Array<{ id: string; relationship: string }>
	}>
	globals?: Array<{ name: string; signature: string }>
	declarationText?: string
	entryPoint?: string
}

export type ApiSpecLoader = () => ApiSpecJson | Promise<ApiSpecJson> | unknown | Promise<unknown>

const apiSpecLoaders = new Map<string, ApiSpecLoader>()

function normalizeEntryPoint(entryPoint: string): string {
	const key = String(entryPoint ?? '').trim()
	if (!key) throw new Error('API spec entryPoint is required')
	if (!/^[A-Za-z0-9_-]+$/.test(key)) throw new Error(`Invalid API spec entryPoint: ${key}`)
	return key
}

export function unwrapApiSpecModule(value: unknown): unknown {
	if (value && typeof value === 'object' && 'default' in value) {
		return (value as { default?: unknown }).default ?? value
	}
	return value
}

export function isApiSpecJson(value: unknown): value is ApiSpecJson {
	return Boolean(value && typeof value === 'object' && Array.isArray((value as { nodes?: unknown }).nodes))
}

export function registerApiSpecLoader(entryPoint: string, loader: ApiSpecLoader): void {
	const key = normalizeEntryPoint(entryPoint)
	apiSpecLoaders.set(key, loader)
}

export function configureApiSpecLoaders(loaders: Record<string, ApiSpecLoader | undefined>): void {
	for (const [entryPoint, loader] of Object.entries(loaders ?? {})) {
		if (typeof loader === 'function') registerApiSpecLoader(entryPoint, loader)
	}
}

export function clearApiSpecLoaders(): void {
	apiSpecLoaders.clear()
}

export async function resolveApiSpecInput(input: ApiSpecJson | ApiSpecLoader): Promise<ApiSpecJson> {
	const raw = typeof input === 'function'
		? await Promise.resolve((input as ApiSpecLoader)())
		: input
	const spec = unwrapApiSpecModule(raw)
	if (!isApiSpecJson(spec)) throw new Error('Invalid API spec JSON: missing nodes array')
	return spec
}

export async function loadRegisteredApiSpec(entryPoint: string): Promise<ApiSpecJson> {
	const key = normalizeEntryPoint(entryPoint)
	const loader = apiSpecLoaders.get(key)
	if (!loader) throw new Error(`No API spec loader registered for entry point "${key}".`)
	return await resolveApiSpecInput(loader)
}
