import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { buildSchemaCoverageProbe } from '../validation/schemaCoverage.js'
import { parseSchemaWithPosition } from '../validation/validationErrors.js'
import { createSchemaProxy } from '../validation/zodSchemaProxy.js'

describe('schema validation guardrails', () => {
	it('accepts valid nested values and rejects unknown keys with exact positions', () => {
		const schema = z.object({
			items: z.array(z.object({ id: z.number().int() }).strict()),
		}).strict()

		expect(parseSchemaWithPosition(schema, { items: [{ id: 1 }] }, 'input')).toEqual({
			items: [{ id: 1 }],
		})
		expect(() => parseSchemaWithPosition(schema, {
			items: [{ id: 1, extra: true }],
		}, 'input')).toThrow(/input\.items\.0\.extra: Unknown key "extra"/)
	})

	it('validates array mutations, deletion, and nested assignment', () => {
		const schema = z.object({
			items: z.array(z.object({
				id: z.number().int(),
				label: z.string().optional(),
			}).strict()).min(1),
		}).strict()
		const value = createSchemaProxy(schema, { items: [{ id: 1, label: 'one' }] }, 'input')

		expect(() => value.items.push({ id: 2 })).not.toThrow()
		expect(() => value.items.push({ id: 2.5 })).toThrow(/input\.items\.2\.id/)
		expect(() => {
			value.items[0].id = 'bad' as never
		}).toThrow(/input\.items\.0\.id/)
		expect(() => {
			delete value.items[0].id
		}).toThrow(/input\.items\.0\.id/)
		expect(() => {
			delete value.items[0].label
		}).not.toThrow()
	})

	it('covers records, tuples, empty arrays, and boolean branches', async () => {
		const schema = z.object({
			enabled: z.boolean(),
			points: z.array(z.object({ x: z.number() }).strict()),
			labels: z.record(z.string(), z.string()),
			range: z.tuple([z.number(), z.number()]),
		}).strict()

		const positions: string[] = []
		const covered = await buildSchemaCoverageProbe({
			schema,
			input: {
				enabled: false,
				points: [],
				labels: { primary: 'blue' },
				range: [1, 2],
			},
			position: 'state',
			enableBooleans: true,
			materialize: (_schema, position) => {
				positions.push(position)
				return { x: 7 }
			},
		})

		expect(covered).toEqual({
			enabled: true,
			points: [{ x: 7 }],
			labels: { primary: 'blue' },
			range: [1, 2],
		})
		expect(positions).toEqual(['state.points.0'])
	})

	it('checks property-generated valid/invalid inputs without accepting a wrong type', () => {
		const schema = z.object({
			count: z.number().int().min(-100).max(100),
			name: z.string().min(1).max(20),
		}).strict()

		fc.assert(fc.property(
			fc.integer({ min: -100, max: 100 }),
			fc.string({ minLength: 1, maxLength: 20 }),
			(count, name) => {
				const valid = { count, name }
				expect(() => parseSchemaWithPosition(schema, valid, 'generated')).not.toThrow()

				for (const invalid of [
					{ ...valid, count: `${count}` },
					{ ...valid, count: count + 0.5 },
					{ ...valid, extra: true },
				]) {
					expect(() => parseSchemaWithPosition(schema, invalid, 'generated')).toThrow()
				}
			},
		), { numRuns: 250 })
	})
})
