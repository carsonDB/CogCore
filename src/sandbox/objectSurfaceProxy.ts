import { isRecordValue } from '../validation/schemaUtils.js'

type ObjectSurfaceProxyState = {
	cache: WeakMap<object, unknown>
}

function formatPropertyNames(target: object, max = 24): string {
	const names = new Set<string>()
	let current: object | null = target
	while (current && current !== Object.prototype && current !== Function.prototype) {
		for (const key of Reflect.ownKeys(current)) {
			if (typeof key === 'string') names.add(key)
		}
		current = Object.getPrototypeOf(current)
	}
	const sorted = [...names].sort()
	const visible = sorted.slice(0, max)
	const suffix = sorted.length > max ? `, ... (+${sorted.length - max} more)` : ''
	return visible.length > 0 ? `${visible.join(', ')}${suffix}` : '(none)'
}

function unknownPropertyError(position: string, prop: string, target: object): Error {
	const runtimeType = String((target as { constructor?: { name?: string } }).constructor?.name ?? '').trim() || 'Object'
	return new Error([
		`${position}.${prop}: Unknown property`,
		`Runtime type: ${runtimeType}`,
		`Available property names: ${formatPropertyNames(target)}`,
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
		set(currentTarget, prop, value, receiver) {
			if (typeof prop === 'string' && !Reflect.has(currentTarget, prop)) {
				throw unknownPropertyError(position, prop, currentTarget)
			}
			return Reflect.set(currentTarget, prop, value, receiver)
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
