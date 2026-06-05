import { z } from 'zod'

import {
	getArrayElementSchema,
	getObjectShape,
	getSchemaTypeName,
	isRecordValue,
	resolveEffectiveSchema,
} from './schemaUtils.js'
import { parseSchemaWithPosition } from './validationErrors.js'

export type SchemaCoverageMaterializer = (
	schema: z.ZodTypeAny,
	position: string,
) => unknown | Promise<unknown>

async function buildSchemaCoverageValue(args: {
	schema: z.ZodTypeAny
	input: unknown
	position: string
	materialize: SchemaCoverageMaterializer
	enableBooleans: boolean
}): Promise<unknown> {
	const effectiveSchema = resolveEffectiveSchema(args.schema, args.input)
	const typeName = getSchemaTypeName(effectiveSchema)

	if (typeName === 'ZodObject') {
		if (!isRecordValue(args.input)) return args.input
		const shape = getObjectShape(effectiveSchema)
		const inputRecord = args.input
		const nextEntries = await Promise.all(Object.entries(shape).map(async ([key, childSchema]) => {
			const childInput = inputRecord[key]
			const childValue = await buildSchemaCoverageValue({
				schema: childSchema,
				input: childInput,
				position: `${args.position}.${key}`,
				materialize: args.materialize,
				enableBooleans: args.enableBooleans,
			})
			return [key, childValue] as const
		}))
		return Object.fromEntries(nextEntries)
	}

	if (typeName === 'ZodArray') {
		if (!Array.isArray(args.input)) return args.input
		const elementSchema = getArrayElementSchema(effectiveSchema)
		if (!elementSchema) return args.input
		const sourceItems = args.input.length > 0
			? args.input
			: [await args.materialize(elementSchema, `${args.position}.0`)]
		return await Promise.all(sourceItems.map(async (item, index) => {
			return await buildSchemaCoverageValue({
				schema: elementSchema,
				input: item,
				position: `${args.position}.${index}`,
				materialize: args.materialize,
				enableBooleans: args.enableBooleans,
			})
		}))
	}

	if (typeName === 'ZodRecord') {
		if (!isRecordValue(args.input)) return args.input
		const valueSchema = (effectiveSchema as { _def?: { valueType?: z.ZodTypeAny } })?._def?.valueType
		if (!valueSchema) return args.input
		const nextEntries = await Promise.all(Object.entries(args.input).map(async ([key, value]) => {
			return [
				key,
				await buildSchemaCoverageValue({
					schema: valueSchema,
					input: value,
					position: `${args.position}.${key}`,
					materialize: args.materialize,
					enableBooleans: args.enableBooleans,
				}),
			] as const
		}))
		return Object.fromEntries(nextEntries)
	}

	if (typeName === 'ZodTuple') {
		if (!Array.isArray(args.input)) return args.input
		const items = (((effectiveSchema as { _def?: { items?: z.ZodTypeAny[] } })?._def?.items ?? []) as z.ZodTypeAny[])
		return await Promise.all(args.input.map(async (value, index) => {
			const itemSchema = items[index]
			if (!itemSchema) return value
			return await buildSchemaCoverageValue({
				schema: itemSchema,
				input: value,
				position: `${args.position}.${index}`,
				materialize: args.materialize,
				enableBooleans: args.enableBooleans,
			})
		}))
	}

	if (typeName === 'ZodBoolean' && args.enableBooleans && args.input === false) {
		return true
	}

	return args.input
}

export async function buildSchemaCoverageProbe<TSchema extends z.ZodTypeAny>(args: {
	schema: TSchema
	input: unknown
	position: string
	materialize: SchemaCoverageMaterializer
	enableBooleans?: boolean
	errorLabel?: string
}): Promise<z.infer<TSchema>> {
	const errorLabel = args.errorLabel ?? 'Parameter validation failed'
	const parsedInput = parseSchemaWithPosition(args.schema, args.input, args.position, errorLabel)
	const coveredInput = await buildSchemaCoverageValue({
		schema: args.schema,
		input: parsedInput,
		position: args.position,
		materialize: args.materialize,
		enableBooleans: args.enableBooleans ?? false,
	})
	return parseSchemaWithPosition(args.schema, coveredInput, args.position, errorLabel)
}
