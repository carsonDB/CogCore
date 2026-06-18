import { describe, expect, it } from 'vitest'
import { Project, ScriptTarget, SyntaxKind } from 'ts-morph'

import type { APIGraphNode } from '../agents/API.js'
import { buildAPIGraph } from '../agents/build_API_graph.mjs'
import { API_GRAPH_NODE_TOKEN_LIMIT, measureGraphNodePayloadTokens } from '../agents/apiGraphNodeSize.js'

describe('buildAPIGraph', () => {
	it('builds a graph from a ts-morph Node and follows type refs', async () => {
		const project = new Project({
			useInMemoryFileSystem: true,
			compilerOptions: {
				target: ScriptTarget.ESNext,
			},
		})

		const sf = project.createSourceFile(
			'demo.ts',
			[
				'/** Demo interface */',
				'export interface A {',
				'  foo: string',
				'}',
				'',
				'export function f(a: A) {',
				'  return a.foo',
				'}',
			].join('\n'),
		)

		const fDecl = sf.getFunctionOrThrow('f')
		const graph = await buildAPIGraph(fDecl, { followTypeReferences: true })

		expect(graph.search({ text: 'f(' }).length).toBeGreaterThan(0)
		expect(graph.search({ text: 'A' }).some((n) => n.kind === 'interface')).toBe(true)
	})

	it('captures JSDoc doc text on public nodes', async () => {
		const project = new Project({
			useInMemoryFileSystem: true,
			compilerOptions: {
				target: ScriptTarget.ESNext,
			},
		})

		const sf = project.createSourceFile(
			'demo_docs.ts',
			[
				'/** Demo interface */',
				'export interface A {',
				'  foo: string',
				'}',
			].join('\n'),
		)

		const aDecl = sf.getInterfaceOrThrow('A')
		const graph = await buildAPIGraph(aDecl, { includeDocs: true })
		const aNode = graph.search({ kind: 'interface' }).find((n) => n.name === 'A')
		expect(aNode?.doc).toBe('Demo interface')
	})

	it('captures JSDoc tags when comment body is empty', async () => {
		const project = new Project({
			useInMemoryFileSystem: true,
			compilerOptions: {
				target: ScriptTarget.ESNext,
			},
		})

		const sf = project.createSourceFile(
			'demo_tags.ts',
			[
				'/**',
				' * @param value Input value',
				' * @returns Processed value',
				' */',
				'export function f(value: string) {',
				'  return value',
				'}',
			].join('\n'),
		)

		const fDecl = sf.getFunctionOrThrow('f')
		const graph = await buildAPIGraph(fDecl, { includeDocs: true })
		const fNode = graph.search({ kind: 'function' }).find((n) => n.name === 'f')
		expect(fNode).toBeDefined()
		expect(fNode?.doc).toContain('@param value Input value')
		expect(fNode?.doc).toContain('@returns Processed value')
	})

	it('preserves optional markers for question-token and defaulted parameters in method signatures', async () => {
		const project = new Project({
			useInMemoryFileSystem: true,
			compilerOptions: {
				target: ScriptTarget.ESNext,
			},
		})

		const sf = project.createSourceFile(
			'demo_optional_params.ts',
			[
				'export class TextParagraph {',
				"  addRun(text = '', index?: number): string {",
				'    return `${text}:${index ?? -1}`',
				'  }',
				'}',
			].join('\n'),
		)

		const paragraphDecl = sf.getClassOrThrow('TextParagraph')
		const graph = await buildAPIGraph(paragraphDecl, { followTypeReferences: true })
		const addRunNode = graph.search({ kind: 'method' }).find((n) => n.name === 'addRun')
		const textParamNode = graph.search({ kind: 'value' }).find((n) => n.name === 'text')
		const indexParamNode = graph.search({ kind: 'value' }).find((n) => n.name === 'index')

		expect(addRunNode?.signature).toBe('addRun(text?: string, index?: number): string')
		expect(textParamNode?.signature).toBe('text?: string')
		expect(indexParamNode?.signature).toBe('index?: number')
	})

	it('excludes private/protected class members when includeNonPublicMembers=false', async () => {
		const project = new Project({
			useInMemoryFileSystem: true,
			compilerOptions: {
				target: ScriptTarget.ESNext,
			},
		})

		const sf = project.createSourceFile(
			'demo_vis.ts',
			[
				'export class C {',
				'  public ok() { return 1 }',
				'  protected hiddenProtected() { return 2 }',
				'  private hiddenPrivate() { return 3 }',
				'  #hiddenHash() { return 4 }',
				'}',
			].join('\n'),
		)

		const cDecl = sf.getClassOrThrow('C')
		const graph = await buildAPIGraph(cDecl, { includeNonPublicMembers: false })
		const methodNames = graph.search({ kind: 'method' }).map((n) => n.name)
		expect(methodNames).toContain('ok')
		expect(methodNames).not.toContain('hiddenProtected')
		expect(methodNames).not.toContain('hiddenPrivate')
		expect(methodNames).not.toContain('#hiddenHash')
	})

	it('auto-disambiguates duplicate names with shortest namespace', async () => {
		const project = new Project({
			useInMemoryFileSystem: true,
			compilerOptions: {
				target: ScriptTarget.ESNext,
			},
		})

		const sf = project.createSourceFile(
			'demo2.ts',
			[
				'export namespace N1 { export function run() { return 1 } }',
				'export namespace N2 { export function run() { return 2 } }',
			].join('\n'),
		)

		const graph = await buildAPIGraph(sf)

		const runs = graph.search({ text: 'run', kind: 'function' })
		expect(runs.length).toBeGreaterThanOrEqual(2)

		const ids = new Set(runs.map((n) => n.id))
		expect(ids.size).toBe(runs.length)

		// Names are display-only and may collide.
		const names = new Set(runs.map((n) => n.name))
		expect(names.size).toBe(1)
	})

	it('includes type-alias references used in accessor annotations', async () => {
		const project = new Project({
			useInMemoryFileSystem: true,
			compilerOptions: {
				target: ScriptTarget.ESNext,
			},
		})

		const sf = project.createSourceFile(
			'demo_accessors.ts',
			[
				"export type Align = 'left' | 'right'",
				'export class C {',
				'  get align(): Align | undefined { return undefined }',
				'  set align(value: Align | undefined) {}',
				'}',
			].join('\n'),
		)

		const cDecl = sf.getClassOrThrow('C')
		const graph = await buildAPIGraph(cDecl, { followTypeReferences: true })
		const json = graph.toJSON() as { nodes: Array<{ id: string; kind: string; children?: Array<{ id: string; relationship: string }> }> }

		const aliasNode = json.nodes.find((n) => n.kind === 'typeAlias' && n.id.endsWith('demo_accessors.ts#Align'))
		expect(aliasNode?.kind).toBe('typeAlias')

		const alignProp = json.nodes.find((n) => n.id.endsWith('demo_accessors.ts#C.align'))
		expect(alignProp?.children?.some((e) => e.relationship === 'type' && e.id.endsWith('demo_accessors.ts#Align'))).toBe(true)
	})

	it('resolves imported type references to their declaration node ids', async () => {
		const project = new Project({
			useInMemoryFileSystem: true,
			compilerOptions: {
				target: ScriptTarget.ESNext,
			},
		})

		project.createSourceFile(
			'/repo/types.ts',
			[
				'export type Box = { width: number }',
			].join('\n'),
		)

		const sf = project.createSourceFile(
			'/repo/consumer.ts',
			[
				"import type { Box } from './types'",
				'export function useBox(value: Box) {',
				'  return value.width',
				'}',
			].join('\n'),
		)
		project.resolveSourceFileDependencies()

		const fn = sf.getFunctionOrThrow('useBox')
		const graph = await buildAPIGraph(fn, { followTypeReferences: true, repoRootAbsPath: '/repo' })
		const json = graph.toJSON() as { nodes: Array<{ id: string; kind: string; children?: Array<{ id: string; relationship: string }> }> }

		const paramNode = json.nodes.find((n) => n.id.endsWith('consumer.ts#useBox.value'))
		expect(paramNode?.children?.some((e) => e.relationship === 'type' && e.id === 'types.ts#Box')).toBe(true)
		expect(json.nodes.some((n) => n.id.includes('consumer.ts#<ImportDeclaration>'))).toBe(false)
	})

	it('splits oversized node docs into continuation nodes', async () => {
		const project = new Project({
			useInMemoryFileSystem: true,
			compilerOptions: {
				target: ScriptTarget.ESNext,
			},
		})

		const sf = project.createSourceFile(
			'demo_large_doc.ts',
			[
				'/**',
				` * ${'token '.repeat(API_GRAPH_NODE_TOKEN_LIMIT * 2)}`,
				' */',
				'export function oversizedDoc() {',
				'  return 1',
				'}',
			].join('\n'),
		)

		const fn = sf.getFunctionOrThrow('oversizedDoc')
		const graph = await buildAPIGraph(fn, { includeDocs: true })
		const json = graph.toJSON() as { nodes: APIGraphNode[] }

		const rootNode = json.nodes.find((node) => node.name === 'oversizedDoc' && node.kind === 'function')
		expect(rootNode?.children?.some((child) => child.id.endsWith('::part1') && child.relationship === 'child')).toBe(true)
		expect(json.nodes.some((node) => node.id.endsWith('::part1'))).toBe(true)
		expect(json.nodes.every((node) => measureGraphNodePayloadTokens(node) <= API_GRAPH_NODE_TOKEN_LIMIT)).toBe(true)
	})

})

