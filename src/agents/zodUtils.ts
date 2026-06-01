import { z } from 'zod'

type JsonSchemaLike = Record<string, unknown>

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function zodToJSONSchema(
	schema: z.ZodTypeAny,
	options?: { io?: 'input' | 'output' },
): JsonSchemaLike {
	try {
		const json: unknown = z.toJSONSchema(schema, {
			unrepresentable: 'any',
			io: options?.io ?? 'input',
		})
		if (!isRecord(json)) return {}
		const root = isRecord(json.schema) ? json.schema : json
		const out: JsonSchemaLike = { ...root }
		if (isRecord((json as { $defs?: unknown }).$defs) && !out.$defs) out.$defs = (json as { $defs: unknown }).$defs
		if (isRecord((json as { definitions?: unknown }).definitions) && !out.definitions) out.definitions = (json as { definitions: unknown }).definitions
		return out
	} catch {
		throw new Error('Failed to convert Zod schema to JSON-Schema')
	}
}
