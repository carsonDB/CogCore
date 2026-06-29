import { truncateTextToTokenLimit } from './tokenUtils.js'

function stripOuterBlankLines(s: string): string {
	const lines = s.split('\n')
	let start = 0
	let end = lines.length - 1
	while (start <= end && lines[start].trim() === '') start += 1
	while (end >= start && lines[end].trim() === '') end -= 1
	return lines.slice(start, end + 1).join('\n')
}

function hasPatchMarkers(value: string): boolean {
	return /^(?:@@(?:\s|$)|---\s+|\+\+\+\s+|diff --git\b|\*\*\*\s+Begin Patch\b)/m.test(value)
}

export type CodeAgentBlock = {
	kind: 'code' | 'diff'
	body: string
}

function extractHunkText(input: string): string {

	const raw = String(input ?? '')
	const diffFence = raw.match(/```(?:diff|patch)\s*[\r\n]([\s\S]*?)```/i)
	const plainFence = raw.match(/```[\t ]*[\r\n]([\s\S]*?)```/)
	const plainFenceInner = String(plainFence?.[1] ?? '')
	const inner = String(diffFence?.[1] ?? (hasPatchMarkers(plainFenceInner) ? plainFenceInner : raw))
	const normalized = stripOuterBlankLines(inner.replace(/\r\n/g, '\n'))

	if (!/^\*\*\*\s+Begin Patch\b/m.test(normalized)) return normalized

	const lines = normalized.split('\n')
	const out: string[] = []
	let inFile = false
	for (const line of lines) {
		if (/^\*\*\*\s+Begin Patch\b/.test(line) || /^\*\*\*\s+End Patch\b/.test(line)) continue
		if (/^\*\*\*\s+(Update|Add|Delete) File:\s+/.test(line)) {
			inFile = true
			continue
		}
		if (!inFile) continue
		out.push(line)
	}

	return stripOuterBlankLines(out.join('\n'))
}

function toHunkPreview(value: string): string {
	const compact = value.replace(/\s+/g, ' ').trim()
	return truncateTextToTokenLimit(compact, 30)
}

function splitContextHunks(input: string): string[] {
	const stripOuterBlankLines = (s: string) => {
		const lines = s.split('\n')
		let start = 0
		let end = lines.length - 1
		while (start <= end && lines[start].trim() === '') start += 1
		while (end >= start && lines[end].trim() === '') end -= 1
		return lines.slice(start, end + 1).join('\n')
	}

	const recoverInlineHeaderBody = (headerLine: string) => {
		const secondMarker = headerLine.indexOf('@@', 2)
		const inlineBody = secondMarker >= 0 ? headerLine.slice(secondMarker + 2) : ''
		if (!inlineBody.trim()) return ''

		let recovered = inlineBody
		// Recover merged lines where line breaks were flattened into a single string.
		recovered = recovered.replace(/([;{}])([+-])/g, '$1\n$2')
		recovered = recovered.replace(/([{}])([ \t]{2,})(?=\S)/g, '$1\n$2')
		recovered = recovered.replace(/([+-][^\n]*?[;{}])([ \t]{2,})(?=\S)/g, '$1\n$2')

		return stripOuterBlankLines(recovered)
	}

	const hasUsableDiffLines = (block: string) => block
		.split('\n')
		.some((line) => {
			if (!line.trim()) return false
			if (/^@@(?:\s|$)/.test(line)) return false
			if (/^---\s+/.test(line)) return false
			if (/^\+\+\+\s+/.test(line)) return false
			if (/^diff --git\b/.test(line)) return false
			if (/^index\s+/.test(line)) return false
			if (line.startsWith('\\')) return false
			return line.startsWith(' ') || line.startsWith('+') || line.startsWith('-')
		})

	const normalized = extractHunkText(input)
	if (!normalized.trim()) {
		throw new Error('hunks must be non-empty')
	}

	const lines = normalized.split('\n')
	const hasUnifiedHunkHeaders = lines.some((line) => /^@@(?:\s|$)/.test(line))
	if (!hasUnifiedHunkHeaders) {
		return [stripOuterBlankLines(normalized)]
	}

	const chunks: string[] = []
	let current: string[] = []
	for (const line of lines) {
		if (/^@@(?:\s|$)/.test(line)) {
			const block = stripOuterBlankLines(current.join('\n'))
			if (block && hasUsableDiffLines(block)) chunks.push(block)
			current = []
			continue
		}
		current.push(line)
	}

	const tail = stripOuterBlankLines(current.join('\n'))
	if (tail && hasUsableDiffLines(tail)) chunks.push(tail)
	if (chunks.length === 0) {
		const recoveredChunks = lines
			.filter((line) => /^@@(?:\s|$)/.test(line))
			.map(recoverInlineHeaderBody)
			.filter((chunk) => chunk.length > 0)
		if (recoveredChunks.length > 0) {
			return recoveredChunks
		}
		throw new Error('No hunk body found after hunk headers.')
	}
	return chunks
}

