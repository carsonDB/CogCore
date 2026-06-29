import { describe, expect, it } from 'vitest'

import { cloneSandboxValue } from '../sandbox/cloneSandboxValue.js'
import { createObjectSurfaceProxy } from '../sandbox/objectSurfaceProxy.js'

describe('cloneSandboxValue', () => {
	it('preserves circular arrays and shared references', () => {
		const shared = { value: 3 }
		const input: unknown[] = [shared, shared]
		input.push(input)

		const cloned = cloneSandboxValue(input)

		expect(cloned).not.toBe(input)
		expect(cloned[0]).toBe(cloned[1])
		expect(cloned[2]).toBe(cloned)
	})

	it('clones maps, sets, regular expressions, errors, typed arrays, and data views', () => {
		const buffer = new ArrayBuffer(8)
		new Uint8Array(buffer).set([1, 2, 3, 4])
		const input = {
			map: new Map([[{ id: 1 }, new Set(['a', 'b'])]]),
			regexp: /test/gi,
			error: Object.assign(new TypeError('bad input'), { stack: 'custom stack' }),
			typed: new Uint8Array(buffer, 1, 3),
			view: new DataView(buffer, 2, 2),
		}

		const cloned = cloneSandboxValue(input)

		expect(cloned.map).not.toBe(input.map)
		expect([...cloned.map.values()][0]).toEqual(new Set(['a', 'b']))
		expect(cloned.regexp).toEqual(/test/gi)
		expect(cloned.error).toMatchObject({ name: 'TypeError', message: 'bad input', stack: 'custom stack' })
		expect([...cloned.typed]).toEqual([2, 3, 4])
		expect(cloned.typed.buffer).not.toBe(buffer)
		expect(cloned.view.getUint8(0)).toBe(3)
	})
})

describe('createObjectSurfaceProxy', () => {
	it('allows built-in array operations while rejecting unknown nested reads', () => {
		const proxied = createObjectSurfaceProxy({
			items: [{ value: 1 }],
		}, 'state')

		expect(proxied.items.map((item) => item.value)).toEqual([1])
		expect(() => (proxied.items[0] as { missing?: number }).missing).toThrow(
			/state\.items\.0\.missing: Unknown property[\s\S]*Available property names: value/,
		)
		expect(() => {
			;(proxied.items[0] as { missing?: number }).missing = 2
		}).toThrow(/state\.items\.0\.missing: Unknown property[\s\S]*Available property names: value/)
	})

	it('returns a stable proxy for circular object graphs', () => {
		const input: { name: string; self?: unknown } = { name: 'root' }
		input.self = input
		const proxied = createObjectSurfaceProxy(input, 'state')

		expect(proxied.self).toBe(proxied)
	})
})
