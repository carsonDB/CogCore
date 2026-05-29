const TABLE_SEPARATOR_ROW_RE = /\|\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?/

function normalizeCompactTableLine(line: string): string {
	if (!TABLE_SEPARATOR_ROW_RE.test(line)) return line
	if (!/\|\s+\|/.test(line)) return line

	const separatorMatch = TABLE_SEPARATOR_ROW_RE.exec(line)
	const firstPipeIndex = line.indexOf('|')
	if (!separatorMatch || firstPipeIndex < 0) return line

	const prefix = line.slice(0, firstPipeIndex).trimEnd()
	const compactTable = line.slice(firstPipeIndex).replace(/\|\s+\|/g, '|' + '\n' + '|')
	if (!prefix) return compactTable
	return `${prefix}\n\n${compactTable}`
}

function normalizeNonCodeMarkdown(segment: string): string {
	return segment
		.split('\n')
		.map((line) => normalizeCompactTableLine(line))
		.join('\n')
}

export function normalizeChatMarkdown(markdown: string | undefined | null): string {
	const text = String(markdown ?? '')
	if (!text) return ''

	const segments = text.split(/(```[\s\S]*?```)/g)
	return segments
		.map((segment, index) => (index % 2 === 1 ? segment : normalizeNonCodeMarkdown(segment)))
		.join('')
}