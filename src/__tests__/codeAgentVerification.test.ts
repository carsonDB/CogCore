import { describe, expect, it } from 'vitest'

import {
	buildCodeAgentVerificationSummary,
	hasCodeAgentVerificationFailure,
	normalizeCodeAgentVerificationDetails,
} from '../agents/codeAgentVerification.js'

describe('CodeAgent verification summaries', () => {
	it('normalizes only supported diagnostic fields', () => {
		expect(normalizeCodeAgentVerificationDetails({
			logs: [{ level: 'log', message: 'ok' }],
			error: '  failed  ',
			errorReport: { message: 'boom' },
			warnings: ['warning'],
			ignored: true,
		})).toEqual({
			logs: [{ level: 'log', message: 'ok' }],
			error: '  failed  ',
			errorReport: { message: 'boom' },
			warnings: ['warning'],
		})
		expect(normalizeCodeAgentVerificationDetails(null)).toEqual({})
		expect(normalizeCodeAgentVerificationDetails('invalid')).toEqual({})
		expect(normalizeCodeAgentVerificationDetails({ error: ' ', warnings: [] })).toEqual({
			logs: undefined,
			error: undefined,
			errorReport: undefined,
			warnings: undefined,
		})
	})

	it('does not report false failures for logs or warnings alone', () => {
		const warningOnly = buildCodeAgentVerificationSummary({
			stage: 'test',
			success: true,
			result: { logs: [], warnings: ['non-fatal'] },
		})

		expect(warningOnly.success).toBe(true)
		expect(hasCodeAgentVerificationFailure(warningOnly)).toBe(false)
		expect(hasCodeAgentVerificationFailure(undefined)).toBe(false)
		expect(hasCodeAgentVerificationFailure({ error: '   ' })).toBe(false)
		expect(hasCodeAgentVerificationFailure({ error: 'failure' })).toBe(true)
		expect(hasCodeAgentVerificationFailure({
			errorReport: {
				name: 'Error',
				message: 'failure',
				phase: 'execute',
				errorFingerprint: 'x',
			},
		})).toBe(true)
	})
})
