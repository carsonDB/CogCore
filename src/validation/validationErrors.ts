import { z, ZodError } from 'zod'

import { formatNumberedIssueList, toValidationInputPreview } from './validationDiagnostics.js'
import {
	getArrayElementSchema,
	getObjectShape,
	getSchemaTypeName,
	isRecordValue,
	unwrapSchema,
	type UnknownSchemaKeyIssue,
} from './schemaUtils.js'

function buildZodErrorIssues(error: ZodError, position?: string): string[] {
	return error.issues.flatMap((issue) => {
		if (issue.code === 'unrecognized_keys') {
			const keys = Array.isArray((issue as { keys?: unknown[] }).keys) ? ((issue as { keys?: unknown[] }).keys as unknown[]) : []
			if (keys.length > 0) {
				return keys.map((key) => {
					const issuePath = [...issue.path.map(String), String(key)].join('.')
					const path = position
						? (issuePath.length > 0 ? `${position}.${issuePath}` : position)
						: (issuePath.length > 0 ? issuePath : '(root)')
					return `${path}: Unknown key "${String(key)}" [unrecognized_key]`
				})
			}
		}
		const issuePath = issue.path.length > 0 ? issue.path.map(String).join('.') : ''
		const path = position
			? (issuePath.length > 0 ? `${position}.${issuePath}` : position)
			: (issuePath.length > 0 ? issuePath : '(root)')
		const expected = (issue as { expected?: unknown }).expected
		const received = (issue as { received?: unknown }).received
		const typeHint = expected !== undefined || received !== undefined
			? ` (expected: ${String(expected)}, received: ${String(received)})`
			: ''
		return [`${path}: ${issue.message} [${issue.code}]${typeHint}`]
	})
}

function collectUnknownSchemaKeys(
	schema: z.ZodTypeAny,
	input: unknown,
	path: string[] = [],
	issues: UnknownSchemaKeyIssue[] = [],
): UnknownSchemaKeyIssue[] {
	const normalizedSchema = unwrapSchema(schema)
	const typeName = getSchemaTypeName(normalizedSchema)

	if (typeName === 'ZodObject') {
		if (!isRecordValue(input)) return issues
		const shape = getObjectShape(normalizedSchema)
		for (const key of Object.keys(input)) {
			if (!(key in shape)) {
				issues.push({ path, key })
				continue
			}
			collectUnknownSchemaKeys(shape[key], input[key], [...path, key], issues)
		}
		return issues
	}

	if (typeName === 'ZodArray') {
		if (!Array.isArray(input)) return issues
		const elementSchema = getArrayElementSchema(normalizedSchema)
		if (!elementSchema) return issues
		input.forEach((value, index) => {
			collectUnknownSchemaKeys(elementSchema, value, [...path, String(index)], issues)
		})
		return issues
	}

	if (typeName === 'ZodUnion') {
		const options = ((normalizedSchema as { _def?: { options?: z.ZodTypeAny[] } })?._def?.options ?? []) as z.ZodTypeAny[]
		const matchingOption = options.find((option) => option.safeParse(input).success) ?? options[0]
		if (matchingOption) collectUnknownSchemaKeys(matchingOption, input, path, issues)
		return issues
	}

	if (typeName === 'ZodDiscriminatedUnion') {
		const def = (normalizedSchema as { _def?: { discriminator?: string; options?: { values?: () => Iterable<z.ZodTypeAny> } } })?._def
		const discriminator = String(def?.discriminator ?? '')
		const options = Array.from((def?.options?.values?.() ?? []) as Iterable<z.ZodTypeAny>)
		if (!isRecordValue(input)) return issues
		const discriminatorValue = discriminator ? input[discriminator] : undefined
		const matchingOption = options.find((option) => {
			const shape = getObjectShape(option)
			const field = shape[discriminator]
			return field ? field.safeParse(discriminatorValue).success : false
		}) ?? options[0]
		if (matchingOption) collectUnknownSchemaKeys(matchingOption, input, path, issues)
		return issues
	}

	if (typeName === 'ZodIntersection') {
		const def = (normalizedSchema as { _def?: { left?: z.ZodTypeAny; right?: z.ZodTypeAny } })?._def
		if (def?.left) collectUnknownSchemaKeys(def.left, input, path, issues)
		if (def?.right) collectUnknownSchemaKeys(def.right, input, path, issues)
		return issues
	}

	if (typeName === 'ZodRecord') {
		if (!isRecordValue(input)) return issues
		const valueSchema = (normalizedSchema as { _def?: { valueType?: z.ZodTypeAny } })?._def?.valueType
		if (!valueSchema) return issues
		for (const [key, value] of Object.entries(input)) {
			collectUnknownSchemaKeys(valueSchema, value, [...path, key], issues)
		}
		return issues
	}

	if (typeName === 'ZodLazy') {
		const getter = (normalizedSchema as { _def?: { getter?: () => z.ZodTypeAny } })?._def?.getter
		if (getter) collectUnknownSchemaKeys(getter(), input, path, issues)
	}

	return issues
}

function buildUnknownSchemaKeyIssues(issues: UnknownSchemaKeyIssue[], position?: string): string[] {
	return issues.map((issue) => {
		const issuePath = [...issue.path, issue.key].join('.')
		const path = position
			? (issuePath.length > 0 ? `${position}.${issuePath}` : position)
			: (issuePath.length > 0 ? issuePath : '(root)')
		return `${path}: Unknown key "${issue.key}" [unrecognized_key]`
	})
}

export function buildValidationError(position: string, message: string, input: unknown, errorLabel = 'Parameter validation failed'): Error {
	return new Error(
		`${errorLabel} at ${position}.\n`
		+ `Issues:\n${formatNumberedIssueList([`${position}: ${message}`])}\n`
		+ `Input: ${toValidationInputPreview(input)}`,
	)
}

export function parseSchemaWithPosition<TSchema extends z.ZodTypeAny>(
	schema: TSchema,
	input: unknown,
	position: string,
	errorLabel = 'Parameter validation failed',
): z.infer<TSchema> {
	const result = schema.safeParse(input)
	if (result.success) {
		const unknownKeyIssues = collectUnknownSchemaKeys(schema, input)
		if (unknownKeyIssues.length === 0) return result.data

		const details = formatNumberedIssueList(buildUnknownSchemaKeyIssues(unknownKeyIssues, position))
		throw new Error(
			`${errorLabel} at ${position}.\n`
			+ `Issues:\n${details}\n`
			+ `Input: ${toValidationInputPreview(input)}`,
		)
	}

	const details = formatNumberedIssueList(buildZodErrorIssues(result.error, position))
	throw new Error(
		`${errorLabel} at ${position}.\n`
		+ `Issues:\n${details}\n`
		+ `Input: ${toValidationInputPreview(input)}`,
	)
}
