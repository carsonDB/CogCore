import { z } from 'zod'

export type UnknownSchemaKeyIssue = {
	path: string[]
	key: string
}

export function isRecordValue(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function getSchemaTypeName(schema: z.ZodTypeAny): string {
	const def = (schema as { _def?: { typeName?: string } })?._def
	return String(def?.typeName ?? schema?.constructor?.name ?? '')
}

export function unwrapSchema(schema: z.ZodTypeAny): z.ZodTypeAny {
	let current = schema as z.ZodTypeAny
	while (true) {
		const typeName = getSchemaTypeName(current)
		const def = (current as unknown as { _def?: Record<string, unknown> })?._def
		if (typeName === 'ZodOptional' || typeName === 'ZodNullable' || typeName === 'ZodDefault' || typeName === 'ZodCatch' || typeName === 'ZodReadonly' || typeName === 'ZodBranded') {
			current = (def?.innerType ?? def?.type ?? current) as z.ZodTypeAny
			continue
		}
		if (typeName === 'ZodEffects' || typeName === 'ZodPipeline') {
			current = (def?.schema ?? def?.in ?? def?.innerType ?? current) as z.ZodTypeAny
			continue
		}
		return current
	}
}

export function getObjectShape(schema: z.ZodTypeAny): Record<string, z.ZodTypeAny> {
	const zodObject = schema as z.ZodTypeAny & { shape?: Record<string, z.ZodTypeAny>; _def?: { shape?: (() => Record<string, z.ZodTypeAny>) | Record<string, z.ZodTypeAny> } }
	const shape = zodObject.shape ?? zodObject._def?.shape
	return typeof shape === 'function' ? shape() : (shape ?? {})
}

export function getArrayElementSchema(schema: z.ZodTypeAny): z.ZodTypeAny | undefined {
	const def = (schema as { _def?: { type?: unknown; element?: z.ZodTypeAny } })?._def
	const typeCandidate = def?.type
	if (typeCandidate && typeof typeCandidate === 'object' && typeof (typeCandidate as z.ZodTypeAny).safeParse === 'function') {
		return typeCandidate as z.ZodTypeAny
	}
	return def?.element
}

export function resolveEffectiveSchema(schema: z.ZodTypeAny, value: unknown): z.ZodTypeAny {
	const normalizedSchema = unwrapSchema(schema)
	const typeName = getSchemaTypeName(normalizedSchema)

	if (typeName === 'ZodUnion') {
		const options = ((normalizedSchema as { _def?: { options?: z.ZodTypeAny[] } })?._def?.options ?? []) as z.ZodTypeAny[]
		return options.find((option) => option.safeParse(value).success) ?? options[0] ?? normalizedSchema
	}

	if (typeName === 'ZodDiscriminatedUnion') {
		const def = (normalizedSchema as { _def?: { discriminator?: string; options?: { values?: () => Iterable<z.ZodTypeAny> } } })?._def
		const discriminator = String(def?.discriminator ?? '')
		const options = Array.from((def?.options?.values?.() ?? []) as Iterable<z.ZodTypeAny>)
		if (!isRecordValue(value) || !discriminator) return options[0] ?? normalizedSchema
		const option = options.find((candidate) => {
			const shape = getObjectShape(candidate)
			const field = shape[discriminator]
			return field ? field.safeParse(value[discriminator]).success : false
		})
		return option ?? options[0] ?? normalizedSchema
	}

	if (typeName === 'ZodIntersection') {
		const def = (normalizedSchema as { _def?: { left?: z.ZodTypeAny; right?: z.ZodTypeAny } })?._def
		if (def?.left && def.left.safeParse(value).success) return resolveEffectiveSchema(def.left, value)
		if (def?.right && def.right.safeParse(value).success) return resolveEffectiveSchema(def.right, value)
	}

	if (typeName === 'ZodLazy') {
		const getter = (normalizedSchema as { _def?: { getter?: () => z.ZodTypeAny } })?._def?.getter
		if (getter) return resolveEffectiveSchema(getter(), value)
	}

	return normalizedSchema
}

export function resolveChildSchema(schema: z.ZodTypeAny, container: unknown, prop: string): z.ZodTypeAny | undefined {
	const effectiveSchema = resolveEffectiveSchema(schema, container)
	const typeName = getSchemaTypeName(effectiveSchema)

	if (typeName === 'ZodObject') {
		const shape = getObjectShape(effectiveSchema)
		return shape[prop]
	}

	if (typeName === 'ZodArray') {
		if (!/^\d+$/.test(prop)) return undefined
		return getArrayElementSchema(effectiveSchema)
	}

	if (typeName === 'ZodRecord') {
		return (effectiveSchema as { _def?: { valueType?: z.ZodTypeAny } })?._def?.valueType
	}

	if (typeName === 'ZodIntersection') {
		const def = (effectiveSchema as { _def?: { left?: z.ZodTypeAny; right?: z.ZodTypeAny } })?._def
		return resolveChildSchema(def?.left ?? effectiveSchema, container, prop)
			?? resolveChildSchema(def?.right ?? effectiveSchema, container, prop)
	}

	return undefined
}
