import { describe, expect, it } from 'vitest'

import { addUsageStatsEntry } from '../agents/usageStatsStore.js'

describe('usageStatsStore metadata', () => {
	it('returns metadata-enriched entries even when IndexedDB is unavailable', async () => {
		const entry = await addUsageStatsEntry({
			namespace: 'slide-agent',
			stats: {
				inputTokens: 12,
				outputTokens: 8,
				cached_tokens: 2,
				totalCost: 0.0012,
			},
			messageCount: 4,
			recordedAt: 123,
			executionTimeMs: 2500,
			metadata: {
				provider: 'google',
				model: 'gemini-2.5-flash',
				requestType: 'chat',
			},
		})

		expect(entry).toMatchObject({
			namespace: 'slide-agent',
			recordedAt: 123,
			messageCount: 4,
			executionTimeMs: 2500,
			provider: 'google',
			model: 'gemini-2.5-flash',
			requestType: 'chat',
			inputTokens: 12,
			outputTokens: 8,
			cached_tokens: 2,
			totalCost: 0.0012,
		})
		expect(entry?.id).toContain('google')
		expect(entry?.id).toContain('gemini-2.5-flash')
	})
})
