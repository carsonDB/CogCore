import { isRecordValue } from '../validation/schemaUtils.js'

type ObjectSurfaceProxyState = {
	cache: WeakMap<object, unknown>
}

function formatVisibleKeys(target: object, max = 12): string | undefined {
	const keys = Reflect.ownKeys(target)
		.filter((key): key is string => typeof key === 'string')
		.sort()
	if (keys.length === 0) return undefined
	const visible = keys.slice(0, max)
	const suffix = keys.length > max ? `, ... (+${keys.length - max} more)` : ''
	return `${visible.join(', ')}${suffix}`
}

function unknownPropertyError(position: string, prop: string, target: object): Error {
	const runtimeType = String((target as { constructor?: { name?: string } }).constructor?.name ?? '').trim() || 'Object'
	const ownKeys = formatVisibleKeys(target)
	const hasRuntimeOwnProperty = Object.prototype.hasOwnProperty.call(target, prop)
	return new Error([
		`${position}.${prop}: Unknown property`,
		`Runtime type: ${runtimeType}`,
		ownKeys ? `Runtime own keys: ${ownKeys}` : '',
		hasRuntimeOwnProperty ? `Diagnostic: "${prop}" exists on the runtime object but is blocked by the object surface proxy.` : '',
	].filter(Boolean).join('\n'))
}

function shouldAllowUnknownPropertyRead(target: object, prop: string): boolean {
	if (prop === 'length') return Array.isArray(target)
	if (Array.isArray(target) && prop in Array.prototype) return true
	if (typeof target === 'function' && prop in Function.prototype) return true
	if (prop in Object.prototype) return true
	return false
}

function wrapObjectSurfaceValue<T>(value: T, position: string, state: ObjectSurfaceProxyState): T {
	if (!isRecordValue(value) && !Array.isArray(value) && typeof value !== 'function') return value

	const target = value as object
	const cached = state.cache.get(target)
	if (cached) return cached as T

	const proxy = new Proxy(target, {
		get(currentTarget, prop, receiver) {
			const raw = Reflect.get(currentTarget, prop, receiver)
			if (typeof prop !== 'string') return raw
			if (!Object.prototype.hasOwnProperty.call(currentTarget, prop) && shouldAllowUnknownPropertyRead(currentTarget, prop)) {
				return raw
			}
			if (!Reflect.has(currentTarget, prop) && !shouldAllowUnknownPropertyRead(currentTarget, prop)) {
				throw unknownPropertyError(position, prop, currentTarget)
			}
			return wrapObjectSurfaceValue(raw, `${position}.${prop}`, state)
		},
	})

	state.cache.set(target, proxy)
	return proxy as T
}

export function createObjectSurfaceProxy<T extends object>(input: T, position: string): T {
	return wrapObjectSurfaceValue(input, position, {
		cache: new WeakMap<object, unknown>(),
	})
}
