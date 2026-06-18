import { describe, expect, it } from 'vitest'

import { buildRuntimeSchemaPayload } from '../agents/runtimeSchemaUtils.js'

describe('buildRuntimeSchemaPayload', () => {
	it('surfaces nested sections for nullable object schemas', () => {
		const schema = {
			type: 'object',
			properties: {
				state: {
					type: 'object',
					properties: {
						label: {
							description: 'Optional label',
							anyOf: [
								{
									type: 'object',
									required: ['text', 'style'],
									properties: {
										text: { type: 'string' },
										style: {
											type: 'object',
											required: ['color', 'size'],
											properties: {
												color: { type: 'string' },
												size: { type: 'number' },
												family: { type: 'string', default: 'Arial' },
											},
										},
									},
								},
								{ type: 'null' },
							],
						},
					},
				},
			},
		} satisfies Record<string, unknown>

		const payload = buildRuntimeSchemaPayload({
			type: 'shape',
			schema,
			maxSections: 20,
			maxPropertiesPerSection: 20,
		})

		expect(payload.availableSections).toContain('properties.state.label')
		expect(payload.availableSections).toContain('properties.state.label.style')
	})

	it('includes nested properties when requesting a nullable object section', () => {
		const schema = {
			type: 'object',
			properties: {
				state: {
					type: 'object',
					properties: {
						label: {
							anyOf: [
								{
									type: 'object',
									required: ['text', 'style'],
									properties: {
										text: { type: 'string' },
										style: {
											type: 'object',
											required: ['color', 'size'],
											properties: {
												color: { type: 'string' },
												size: { type: 'number' },
												family: { type: 'string', default: 'Arial' },
											},
										},
									},
								},
								{ type: 'null' },
							],
						},
					},
				},
			},
		} satisfies Record<string, unknown>

		const payload = buildRuntimeSchemaPayload({
			type: 'shape',
			schema,
			requestedSections: ['properties.state.label', 'properties.state.label.style'],
			maxSections: 20,
			maxPropertiesPerSection: 20,
		})

		expect(payload.sections).toEqual([
			expect.objectContaining({
				section: 'properties.state.label',
				requiredFields: ['text', 'style'],
				properties: expect.arrayContaining([
					expect.objectContaining({ name: 'text', type: 'string', required: true }),
					expect.objectContaining({ name: 'style', type: 'object', required: true, hasNestedProperties: true }),
				]),
				nestedSections: ['properties.state.label.style'],
			}),
			expect.objectContaining({
				section: 'properties.state.label.style',
				requiredFields: ['color', 'size'],
				properties: expect.arrayContaining([
					expect.objectContaining({ name: 'color', type: 'string', required: true }),
					expect.objectContaining({ name: 'size', type: 'number', required: true }),
					expect.objectContaining({ name: 'family', type: 'string', default: 'Arial' }),
				]),
			}),
		])
	})
})