function applyContextHunkByContent(args: { original: string; hunk: string }): string {
	const stripCR = (s: string) => s.replace(/\r$/, '')
	const normalizeExact = (s: string) => stripCR(s)
	const normalizeIgnoringWhitespace = (s: string) => stripCR(s).replace(/[ \t]+/g, '')
	const eqExact = (a: string, b: string) => normalizeExact(a) === normalizeExact(b)
	const eqIgnoringWhitespace = (a: string, b: string) => normalizeIgnoringWhitespace(a) === normalizeIgnoringWhitespace(b)
	type LineComparator = (a: string, b: string) => boolean
	const parseHunkLines = (hunkText: string) => {
		const oldLines: string[] = []
		const newLines: string[] = []

		const isDiffHeader = (line: string) => (
			/^@@(?:\s|$)/.test(line)
			|| /^---\s+/.test(line)
			|| /^\+\+\+\s+/.test(line)
			|| /^diff --git\b/.test(line)
			|| /^index\s+/.test(line)
		)

		hunkText.split('\n').forEach((line) => {
			if (isDiffHeader(line)) return
			if (line.startsWith('\\')) return
			if (line.startsWith('+')) {
				newLines.push(line.slice(1))
				return
			}
			if (line.startsWith('-')) {
				oldLines.push(line.slice(1))
				return
			}
			if (line.startsWith(' ')) {
				const context = line.slice(1)
				oldLines.push(context)
				newLines.push(context)
				return
			}

			throw new Error(
				`Invalid hunk line: "${toHunkPreview(line)}". Every non-header line must start with " ", "+", "-", or "\\".`
			)
		})

		return { oldLines, newLines }
	}

	const locateMismatch = (originalLines: string[], oldLines: string[], equals: LineComparator) => {
		if (oldLines.length === 0) return null
		let best: { start: number; matched: number } | null = null
		for (let start = 0; start <= originalLines.length - oldLines.length; start += 1) {
			let matched = 0
			while (matched < oldLines.length && equals(originalLines[start + matched] ?? '', oldLines[matched] ?? '')) {
				matched += 1
			}
			if (!best || matched > best.matched) {
				best = { start, matched }
				if (matched === oldLines.length) break
			}
		}
		if (!best) return null
		if (best.matched === oldLines.length) return null
		const mismatchIndex = best.matched
		return {
			sourceLineIndex: best.start + mismatchIndex,
			expected: oldLines[mismatchIndex] ?? '',
			actual: originalLines[best.start + mismatchIndex] ?? '',
		}
	}

	const tryApply = (
		originalText: string,
		oldLines: string[],
		newLines: string[],
		options: { equals: LineComparator; requireUniqueMatch?: boolean }
	): string | { kind: 'ambiguous'; matchCount: number } | false => {
		const hasTrailingNewline = /\r?\n$/.test(originalText)
		let lines = originalText.replace(/\r\n/g, '\n').split('\n')
		let cursor = 0

		if (oldLines.length === 0) {
			const insertAt = Math.min(Math.max(cursor, 0), lines.length)
			lines = [...lines.slice(0, insertAt), ...newLines, ...lines.slice(insertAt)]
			cursor = insertAt + newLines.length
		} else {
			const canMatchAt = (start: number) => {
				if (start < 0 || start + oldLines.length > lines.length) return false
				for (let i = 0; i < oldLines.length; i += 1) {
					if (!options.equals(lines[start + i] ?? '', oldLines[i] ?? '')) return false
				}
				return true
			}

			const allMatches: number[] = []
			for (let i = 0; i <= lines.length - oldLines.length; i += 1) {
				if (canMatchAt(i)) allMatches.push(i)
			}
			if (allMatches.length === 0) return false
			if (options.requireUniqueMatch && allMatches.length > 1) {
				return { kind: 'ambiguous', matchCount: allMatches.length }
			}

			let matchStart = -1
			if (options.requireUniqueMatch) {
				matchStart = allMatches[0] ?? -1
			} else {
				const nearStart = Math.max(0, cursor - 20)
				const nearbyMatch = allMatches.find((index) => index >= nearStart)
				matchStart = nearbyMatch ?? allMatches[0] ?? -1
			}
			if (matchStart < 0) return false

			lines = [
				...lines.slice(0, matchStart),
				...newLines,
				...lines.slice(matchStart + oldLines.length),
			]
			cursor = matchStart + newLines.length
		}

		let updated = lines.join('\n')
		if (hasTrailingNewline && !updated.endsWith('\n')) {
			updated += '\n'
		}
		return updated
	}

	const normalizedHunk = extractHunkText(args.hunk)
	if (!normalizedHunk.trim()) {
		throw new Error('hunk must be non-empty')
	}

	const strict = parseHunkLines(normalizedHunk)
	if (strict.oldLines.length === 0 && strict.newLines.length === 0) {
		throw new Error('Hunk has no usable diff lines.')
	}

	const strictUpdated = tryApply(args.original, strict.oldLines, strict.newLines, { equals: eqExact })
	if (typeof strictUpdated === 'string') {
		return strictUpdated
	}

	const hasNonWhitespaceAnchor = strict.oldLines.some((line) => line.replace(/[ \t]/g, '') !== '')
	if (hasNonWhitespaceAnchor) {
		const fuzzyUpdated = tryApply(args.original, strict.oldLines, strict.newLines, {
			equals: eqIgnoringWhitespace,
			requireUniqueMatch: true,
		})
		if (typeof fuzzyUpdated === 'string') {
			return fuzzyUpdated
		}
		if (fuzzyUpdated && typeof fuzzyUpdated === 'object' && fuzzyUpdated.kind === 'ambiguous') {
			throw new Error(
				`Old context matched ${fuzzyUpdated.matchCount} locations when ignoring whitespace. Fuzzy fallback is constrained to unique matches; add more context lines.`
			)
		}
	}

	const mismatch = locateMismatch(args.original.replace(/\r\n/g, '\n').split('\n'), strict.oldLines, eqExact)
	if (mismatch) {
		throw new Error(
			[
				`Old context almost matched but diverged at source line index ${mismatch.sourceLineIndex} (0-based).`,
				`Submitted old line: "${toHunkPreview(mismatch.expected)}".`,
				`Current source line: "${toHunkPreview(mismatch.actual)}".`,
				'Hunk repair: copy the current source line exactly after a space (context) or "-" (removal), and put replacement text after "+".',
				'Format example: "@@\\n exact context\\n-current source line\\n+replacement line".',
			].join(' ')
		)
	}

	const firstOld = strict.oldLines[0]
	if (firstOld) {
		throw new Error(
			`Old context not found. First required line: "${toHunkPreview(firstOld)}". Re-run read_patch and generate hunks from fresh code.`
		)
	}

	throw new Error('No removable/context lines found to anchor this hunk.')
}

export const codeDiffPatchTestUtils = {
	extractHunkText,
	splitContextHunks,
	applyContextHunkByContent,
}

export {
	extractHunkText,
	splitContextHunks,
	applyContextHunkByContent,
}
