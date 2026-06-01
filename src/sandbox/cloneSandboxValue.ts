export function cloneSandboxValue<T>(value: T, seen = new WeakMap<object, unknown>()): T {
	if (value === null || value === undefined) return value
	if (typeof value !== 'object') return value
	if (value instanceof Date) return new Date(value.getTime()) as T
	if (Array.isArray(value)) {
		return value.map((entry) => cloneSandboxValue(entry, seen)) as T
	}
	if (ArrayBuffer.isView(value)) {
		if (value instanceof DataView) {
			return new DataView(value.buffer.slice(0), value.byteOffset, value.byteLength) as T
		}
		const ctor = value.constructor as { new(buffer: ArrayBufferLike, byteOffset?: number, length?: number): ArrayBufferView }
		return new ctor(value.buffer.slice(0), value.byteOffset, (value as { length?: number }).length) as T
	}
	if (value instanceof ArrayBuffer) {
		return value.slice(0) as T
	}

	const objectValue = value as object
	const cached = seen.get(objectValue)
	if (cached) return cached as T

	const clone: Record<string, unknown> = {}
	seen.set(objectValue, clone)
	for (const [key, entry] of Object.entries(objectValue as Record<string, unknown>)) {
		clone[key] = cloneSandboxValue(entry, seen)
	}
	return clone as T
}
