import { describe, expect, it } from 'vitest'

import { normalizeChatMarkdown } from '../agents/chatMarkdown.js'

describe('normalizeChatMarkdown', () => {
	it('splits compact inline markdown tables into separate rows', () => {
		const input = '| Name | Score | | --- | --- | | Alice | 8 | | Bob | 9 |'

		expect(normalizeChatMarkdown(input)).toBe([
			'| Name | Score |',
			'| --- | --- |',
			'| Alice | 8 |',
			'| Bob | 9 |',
		].join('\n'))
	})

	it('preserves fenced code blocks that contain table-like text', () => {
		const input = [
			'```md',
			'| Name | Score | | --- | --- | | Alice | 8 |',
			'```',
		].join('\n')

		expect(normalizeChatMarkdown(input)).toBe(input)
	})

	it('keeps leading prose and places the repaired table on a new paragraph', () => {
		const input = 'Results: | Name | Score | | --- | --- | | Alice | 8 |'

		expect(normalizeChatMarkdown(input)).toBe([
			'Results:',
			'',
			'| Name | Score |',
			'| --- | --- |',
			'| Alice | 8 |',
		].join('\n'))
	})
})
