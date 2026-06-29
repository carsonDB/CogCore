import { z } from 'zod'

import { parseSchemaWithPosition } from './validationErrors.js'
import {
	getObjectShape,
	getSchemaTypeName,
	isRecordValue,
	resolveChildSchema,
	resolveEffectiveSchema,
} from './schemaUtils.js'

type SchemaProxyState = {
	cache: WeakMap<object, Map<z.ZodTypeAny, unknown>>
	errorLabel: string
	rejectUnknownPropertyReads: boolean
}

export type CreateSchemaProxyOptions = {
	rejectUnknownPropertyReads?: boolean
}

function isArrayIndexKey(prop: string): boolean {
	return /^\d+$/.test(prop)
}

function shouldAllowUnknownPropertyRead(target: object, prop: string): boolean {
	if (prop === 'length') return Array.isArray(target)
	if (Array.isArray(target) && prop in Array.prototype) return true
	if (typeof target === 'function' && prop in Function.prototype) return true
	if (prop in Object.prototype) return true
	return false
}

function formatAvailablePropertyNames(schema: z.ZodTypeAny, container: unknown): string {
	const effectiveSchema = resolveEffectiveSchema(schema, container)
	if (getSchemaTypeName(effectiveSchema) !== 'ZodObject') return '(none)'
	const names = Object.keys(getObjectShape(effectiveSchema)).sort()
	return names.length > 0 ? names.join(', ') : '(none)'
}

function unknownPropertyError(schema: z.ZodTypeAny, container: unknown, position: string, prop: string): Error {
	return new Error([
		`${position}.${prop}: Unknown property`,
		`Available property names: ${formatAvailablePropertyNames(schema, container)}`,
	].join('\n'))
}

function cloneWithProperty(target: object, prop: PropertyKey, value: unknown): object {
	if (Array.isArray(target)) {
		const cloned = [...target]
		Reflect.set(cloned, prop, value)
		return cloned
	}
	return {
		...(target as Record<PropertyKey, unknown>),
		[prop]: value,
	}
}

function cloneWithoutProperty(target: object, prop: PropertyKey): object {
	if (Array.isArray(target)) {
		const cloned = [...target]
		if (typeof prop === 'string' && isArrayIndexKey(prop)) {
			cloned.splice(Number(prop), 1)
			return cloned
		}
		Reflect.deleteProperty(cloned, prop)
		return cloned
	}
	const cloned = { ...(target as Record<PropertyKey, unknown>) }
	Reflect.deleteProperty(cloned, prop)
	return cloned
}

function wrapSchemaValue<T>(schema: z.ZodTypeAny, value: T, position: string, state: SchemaProxyState): T {
	if (!isRecordValue(value) && !Array.isArray(value)) return value

	const target = value as object
	const cachedBySchema = state.cache.get(target)
	const cached = cachedBySchema?.get(schema)
	if (cached) return cached as T

	const proxy = new Proxy(target, {
		get(currentTarget, prop, receiver) {
			const raw = Reflect.get(currentTarget, prop, receiver)
			if (typeof prop !== 'string') return raw
			const childSchema = resolveChildSchema(schema, currentTarget, prop)
			if (!childSchema) {
				if (!state.rejectUnknownPropertyReads || shouldAllowUnknownPropertyRead(currentTarget, prop) || prop in currentTarget) {
					return raw
				}
				throw unknownPropertyError(schema, currentTarget, position, prop)
			}
			return wrapSchemaValue(childSchema, raw, `${position}.${prop}`, state)
		},
		set(currentTarget, prop, nextValue, receiver) {
			if (typeof prop === 'string') {
				const effectiveSchema = resolveEffectiveSchema(schema, currentTarget)
				if (getSchemaTypeName(effectiveSchema) === 'ZodObject' && !resolveChildSchema(schema, currentTarget, prop)) {
					throw unknownPropertyError(schema, currentTarget, position, prop)
				}
				const candidate = cloneWithProperty(currentTarget, prop, nextValue)
				parseSchemaWithPosition(schema, candidate, position, state.errorLabel)
			}
			return Reflect.set(currentTarget, prop, nextValue, receiver)
		},
		deleteProperty(currentTarget, prop) {
			if (typeof prop === 'string') {
				const candidate = cloneWithoutProperty(currentTarget, prop)
				parseSchemaWithPosition(schema, candidate, position, state.errorLabel)
			}
			return Reflect.deleteProperty(currentTarget, prop)
		},
	})

	const nextCachedBySchema = cachedBySchema ?? new Map<z.ZodTypeAny, unknown>()
	nextCachedBySchema.set(schema, proxy)
	state.cache.set(target, nextCachedBySchema)
	return proxy as T
}

export function createSchemaProxy<TSchema extends z.ZodTypeAny>(
	schema: TSchema,
	input: unknown,
	position: string,
	errorLabel = 'Parameter validation failed',
	options?: CreateSchemaProxyOptions,
): z.infer<TSchema> {
	const parsedInput = parseSchemaWithPosition(schema, input, position, errorLabel)
	return wrapSchemaValue(schema, parsedInput, position, {
		cache: new WeakMap<object, Map<z.ZodTypeAny, unknown>>(),
		errorLabel,
		rejectUnknownPropertyReads: options?.rejectUnknownPropertyReads ?? false,
	}) as z.infer<TSchema>
}
