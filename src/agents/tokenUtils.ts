import { estimateTokenCount, isWithinTokenLimit, sliceByTokens } from 'tokenx'

function normalizeTokenLimit(maxTokens: number): number {
	if (!Number.isFinite(maxTokens)) return 1
	return Math.max(1, Math.trunc(maxTokens))
}

export function countEstimatedTokens(value: string): number {
	const text = String(value ?? '')
	if (!text.trim()) return 0
	return Math.max(1, estimateTokenCount(text))
}

export function isWithinEstimatedTokenLimit(value: string, maxTokens: number): boolean {
	const text = String(value ?? '')
	if (!text) return true
	return isWithinTokenLimit(text, normalizeTokenLimit(maxTokens))
}

export function truncateTextToTokenLimit(value: string, maxTokens: number, opts?: { suffix?: string }): string {
	const text = String(value ?? '')
	if (!text) return ''
	const limit = normalizeTokenLimit(maxTokens)
	if (isWithinTokenLimit(text, limit)) return text

	const suffix = String(opts?.suffix ?? '...')
	const suffixTokens = suffix ? Math.max(1, estimateTokenCount(suffix)) : 0
	let sliceLimit = Math.max(1, limit - suffixTokens)
	let truncated = sliceByTokens(text, 0, sliceLimit).trimEnd()
	let output = suffix ? `${truncated}${suffix}` : truncated

	while (output && !isWithinTokenLimit(output, limit) && sliceLimit > 1) {
		sliceLimit -= 1
		truncated = sliceByTokens(text, 0, sliceLimit).trimEnd()
		output = suffix ? `${truncated}${suffix}` : truncated
	}

	if (output) return output
	return sliceByTokens(text, 0, 1)
}

export function countEstimatedPayloadTokens(value: unknown): number {
	try {
		return countEstimatedTokens(JSON.stringify(value))
	} catch {
		return countEstimatedTokens(String(value ?? ''))
	}
}