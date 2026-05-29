import { jsonrepair } from 'jsonrepair'

function describeParseError(error: unknown): string {
	if (error instanceof Error && error.message) return error.message
	return String(error ?? 'Unknown JSON parse error')
}

export function parseJsonWithRepair<T = unknown>(text: string, label = 'JSON'): T {
	const raw = String(text ?? '')
	try {
		return JSON.parse(raw) as T
	} catch (parseError) {
		try {
			return JSON.parse(jsonrepair(raw)) as T
		} catch (repairError) {
			throw new Error(
				`${label} parse failed after repair attempt. Original error: ${describeParseError(parseError)}. Repair error: ${describeParseError(repairError)}.`
			)
		}
	}
}