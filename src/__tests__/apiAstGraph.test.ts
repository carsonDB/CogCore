import { describe, expect, it } from 'vitest'
import { APIGraph } from '../agents/API.js'


describe('APIGraph', () => {
	it('adds and gets nodes by name', () => {
		const g = new APIGraph({
			nodes: [{ id: 'A', name: 'A', kind: 'namespace' }],
		})
		expect(g.get('A')?.kind).toBe('namespace')
		expect(g.size).toBe(1)
	})

	it('links parent/child via node.children', () => {
		const parentId = 'p'
		const childId = 'c'
		const g = new APIGraph({
			nodes: [
				{ id: parentId, name: 'Parent', kind: 'class', children: [{ id: childId, relationship: 'child' }] },
				{ id: childId, name: 'Child', kind: 'method' },
			],
		})

		expect(g.childrenOf(parentId).map((n) => n.name)).toEqual(['Child'])
		expect(g.parentsOf(childId).map((n) => n.name)).toEqual(['Parent'])
	})

	it('searches by text across name/signature/doc', () => {
		const g = new APIGraph({
			nodes: [
				{ id: '1', name: 'foo', kind: 'function', signature: 'foo(a: number): string' },
				{ id: '2', name: 'bar', kind: 'function', doc: 'performs BAR operation' },
				{ id: '3', name: 'Baz', kind: 'class' },
			],
		})

		expect(g.search({ text: 'bar' }).map((n) => n.name)).toEqual(['bar'])
		expect(g.search({ kind: 'class' }).map((n) => n.name)).toEqual(['Baz'])
	})
})

