import { describe, expect, it } from 'vitest'

import { createDeclarationRuntimeGuard } from '../runtimeGuard/runtimeTypeGuard.js'

const declarationText = `
type Point = { x: number; y: number }
type Item = { id: number; label?: string }
type Child = {
	value: number
	move(point: Point): Point
}
type Root = {
	mode: "light" | "dark"
	items: Item[]
	lookup: Record<string, Item>
	child: Child
	add(name: string, point: Point): Child
	add(name: string, image: { src: string; width: number }): Child
	getAsync(): Promise<Child>
	withCallback(callback: (item: Item, index: number) => string): string
	setTuple(value: [number, string]): void
	setOptional(value?: number): void
	setRest(...values: number[]): void
}
declare global {
	const root: Root
}
export {}
`

function createRoot() {
	return {
		mode: 'light' as const,
		items: [{ id: 1, label: 'one' }],
		lookup: { first: { id: 1 } },
		child: {
			value: 3,
			move(point: { x: number; y: number }) {
				return point
			},
		},
		add(_name: string, _value: unknown) {
			return {
				value: 5,
				move(point: { x: number; y: number }) {
					return point
				},
			}
		},
		async getAsync() {
			return {
				value: 7,
				move(point: { x: number; y: number }) {
					return point
				},
			}
		},
		withCallback(callback: (item: { id: number; label?: string }, index: number) => string) {
			return callback({ id: 2 }, 0)
		},
		setTuple(_value: [number, string]) {},
		setOptional(_value?: number) {},
		setRest(..._values: number[]) {},
	}
}

function guardedRoot() {
	return createDeclarationRuntimeGuard({
		declarationText,
		globalName: 'root',
	}).wrap(createRoot())
}

describe('runtime type guard declaration matrix', () => {
	it('accepts valid overloads and rejects invalid overload arguments', () => {
		const root = guardedRoot()

		expect(root.add('point', { x: 1, y: 2 }).value).toBe(5)
		expect(root.add('image', { src: 'asset.png', width: 320 }).value).toBe(5)
		expect(() => root.add('invalid', { x: 1, width: 2 } as never)).toThrow(
			/Runtime guard rejected call at root\.add\(\)/,
		)
	})

	it('validates argument counts, optional parameters, rest parameters, and tuples', () => {
		const root = guardedRoot()

		expect(() => root.setOptional()).not.toThrow()
		expect(() => root.setOptional(2)).not.toThrow()
		expect(() => root.setOptional('2' as never)).toThrow(/Expected finite number/)
		expect(() => root.setRest(1, 2, 3)).not.toThrow()
		expect(() => root.setRest(1, '2' as never)).toThrow(/Expected finite number/)
		expect(() => root.setTuple([1, 'one'])).not.toThrow()
		expect(() => root.setTuple(['one', 1] as never)).toThrow()
		expect(() => (root.setTuple as (...args: unknown[]) => void)()).toThrow(/Expected 1-1 argument/)
	})

	it('wraps nested properties, records, and array elements', () => {
		const root = guardedRoot()

		expect(root.items[0].id).toBe(1)
		expect(root.lookup.first.id).toBe(1)
		expect(() => (root.items[0] as { missing?: unknown }).missing).toThrow(
			/Available property names: id/,
		)
		expect(() => {
			;(root.items[0] as { missing?: unknown }).missing = true
		}).toThrow(/Available property names: id/)
		expect(() => {
			root.items[0].id = 'bad' as never
		}).toThrow(/Expected finite number/)
		expect(() => {
			root.lookup.second = { id: 'bad' as never }
		}).toThrow(/Expected finite number/)
	})

	it('does not advertise blocked runtime-only keys as usable API properties', () => {
		const root = guardedRoot()
		Object.defineProperty(root.items[0], 'runtimeOnly', {
			value: 'internal',
			configurable: true,
		})

		expect(() => (root.items[0] as { runtimeOnly?: unknown }).runtimeOnly).toThrow(
			/Available property names: id/,
		)
		expect(() => (root.items[0] as { runtimeOnly?: unknown }).runtimeOnly).not.toThrow(
			/Runtime own keys/,
		)
	})

	it('validates property writes and required-property deletion', () => {
		const root = guardedRoot()

		expect(() => {
			root.mode = 'dark'
		}).not.toThrow()
		expect(() => {
			root.mode = 'sepia' as never
		}).toThrow(/Expected one of: "light" \| "dark"/)
		expect(() => {
			delete (root as { mode?: string }).mode
		}).toThrow(/Cannot delete required property/)
		expect(() => {
			delete root.items[0].label
		}).not.toThrow()
	})

	it('wraps method returns and promise results', async () => {
		const root = guardedRoot()
		const child = root.add('point', { x: 1, y: 2 })
		const asyncChild = await root.getAsync()

		expect(child.move({ x: 3, y: 4 })).toEqual({ x: 3, y: 4 })
		expect(asyncChild.value).toBe(7)
		expect(() => child.move({ x: 3, y: '4' as never })).toThrow(/Expected finite number/)
		expect(() => (asyncChild as { missing?: unknown }).missing).toThrow(/Unknown property/)
	})

	it('wraps callback arguments and rejects undeclared reads inside user callbacks', () => {
		const root = guardedRoot()

		expect(root.withCallback((item, index) => `${item.id}:${index}`)).toBe('2:0')
		expect(() => root.withCallback((item) => String(
			(item as typeof item & { missing: unknown }).missing,
		))).toThrow(/withCallback\(\)\.callback.*item\.missing: Unknown property/)
	})

	it('keeps proxy identities stable and supports iteration', () => {
		const root = guardedRoot()

		expect(root.child).toBe(root.child)
		expect([...root.items].map((item) => item.id)).toEqual([1])
	})

	it('reports runtime and declared keys for unknown property reads', () => {
		const root = guardedRoot()

		expect(() => (root.child as typeof root.child & { missing: unknown }).missing).toThrow(
			/Runtime type: Object[\s\S]*Available property names: move, value/,
		)
	})
})
