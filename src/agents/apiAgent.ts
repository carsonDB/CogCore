import { z } from 'zod'

import { type AgentInstructionContext } from './agent.js'
import type { AgentConfig } from './agent.js'
import { WorkerAgent } from './workerAgent.js'
import type { ChatMessage, ToolAIResult } from './chatTypes.js'
import { APIGraph, type APIGraphNode, type APIGraphNodeKind, type APIGraphRelationship } from './API.js'
import { mergeGraphNodes } from './apiGraphMerge.js'
import {
	loadRegisteredApiSpec,
	resolveApiSpecInput,
	type ApiSpecJson,
	type ApiSpecLoader,
} from './apiSpecRegistry.js'
import { parseJsonWithRepair } from './jsonUtils.js'
import { findRelatedItems, tokenizeSearchText, type RelatedSearchResult } from './relatedSearch.js'
import { countEstimatedTokens, truncateTextToTokenLimit } from './tokenUtils.js'

type NamePath = string[]

type ApiNodeRef = {
	namePath: NamePath
	name: string
	kind: APIGraphNodeKind
	signature?: string
}

type ApiResponseMode = 'ref' | 'compact' | 'full'
type ApiSearchPhase = 'exact' | 'fuzzy' | 'semantic'

type ApiNeighborhoodEdge = {
	from: NamePath
	to: NamePath
	relationship: APIGraphRelationship
}

export type ApiAgentMessage = ChatMessage

export type ApiGraphGlobal = {
	name: string
	signature?: string
}

export type ApiAgentExtendGraph = {
	nodes?: APIGraphNode[]
	globals?: ApiGraphGlobal[]
}

type APIGraphJson = {
	nodes: APIGraphNode[]
	entryPoint?: string
	globals?: ApiGraphGlobal[]
}

const MAX_RETURN_API_RESPONSE_RETRIES = 1
const MAX_API_AGENT_MAX_TOOL_CALL_WARNINGS = 1
const DEFAULT_API_SEARCH_LIMIT = 20
const DEFAULT_SEARCH_BRIEF_TOKENS = 40
const DEFAULT_NODE_DOC_TOKENS = 120

function isRecord(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === 'object' && !Array.isArray(v)
}

function normalizeSearchValue(value: string | undefined): string {
	return String(value ?? '').trim().toLowerCase()
}

function readStringProp(obj: Record<string, unknown>, key: string): string | null {
	const v = obj[key]
	return typeof v === 'string' ? v : null
}

function isKind(v: unknown): v is APIGraphNodeKind {
	return (
		v === 'namespace' ||
		v === 'class' ||
		v === 'interface' ||
		v === 'typeAlias' ||
		v === 'enum' ||
		v === 'function' ||
		v === 'method' ||
		v === 'property' ||
		v === 'value' ||
		v === 'unknown'
	)
}

async function loadGraphJson(entryPoint: string, apiSpec?: ApiSpecJson | ApiSpecLoader): Promise<APIGraphJson> {
	const key = String(entryPoint ?? '').trim()
	if (!key) throw new Error('apiAgent: entryPoint is required')
	if (!/^[A-Za-z0-9_-]+$/.test(key)) throw new Error(`apiAgent: invalid entryPoint: ${key}`)
	try {
		const raw = apiSpec
			? await resolveApiSpecInput(apiSpec)
			: await loadRegisteredApiSpec(key)
		if (!isRecord(raw) || !Array.isArray(raw.nodes)) {
			throw new Error('apiAgent: invalid graph json (missing nodes array)')
		}
		return raw as APIGraphJson
	} catch {
		throw new Error(`apiAgent: unknown entryPoint (no graph found): ${key}`)
	}
}

function mergeGlobals(baseGlobals?: ApiGraphGlobal[], extendGlobals?: ApiGraphGlobal[]): ApiGraphGlobal[] | undefined {
	const source = [...(baseGlobals ?? []), ...(extendGlobals ?? [])]
	if (source.length === 0) return undefined
	const merged = new Map<string, ApiGraphGlobal>()
	for (const global of source) {
		const name = String(global?.name ?? '').trim()
		if (!name) continue
		merged.set(name, { name, signature: typeof global?.signature === 'string' ? global.signature : undefined })
	}
	return merged.size ? [...merged.values()] : undefined
}

async function loadApiGraph(entryPoint: string, extendGraph?: ApiAgentExtendGraph, apiSpec?: ApiSpecJson | ApiSpecLoader): Promise<{ graph: APIGraph; entryPoint: string; globals?: ApiGraphGlobal[] }> {
	const json = await loadGraphJson(entryPoint, apiSpec)
	const nodes = mergeGraphNodes(json.nodes, extendGraph?.nodes)
	const globals = mergeGlobals(
		Array.isArray(json.globals) ? json.globals : undefined,
		Array.isArray(extendGraph?.globals) ? extendGraph?.globals : undefined,
	)

	return {
		graph: new APIGraph({ nodes }),
		entryPoint: json.entryPoint ?? entryPoint,
		globals,
	}
}

function formatGlobalsForPrompt(globals?: ApiGraphGlobal[]): string {
	if (!globals || globals.length === 0) return ''
	const lines = globals.map((g) => {
		const name = String(g?.name ?? '').trim()
		if (!name) return ''
		const sig = String(g?.signature ?? '').trim()
		return sig ? `- ${name}: ${sig}` : `- ${name}`
	}).filter(Boolean)
	return lines.length ? lines.join('\n') : ''
}

function buildApiAgentSystemPrompt(args: { globals?: ApiGraphGlobal[] }): string {
	const base = [
		'You are API Agent, a read-only assistant for one API surface.',
		'Use api_search to find a small set of likely API matches.',
		'When several symbols share the same root, prefer one search and then reuse the exact item paths returned by that search instead of launching sibling searches in parallel.',
		'Keep exploration tight. Avoid repeated broad searches when one exact node lookup can answer the question.',
		'Answer from public API only. Do not infer hidden setters or internal implementation details.',
		'Return response should include exact API paths and minimal usage pattern only when they directly answer the question.',
		'If not exists, state that the API item does not exist instead of making up an answer. If unsure, say you are unsure.',
	].filter(Boolean).join('\n')

	const globalsBlock = formatGlobalsForPrompt(args.globals)
	if (!globalsBlock) return base

	return [base, '', 'Globals (top-level variables available in the sandbox):', globalsBlock].join('\n')
}

function formatGraphRootsBrief(graph: APIGraph, maxRoots: number, maxChildrenPerRoot: number): string[] {
	const roots = graph.search({
		predicate: (node) => graph.parentsOf(node.id).length === 0,
		limit: Number.POSITIVE_INFINITY,
	})
		.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
		.slice(0, maxRoots)

	return roots.map((root) => {
		const children = graph.childrenOf(root.id)
			.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
		const preview = children.slice(0, maxChildrenPerRoot).map((child) => `${child.name} (${child.kind})`)
		const suffix = children.length > preview.length ? ', ...' : ''
		return preview.length > 0
			? `- ${root.name} (${root.kind}): ${preview.join(', ')}${suffix}`
			: `- ${root.name} (${root.kind})`
	})
}

function formatGraphOutlineBrief(graph: APIGraph, maxRoots: number, maxChildrenPerRoot: number, maxGrandchildrenPerChild: number): string[] {
	const roots = graph.search({
		predicate: (node) => graph.parentsOf(node.id).length === 0,
		limit: Number.POSITIVE_INFINITY,
	})
		.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
		.slice(0, maxRoots)

	const lines: string[] = []
	for (const root of roots) {
		lines.push(`- ${root.name} (${root.kind})`)
		const children = graph.childrenOf(root.id)
			.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
			.slice(0, maxChildrenPerRoot)
		for (const child of children) {
			const grandchildren = graph.childrenOf(child.id)
				.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
			const preview = grandchildren
				.slice(0, maxGrandchildrenPerChild)
				.map((node) => `${node.name} (${node.kind})`)
			const suffix = grandchildren.length > preview.length ? ', ...' : ''
			lines.push(preview.length > 0
				? `  - ${child.name} (${child.kind}): ${preview.join(', ')}${suffix}`
				: `  - ${child.name} (${child.kind})`)
		}
		if (graph.childrenOf(root.id).length > children.length) {
			lines.push('  - ...')
		}
	}
	return lines
}

function buildApiAgentInitialContextBriefFromLoadedGraph(args: {
	entryPoint: string
	graph: APIGraph
	globals?: ApiGraphGlobal[]
	maxRoots?: number
	maxChildrenPerRoot?: number
	maxGrandchildrenPerChild?: number
}): string {
	const maxRoots = typeof args.maxRoots === 'number' ? Math.max(1, Math.floor(args.maxRoots)) : 5
	const maxChildrenPerRoot = typeof args.maxChildrenPerRoot === 'number' ? Math.max(1, Math.floor(args.maxChildrenPerRoot)) : 4
	const lines = [`Entry point: ${args.entryPoint}`]

	const globalsBlock = formatGlobalsForPrompt(args.globals)
	if (globalsBlock) {
		lines.push('Globals:', globalsBlock)
	}

	const rootsBlock = formatGraphRootsBrief(args.graph, maxRoots, maxChildrenPerRoot)
	if (rootsBlock.length > 0) {
		lines.push('Top-level API roots:', ...rootsBlock)
	}

	return lines.join('\n')
}

export async function buildApiAgentInitialContextBrief(args: {
	entryPoint: string
	extendGraph?: ApiAgentExtendGraph
	maxRoots?: number
	maxChildrenPerRoot?: number
	maxGrandchildrenPerChild?: number
}): Promise<string> {
	const {
		graph,
		entryPoint,
		globals,
	} = await loadApiGraph(args.entryPoint, args.extendGraph)
	return await buildApiAgentInitialContextBriefFromLoadedGraph({
		entryPoint,
		graph,
		globals,
		maxRoots: args.maxRoots,
		maxChildrenPerRoot: args.maxChildrenPerRoot,
		maxGrandchildrenPerChild: args.maxGrandchildrenPerChild,
	})
}

function normalizeNamePath(input: unknown): NamePath | null {
	if (Array.isArray(input)) {
		const parts = input.map((p) => String(p ?? '').trim()).filter(Boolean)
		return parts.length ? parts : null
	}
	if (typeof input === 'string') {
		const raw = input.trim()
		if (!raw) return null
		if (raw.includes('::')) return raw.split('::').map((p) => p.trim()).filter(Boolean)
		if (raw.includes('/')) return raw.split('/').map((p) => p.trim()).filter(Boolean)
		return raw.split('.').map((p) => p.trim()).filter(Boolean)
	}
	return null
}

function namePathKey(path: NamePath): string {
	return path.join('::')
}

function buildNamePath(graph: APIGraph, nodeId: string, memo: Map<string, NamePath>, visiting: Set<string>): NamePath {
	const cached = memo.get(nodeId)
	if (cached) return cached
	const node = graph.get(nodeId)
	if (!node) return []
	if (visiting.has(nodeId)) return [node.name]
	visiting.add(nodeId)
	const parents = graph.parentsOf(nodeId)
	let path: NamePath
	if (!parents.length) {
		path = [node.name]
	} else {
		const parentPaths = parents
			.map((p) => buildNamePath(graph, p.id, memo, visiting))
			.filter((p) => p.length)
		parentPaths.sort((a, b) => a.length - b.length || namePathKey(a).localeCompare(namePathKey(b)))
		path = [...(parentPaths[0] ?? []), node.name]
	}
	visiting.delete(nodeId)
	memo.set(nodeId, path)
	return path
}

function resolveNamePathFromChildren(
	graph: APIGraph,
	path: NamePath,
	start: Readonly<APIGraphNode>,
	index: number,
	visiting: Set<string>
): Readonly<APIGraphNode> | undefined {
	if (start.name !== path[index]) return undefined
	if (index === path.length - 1) return start
	if (visiting.has(start.id)) return undefined
	visiting.add(start.id)
	const children = graph.childrenOf(start.id)
	const nextName = path[index + 1]
	const sorted = [...children].sort((a, b) => a.id.localeCompare(b.id) || a.name.localeCompare(b.name))
	for (const child of sorted) {
		if (child.name !== nextName) continue
		const found = resolveNamePathFromChildren(graph, path, child, index + 1, visiting)
		if (found) {
			visiting.delete(start.id)
			return found
		}
	}
	visiting.delete(start.id)
	return undefined
}

function resolveNamePath(graph: APIGraph, path: NamePath): Readonly<APIGraphNode> | undefined {
	if (!path.length) return undefined
	const firstName = path[0]
	const starts = graph.search({ predicate: (n) => n.name === firstName, limit: Number.POSITIVE_INFINITY })
	const sortedStarts = [...starts].sort((a, b) => a.id.localeCompare(b.id) || a.name.localeCompare(b.name))
	for (const start of sortedStarts) {
		const found = resolveNamePathFromChildren(graph, path, start, 0, new Set())
		if (found) return found
	}
	return undefined
}

function resolveExactPathString(graph: APIGraph, rawPath: string): { node?: Readonly<APIGraphNode>; namePath?: NamePath } {
	const normalizedRaw = String(rawPath ?? '').trim()
	if (!normalizedRaw) return {}
	const memo = new Map<string, NamePath>()
	const nodes = graph.search({ predicate: () => true, limit: Number.POSITIVE_INFINITY })
	for (const node of nodes) {
		const namePath = buildNamePath(graph, node.id, memo, new Set())
		if (!namePath.length) continue
		if (namePath.join('.') === normalizedRaw || namePath.join('::') === normalizedRaw) {
			return { node, namePath }
		}
	}
	return {}
}

function toNodeRef(graph: APIGraph, node: Readonly<APIGraphNode>, memo: Map<string, NamePath>): ApiNodeRef {
	const namePath = [...buildNamePath(graph, node.id, memo, new Set())]
	return {
		namePath,
		name: node.name,
		kind: node.kind,
		signature: node.signature,
	}
}

function canonicalizeNamePath(namePath: NamePath | undefined): string | undefined {
	return Array.isArray(namePath) && namePath.length ? namePath.join('.') : undefined
}

function normalizeResponseMode(input: unknown, fallback: ApiResponseMode = 'compact'): ApiResponseMode {
	return input === 'ref' || input === 'compact' || input === 'full' ? input : fallback
}

function trimDoc(doc: string | undefined, maxTokens: number): { doc?: string; truncated: boolean } {
	const text = String(doc ?? '').trim()
	if (!text) return { truncated: false }
	if (countEstimatedTokens(text) <= maxTokens) return { doc: text, truncated: false }
	return { doc: truncateTextToTokenLimit(text, maxTokens), truncated: true }
}

function sanitizeGraphMeta(value: unknown): unknown {
	if (value === null) return null
	if (value === undefined) return undefined
	if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
	if (Array.isArray(value)) {
		return value
			.map((entry) => sanitizeGraphMeta(entry))
			.filter((entry) => entry !== undefined)
	}
	if (!isRecord(value)) return String(value)
	const out: Record<string, unknown> = {}
	for (const [key, entry] of Object.entries(value)) {
		if (key === 'source' || key === 'sourcePath' || key === 'sourceFile') continue
		const normalized = sanitizeGraphMeta(entry)
		if (normalized !== undefined) out[key] = normalized
	}
	return out
}

function buildConciseNodeItem(args: {
	graph: APIGraph
	node: Readonly<APIGraphNode>
	memo: Map<string, NamePath>
	maxBriefTokens?: number
}): Record<string, unknown> {
	const ref = toNodeRef(args.graph, args.node, args.memo)
	const canonicalPath = canonicalizeNamePath(ref.namePath)
	const brief = trimDoc(args.node.doc, typeof args.maxBriefTokens === 'number' ? args.maxBriefTokens : DEFAULT_SEARCH_BRIEF_TOKENS).doc
	return {
		path: canonicalPath,
		canonicalPath,
		kind: ref.kind,
		brief,
	}
}

function collectReferencedTypes(args: {
	graph: APIGraph
	node: Readonly<APIGraphNode>
	memo: Map<string, NamePath>
	maxItems?: number
}): Record<string, unknown>[] {
	const limit = typeof args.maxItems === 'number' ? Math.max(1, args.maxItems) : 8
	const seen = new Set<string>()
	const refs: Record<string, unknown>[] = []
	for (const edge of args.graph.childEdgesOf(args.node.id)) {
		if (edge.relationship !== 'type' && edge.relationship !== 'param' && edge.relationship !== 'value') continue
		const target = args.graph.get(edge.id)
		if (!target) continue
		const ref = toNodeRef(args.graph, target, args.memo)
		const canonicalPath = canonicalizeNamePath(ref.namePath)
		if (!canonicalPath || seen.has(`${edge.relationship}:${canonicalPath}`)) continue
		seen.add(`${edge.relationship}:${canonicalPath}`)
		const entry: Record<string, unknown> = {
			path: canonicalPath,
			canonicalPath,
			relationship: edge.relationship,
			kind: ref.kind,
		}
		if (ref.signature) entry.signature = ref.signature
		refs.push(entry)
		if (refs.length >= limit) break
	}
	return refs
}

function collectReferencedTypeDetails(args: {
	graph: APIGraph
	node: Readonly<APIGraphNode>
	memo: Map<string, NamePath>
	maxItems?: number
}): Record<string, unknown>[] {
	const limit = typeof args.maxItems === 'number' ? Math.max(1, args.maxItems) : 8
	const details: Record<string, unknown>[] = []
	const seen = new Set<string>()
	const candidateEdges = args.graph.childEdgesOf(args.node.id)
		.filter((edge) => edge.relationship === 'type' || edge.relationship === 'param' || edge.relationship === 'value')

	for (const edge of candidateEdges) {
		const target = args.graph.get(edge.id)
		if (!target || seen.has(target.id)) continue
		if (!(target.kind === 'typeAlias' || target.kind === 'interface' || target.kind === 'enum')) continue
		seen.add(target.id)
		const ref = toNodeRef(args.graph, target, args.memo)
		const canonicalPath = canonicalizeNamePath(ref.namePath)
		const entry: Record<string, unknown> = {
			path: canonicalPath,
			canonicalPath,
			kind: ref.kind,
			signature: ref.signature,
			relationship: edge.relationship,
		}
		const trimmed = trimDoc(target.doc, 80)
		if (trimmed.doc) entry.doc = trimmed.doc
		const children = args.graph.childrenOf(target.id)
			.slice(0, 12)
			.map((child) => {
				const childRef = toNodeRef(args.graph, child, args.memo)
				const childPayload: Record<string, unknown> = {
					path: canonicalizeNamePath(childRef.namePath),
					kind: childRef.kind,
				}
				if (childRef.signature) childPayload.signature = childRef.signature
				return childPayload
			})
		if (children.length > 0) entry.children = children
		details.push(entry)
		if (details.length >= limit) break
	}
	return details
}

function buildPublicPathFallbacks(args: {
	graph: APIGraph
	requested: string | NamePath
	memo: Map<string, NamePath>
	maxItems?: number
}): Record<string, unknown>[] {
	const requestedLabel = toRequestedLabel(args.requested)
	const requestedText = requestedLabel.replace(/::/g, '.').trim().toLowerCase()
	if (!requestedText) return []
	const maxItems = typeof args.maxItems === 'number' ? Math.max(1, args.maxItems) : 5
	const scored = args.graph.search({ predicate: () => true, limit: Number.POSITIVE_INFINITY })
		.map((node) => {
			const ref = toNodeRef(args.graph, node, args.memo)
			const canonicalPath = canonicalizeNamePath(ref.namePath)
			if (!canonicalPath) return undefined
			const pathLower = canonicalPath.toLowerCase()
			const nameLower = ref.name.toLowerCase()
			let score = Number.POSITIVE_INFINITY
			if (pathLower === requestedText) score = 0
			else if (pathLower.endsWith(`.${requestedText}`) || requestedText.endsWith(`.${nameLower}`)) score = 1
			else if (pathLower.includes(requestedText) || requestedText.includes(pathLower)) score = 2
			else if (nameLower && requestedText.includes(nameLower)) score = 3
			else if (nameLower && pathLower.includes(nameLower)) score = 4
			if (!Number.isFinite(score)) return undefined
			return {
				score,
				path: canonicalPath,
				kind: ref.kind,
				signature: ref.signature,
			}
		})
		.filter((entry): entry is { score: number; path: string; kind: APIGraphNodeKind; signature: string | undefined } => entry !== undefined)
		.sort((a, b) => a.score - b.score || a.path.localeCompare(b.path))

	const out: Record<string, unknown>[] = []
	const seen = new Set<string>()
	for (const entry of scored) {
		if (seen.has(entry.path)) continue
		seen.add(entry.path)
		out.push({
			path: entry.path,
			canonicalPath: entry.path,
			kind: entry.kind,
			signature: entry.signature,
		})
		if (out.length >= maxItems) break
	}
	return out
}

function buildNodeDetailPayload(args: {
	graph: APIGraph
	node: Readonly<APIGraphNode>
	memo: Map<string, NamePath>
	maxDocTokens?: number
}): Record<string, unknown> {
	const base = toNodeRef(args.graph, args.node, args.memo)
	const canonicalPath = canonicalizeNamePath(base.namePath)
	const payload: Record<string, unknown> = {
		path: canonicalPath,
		canonicalPath,
		namePath: base.namePath,
		name: base.name,
		kind: base.kind,
		signature: base.signature,
	}
	const trimmed = trimDoc(args.node.doc, typeof args.maxDocTokens === 'number' ? args.maxDocTokens : DEFAULT_NODE_DOC_TOKENS)
	if (trimmed.doc) payload.doc = trimmed.doc
	if (trimmed.truncated) payload.docTruncated = true
	const meta = sanitizeGraphMeta(args.node.meta)
	if (isRecord(meta) && Object.keys(meta).length > 0) {
		payload.meta = meta
	}
	const children = args.graph.childrenOf(args.node.id).map((child) => buildConciseNodeItem({
		graph: args.graph,
		node: child,
		memo: args.memo,
	}))
	if (children.length > 0) payload.children = children
	const referencedTypes = collectReferencedTypes({
		graph: args.graph,
		node: args.node,
		memo: args.memo,
	})
	if (referencedTypes.length > 0) payload.referencedTypes = referencedTypes
	const referencedTypeDetails = collectReferencedTypeDetails({
		graph: args.graph,
		node: args.node,
		memo: args.memo,
	})
	if (referencedTypeDetails.length > 0) payload.referencedTypeDetails = referencedTypeDetails
	return payload
}

function resolveNodeInput(graph: APIGraph, input: unknown, nodeFormat?: 'namePath' | 'id'): { requested: string | NamePath; node?: Readonly<APIGraphNode>; namePath?: NamePath } {
	if (nodeFormat === 'id') {
		const id = String(input ?? '').trim()
		return { requested: id, node: id ? graph.get(id) : undefined }
	}
	const raw = String(input ?? '').trim()
	const exactMatch = raw ? resolveExactPathString(graph, raw) : {}
	if (exactMatch.node) {
		return {
			requested: raw,
			namePath: exactMatch.namePath,
			node: exactMatch.node,
		}
	}
	const namePath = normalizeNamePath(input)
	const resolvedByNamePath = namePath ? resolveNamePath(graph, namePath) : undefined
	if (resolvedByNamePath || nodeFormat === 'namePath') {
		return {
			requested: namePath ?? raw,
			namePath: namePath ?? undefined,
			node: resolvedByNamePath,
		}
	}
	return {
		requested: namePath ?? raw,
		namePath: namePath ?? undefined,
		node: undefined,
	}
}

function toRequestedLabel(requested: string | NamePath): string {
	return Array.isArray(requested) ? requested.join('::') : String(requested ?? '')
}

function collectNeighborhood(args: {
	graph: APIGraph
	startIds: string[]
	depth: number
	directions: Array<'parents' | 'children'>
	kindFilter?: APIGraphNodeKind[]
	maxNodes: number
}): { nodes: Readonly<APIGraphNode>[]; edges: ApiNeighborhoodEdge[]; truncated: boolean } {
	const visited = new Set<string>()
	const edges = new Map<string, ApiNeighborhoodEdge>()
	const queue: Array<{ id: string; depth: number }> = []
	for (const startId of args.startIds) {
		if (!startId) continue
		queue.push({ id: startId, depth: 0 })
	}

	while (queue.length) {
		const current = queue.shift()!
		if (visited.has(current.id)) continue
		const node = args.graph.get(current.id)
		if (!node) continue
		visited.add(current.id)
		if (visited.size >= args.maxNodes) {
			return {
				nodes: [...visited].map((id) => args.graph.mustGet(id)),
				edges: [...edges.values()],
				truncated: queue.length > 0,
			}
		}
		if (current.depth >= args.depth) continue

		if (args.directions.includes('children')) {
			for (const edge of args.graph.childEdgesOf(current.id)) {
				const child = args.graph.get(edge.id)
				if (!child) continue
				if (args.kindFilter && !args.kindFilter.includes(child.kind)) continue
				edges.set(`${current.id}:${child.id}:${edge.relationship}`, {
					from: buildNamePath(args.graph, current.id, new Map(), new Set()),
					to: buildNamePath(args.graph, child.id, new Map(), new Set()),
					relationship: edge.relationship,
				})
				queue.push({ id: child.id, depth: current.depth + 1 })
			}
		}

		if (args.directions.includes('parents')) {
			for (const parent of args.graph.parentsOf(current.id)) {
				if (args.kindFilter && !args.kindFilter.includes(parent.kind)) continue
				const parentEdge = args.graph.childEdgesOf(parent.id).find((edge) => edge.id === current.id)
				edges.set(`${parent.id}:${current.id}:${parentEdge?.relationship ?? 'child'}`, {
					from: buildNamePath(args.graph, parent.id, new Map(), new Set()),
					to: buildNamePath(args.graph, current.id, new Map(), new Set()),
					relationship: parentEdge?.relationship ?? 'child',
				})
				queue.push({ id: parent.id, depth: current.depth + 1 })
			}
		}
	}

	return {
		nodes: [...visited].map((id) => args.graph.mustGet(id)),
		edges: [...edges.values()],
		truncated: false,
	}
}

function choosePreferredParent(graph: APIGraph, nodeId: string, memo: Map<string, NamePath>): Readonly<APIGraphNode> | undefined {
	const parents = graph.parentsOf(nodeId)
	if (!parents.length) return undefined
	return [...parents].sort((a, b) => {
		const pathA = buildNamePath(graph, a.id, memo, new Set())
		const pathB = buildNamePath(graph, b.id, memo, new Set())
		return pathA.length - pathB.length || namePathKey(pathA).localeCompare(namePathKey(pathB))
	})[0]
}

function buildPreferredPathToRoot(graph: APIGraph, nodeId: string, memo: Map<string, NamePath>): Readonly<APIGraphNode>[] {
	const path: Readonly<APIGraphNode>[] = []
	const visited = new Set<string>()
	let cursor = graph.get(nodeId)
	while (cursor && !visited.has(cursor.id)) {
		visited.add(cursor.id)
		path.push(cursor)
		cursor = choosePreferredParent(graph, cursor.id, memo)
	}
	return path.reverse()
}

function matchGlobalsToRoot(globals: ApiGraphGlobal[] | undefined, rootNode: Readonly<APIGraphNode> | undefined): ApiGraphGlobal[] {
	if (!globals?.length || !rootNode) return []
	return globals.filter((global) => {
		const name = String(global.name ?? '').trim()
		const signature = String(global.signature ?? '').trim()
		return name === rootNode.name || signature === rootNode.name || signature.includes(rootNode.name)
	})
}

function scoreNodeForQuery(node: Readonly<APIGraphNode>, qLower: string): number {
	if (!qLower) return 100
	const name = node.name.toLowerCase()
	if (name === qLower) return 0
	if (name.endsWith('.' + qLower)) return 1
	if (name.startsWith(qLower)) return 2
	if (name.includes(qLower)) return 3
	const sig = (node.signature ?? '').toLowerCase()
	if (sig.startsWith(qLower) || sig.includes(qLower)) return 4
	return 10
}

function buildFuzzySearchText(node: Readonly<APIGraphNode>): string {
	const tokens = new Set<string>()
	for (const value of [node.name, node.signature, node.doc]) {
		for (const token of tokenizeSearchText(value)) tokens.add(token)
	}
	return [...tokens].join(' ')
}

function buildStaticSearchHit(args: {
	graph: APIGraph
	node: Readonly<APIGraphNode>
	memo: Map<string, NamePath>
}): Record<string, unknown> {
	const item = buildConciseNodeItem({
		graph: args.graph,
		node: args.node,
		memo: args.memo,
	})
	const ref = toNodeRef(args.graph, args.node, args.memo)
	if (ref.namePath.length > 0) item.namePath = ref.namePath
	return item
}

function sanitizeJsonValue(value: unknown): unknown {
	if (value === null) return null
	if (value === undefined) return undefined
	if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
	if (Array.isArray(value)) {
		return value
			.map((entry) => sanitizeJsonValue(entry))
			.filter((entry) => entry !== undefined)
	}
	if (isRecord(value)) {
		const out: Record<string, unknown> = {}
		for (const [key, entry] of Object.entries(value)) {
			const normalized = sanitizeJsonValue(entry)
			if (normalized !== undefined) out[key] = normalized
		}
		return out
	}
	return String(value)
}

function stringifyApiResponse(response: Record<string, unknown>): string {
	return JSON.stringify(response, null, 2)
}

const apiAgentReturnSchema = z.string().trim().min(1, 'API response string is required')

type ApiAgentReturnValue = z.infer<typeof apiAgentReturnSchema>

export class ApiAgent extends WorkerAgent {
	readonly entryPoint: string
	readonly graph: APIGraph
	readonly globals?: ApiGraphGlobal[]
	#maxToolCallingWarningCount = 0
	#initialContextBriefPromise?: Promise<string | undefined>
	#lastInstruction = ''

	static async create(args: { entryPoint: string; extendGraph?: ApiAgentExtendGraph; apiSpec?: ApiSpecJson | ApiSpecLoader } & Pick<AgentConfig, 'cog' | 'session' | 'llm'>) {
		const { graph, globals, entryPoint: graphEntryPoint } = await loadApiGraph(args.entryPoint, args.extendGraph, args.apiSpec)
		return new ApiAgent({
			entryPoint: graphEntryPoint,
			graph,
			globals,
			systemPrompt: buildApiAgentSystemPrompt({ globals }),
			cog: args.cog,
			session: args.session,
			llm: args.llm,
		})
	}

	private constructor(args: { entryPoint: string; graph: APIGraph; globals?: ApiGraphGlobal[]; systemPrompt?: string } & Pick<AgentConfig, 'cog' | 'session' | 'llm'>) {
		const entryPoint = String(args.entryPoint ?? '').trim()
		if (!entryPoint) throw new Error('ApiAgent: entryPoint is required')
		const systemPrompt = args.systemPrompt ?? buildApiAgentSystemPrompt({})

		super({
			llm: args.llm ?? args.cog?.llm('text'),
			cog: args.cog,
			session: args.session,
			systemPrompt,
			media: false,
			debug: true,
			skills: {
				agentType: 'api-agent',
				entryPoint,
				evidenceKind: 'successful-api-answer',
				preloadInitialContext: true,
				isSuccess: (response) => typeof response === 'string' && response.trim().length > 0,
			},
		})
		this.onReturn({
			parameters: apiAgentReturnSchema,
			callback: (response) => ({
				accepted: true,
				forUser: 'API response finalized.',
				forAI: { ok: true, kind: 'return', response },
			}),
		})
		this.entryPoint = entryPoint
		this.graph = args.graph
		this.globals = args.globals
		this.llm.setMaxToolCallingHandler((update) => {
			if (this.#maxToolCallingWarningCount < MAX_API_AGENT_MAX_TOOL_CALL_WARNINGS) {
				this.#maxToolCallingWarningCount += 1
				this.#appendWarningMessage(
					this.#buildMaxToolCallingWarning(update),
					{
						type: 'warning',
						kind: 'max-tool-calls',
						entryPoint: this.entryPoint,
						currentStepLimit: update.currentStepLimit,
						nextStepLimit: update.nextStepLimit,
						warningIndex: this.#maxToolCallingWarningCount,
						warningLimit: MAX_API_AGENT_MAX_TOOL_CALL_WARNINGS,
					},
				)
				if (this.debugEnabled) console.warn('[ApiAgent] Tool-call limit reached; injected warning turn before forcing fallback.', {
					entryPoint: this.entryPoint,
					currentStepLimit: update.currentStepLimit,
					nextStepLimit: update.nextStepLimit,
					warningIndex: this.#maxToolCallingWarningCount,
				})
				return true
			}
			if (this.debugEnabled) console.error('[ApiAgent] Exceeded maximum tool-call steps', {
				entryPoint: this.entryPoint,
				currentStepLimit: update.currentStepLimit,
				nextStepLimit: update.nextStepLimit,
				messageCount: this.messages.length,
				lastMessages: this.messages.slice(-6).map((message) => ({
					role: message.role,
					content: message.role === 'assistant'
						? String(message.content ?? '').slice(0, 400)
						: message.role === 'user'
							? String(message.instruction ?? '').slice(0, 400)
							: String(message.forUser ?? '').slice(0, 400),
				})),
			})
			return false
		})
			registerApiAgentTools(this, { entryPoint, graph: this.graph, globals: args.globals })
	}

		#appendWarningMessage(instruction: string, forAI: Record<string, unknown>): void {
			const text = String(instruction ?? '').trim()
			if (!text) return
			this.setMessages([
				...this.messages,
				{
					role: 'user',
					instruction: text,
					status: {
						forAI: forAI as ToolAIResult,
						forUser: [text],
					},
				},
			], { syncLLM: true })
		}

		#buildMissingReturnApiResponseReminder(retryCount: number): string {
			return [
				`Warning ${retryCount}/${MAX_RETURN_API_RESPONSE_RETRIES}: return has not been called yet.`,
				'You must either call return now with the best partial or final answer in whatever format is most useful, or continue with the minimum extra lookup needed and then call return.',
				'Do not end with plain assistant text alone.',
			].join('\n')
		}

		#buildMaxToolCallingWarning(update: { currentStepLimit: number; nextStepLimit: number }): string {
			return [
				`Warning 1/${MAX_API_AGENT_MAX_TOOL_CALL_WARNINGS}: the API Agent reached the tool-call limit at ${update.currentStepLimit}.`,
				`You may continue, but use at most the minimum extra lookup needed before ${update.nextStepLimit}.`,
				'If you already have enough information, call return now with the best partial or final answer.',
			].join('\n')
		}

		isAbortError(error: unknown): boolean {
			return error instanceof Error && error.name === 'AbortError'
		}

	#getReturnedResponse(): ApiAgentReturnValue | undefined {
		const returned = this.getReturnedValue<unknown>()
		const parsed = apiAgentReturnSchema.safeParse(returned)
		return parsed.success ? parsed.data : undefined
	}

	async #getInitialContextBrief(): Promise<string | undefined> {
		if (!this.#initialContextBriefPromise) {
			this.#initialContextBriefPromise = Promise.resolve(buildApiAgentInitialContextBriefFromLoadedGraph({
				entryPoint: this.entryPoint,
				graph: this.graph,
				globals: this.globals,
			})).catch((error) => {
				if (this.debugEnabled) console.warn('[ApiAgent] Failed to build initial context brief.', {
					entryPoint: this.entryPoint,
					error,
				})
				return undefined
			})
		}
		return await this.#initialContextBriefPromise
	}

	protected override async buildInitialInstructionContext(instruction: string): Promise<string | undefined> {
		const parts = [
			await this.#getInitialContextBrief(),
			await super.buildInitialInstructionContext(instruction),
		].filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
		return parts.join('\n\n') || undefined
	}

	protected override getSkillOperationMode() {
		return 'other' as const
	}

	override async sendInstruction(instruction: string, context?: string | AgentInstructionContext) {
			this.#maxToolCallingWarningCount = 0
		try {
				this.#lastInstruction = String(instruction ?? '').trim()
				let result = await super.sendInstruction(instruction, context)
				let reminderCount = 0
				while (this.#getReturnedResponse() === undefined && reminderCount < MAX_RETURN_API_RESPONSE_RETRIES) {
					reminderCount += 1
					result = await super.sendInstruction(this.#buildMissingReturnApiResponseReminder(reminderCount))
				}
			const returnedResponse = this.#getReturnedResponse()
			if (returnedResponse !== undefined) {
				return {
					...result,
					resultText: returnedResponse,
				}
			}
			throw new Error(`ApiAgent.sendInstruction: return was not called before the run stopped for ${this.entryPoint}.`)
		} catch (error) {
			const returnedResponse = this.#getReturnedResponse()
			if (returnedResponse !== undefined && this.isAbortError(error)) {
				return {
					resultText: returnedResponse,
					usage: { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 },
					info: undefined,
				}
			}
			const message = error instanceof Error ? error.message : String(error ?? '')
			if (!message.includes('Exceeded maximum tool-call steps')) throw error
			throw new Error(`ApiAgent.sendInstruction: exceeded maximum tool-call steps before return for ${this.entryPoint}.`)
		}
	}
}

function registerApiAgentTools(agent: ApiAgent, args: { entryPoint: string; graph: APIGraph; globals?: ApiGraphGlobal[] }): void {
	const entryPoint = String(args.entryPoint ?? '').trim()
	if (!entryPoint) throw new Error('createApiAgentTools: entryPoint is required')

	const readCallId = (toolArgs: unknown): string | undefined => (isRecord(toolArgs) ? readStringProp(toolArgs, 'call_id') ?? undefined : undefined)

	const toolOk = (forUser: string, forAI: unknown, toolCallId?: string): ApiAgentMessage => ({
		role: 'tool',
		toolCallId,
		forUser,
		forAI: forAI as ToolAIResult,
	})

	const runSearchPhase = async <T>(args: {
		phase: ApiSearchPhase
		search: (phase: ApiSearchPhase) => Promise<{ matches: T[] }>
	}): Promise<{ phase: ApiSearchPhase; matches: T[] } | undefined> => {
		const result = await args.search(args.phase)
		return result.matches.length > 0 ? { phase: args.phase, matches: result.matches } : undefined
	}

	const searchGraphMatches = async (args: {
		graph: APIGraph
		query: string
		limit: number
		kinds?: APIGraphNodeKind[]
		phase: ApiSearchPhase
	}): Promise<RelatedSearchResult<Readonly<APIGraphNode>>> => {
		const nodeCandidates = args.graph.search({
			kind: args.kinds,
			limit: Number.POSITIVE_INFINITY,
		})
		if (args.phase === 'exact') {
			const normalizedQuery = normalizeSearchValue(args.query)
			const exactMatches = nodeCandidates
				.filter((node) => {
					const namePath = buildNamePath(args.graph, node.id, new Map(), new Set())
					return [node.name, node.signature ?? '', namePath.join('.'), namePath.join('::')]
						.some((term) => normalizeSearchValue(term) === normalizedQuery)
				})
				.slice(0, args.limit)
			return {
				strategy: exactMatches.length ? 'exact' : 'none',
				matches: exactMatches,
			}
		}
		return findRelatedItems({
			query: args.query,
			limit: args.limit,
			allowSemantic: args.phase === 'semantic',
			cog: agent.cog,
			candidates: nodeCandidates.map((node) => {
				const namePath = buildNamePath(args.graph, node.id, new Map(), new Set())
				return {
					item: node,
					key: node.id,
					exactTerms: [node.name, node.signature ?? '', namePath.join('.'), namePath.join('::')].filter(Boolean),
					fuzzyText: buildFuzzySearchText(node) + (namePath.length ? ` ${namePath.join(' ')}` : ''),
					semanticText: args.phase === 'semantic'
						? [
							`Name path: ${namePath.join('.')}`,
							`Name: ${node.name}`,
							node.signature ? `Signature: ${node.signature}` : '',
							node.doc ? `Docs: ${node.doc}` : '',
							node.kind ? `Kind: ${node.kind}` : '',
						].filter(Boolean).join('\n')
						: undefined,
				}
			}),
		})
	}

	const resolveGraphForArgs = (toolArgs: unknown): { entryPoint: string; graph: APIGraph } | ApiAgentMessage => {
		const callId = readCallId(toolArgs)
		if (!args.graph) {
			return toolOk('Graph not available', { ok: false, entryPoint, message: 'Graph not available' }, callId)
		}
		return { entryPoint, graph: args.graph }
	}

	agent.addTool({
		name: 'api_search',
		description: 'Search the API and return a short list of likely exact paths.',
		parameters: z.object({
			query: z.string().min(1, 'query is required'),
		}).strict(),
		callback: async (toolArgs) => {
			const callId = readCallId(toolArgs)
			const resolved = resolveGraphForArgs(toolArgs)
			if ('role' in resolved) return resolved
			const { entryPoint, graph } = resolved
			const rec: Record<string, unknown> = isRecord(toolArgs) ? toolArgs : {}
			const query = String(rec.query ?? '').trim()
			const memo = new Map<string, NamePath>()

			const exactResult = await runSearchPhase({
				phase: 'exact',
				search: (phase) => searchGraphMatches({
					query,
					limit: DEFAULT_API_SEARCH_LIMIT,
					phase,
					graph,
				}),
			})
			const fuzzyResult = exactResult ? undefined : await runSearchPhase({
				phase: 'fuzzy',
				search: (phase) => searchGraphMatches({
					query,
					limit: DEFAULT_API_SEARCH_LIMIT,
					phase,
					graph,
				}),
			})
			const semanticResult = exactResult || fuzzyResult ? undefined : await runSearchPhase({
				phase: 'semantic',
				search: (phase) => searchGraphMatches({
					query,
					limit: DEFAULT_API_SEARCH_LIMIT,
					phase,
					graph,
				}),
			})
			const result = exactResult ?? fuzzyResult ?? semanticResult
			if (result) {
				const items = [...result.matches]
					.sort((a, b) => {
						const sa = scoreNodeForQuery(a, query.toLowerCase())
						const sb = scoreNodeForQuery(b, query.toLowerCase())
						if (sa !== sb) return sa - sb
						return a.name.localeCompare(b.name)
					})
					.slice(0, DEFAULT_API_SEARCH_LIMIT)
					.map((node) => buildStaticSearchHit({ graph, node, memo }))
				return toolOk(
					`API search returned ${items.length} match${items.length === 1 ? '' : 'es'}.`,
					{
						ok: true,
						entryPoint,
						query,
						items,
						suggestion: {
							tool: 'api_get_nodes',
							note: 'Choose one or more exact paths from items, then load full details.',
						},
					},
					callId,
				)
			}

			return toolOk(
				'No API matches found.',
				{
					ok: true,
					entryPoint,
					query,
					items: [],
				},
				callId,
			)
		},
	})

	agent.addTool({
		name: 'api_get_nodes',
		description: 'Load full details for one or more exact API paths.',
		parameters: z.object({
			nodes: z.array(z.union([z.array(z.string().min(1)).min(1), z.string().min(1)])).min(1).max(50),
		}).strict(),
		callback: async (toolArgs) => {
			const callId = readCallId(toolArgs)
			const resolved = resolveGraphForArgs(toolArgs)
			if ('role' in resolved) return resolved
			const { entryPoint, graph } = resolved
			const rec: Record<string, unknown> = isRecord(toolArgs) ? toolArgs : {}
			const requestedNodes = Array.isArray(rec.nodes) ? rec.nodes : []
			if (!requestedNodes.length) return toolOk('Invalid nodes', { ok: false, entryPoint, message: 'Invalid nodes' }, callId)

			const memo = new Map<string, NamePath>()
			const nodes: Record<string, unknown>[] = []
			const missing: string[] = []
			const fallback: Record<string, unknown>[] = []
			const seen = new Set<string>()

			for (const requestedNode of requestedNodes) {
				const resolvedNode = resolveNodeInput(graph, requestedNode, 'namePath')
				const key = toRequestedLabel(resolvedNode.requested)
				if (seen.has(key)) continue
				seen.add(key)

				if (!resolvedNode.node) {
					missing.push(key)
					fallback.push({
						requested: key,
						candidates: buildPublicPathFallbacks({
							graph,
							requested: resolvedNode.requested,
							memo,
						}),
					})
					continue
				}

				nodes.push(buildNodeDetailPayload({
					graph,
					node: resolvedNode.node,
					memo,
				}))
			}

			return toolOk(`Loaded ${nodes.length} node(s)${missing.length ? `, ${missing.length} missing` : ''}`, {
				ok: true,
				entryPoint,
				nodes,
				missing,
				fallback: fallback.filter((entry) => Array.isArray(entry.candidates) && entry.candidates.length > 0),
			}, callId)
		},
	})

	agent.addTool({
		name: 'api_get_neighborhood',
		description: 'Load nearby API entries around one or more exact API paths.',
		parameters: z.object({
			nodes: z.array(z.union([z.array(z.string().min(1)).min(1), z.string().min(1)])).min(1).max(20),
			depth: z.number().int().min(1).optional(),
			directions: z.array(z.enum(['parents', 'children'])).min(1).optional(),
		}).strict(),
		callback: async (toolArgs) => {
			const callId = readCallId(toolArgs)
			const resolved = resolveGraphForArgs(toolArgs)
			if ('role' in resolved) return resolved
			const { entryPoint, graph } = resolved
			const rec: Record<string, unknown> = isRecord(toolArgs) ? toolArgs : {}
			const requestedNodes = Array.isArray(rec.nodes) ? rec.nodes : []
			if (!requestedNodes.length) return toolOk('Invalid nodes', { ok: false, entryPoint, message: 'Invalid nodes' }, callId)
			const depth = Math.max(1, typeof rec.depth === 'number' ? rec.depth : 1)
			const directions: Array<'parents' | 'children'> = Array.isArray(rec.directions) && rec.directions.length
				? rec.directions.filter((value): value is 'parents' | 'children' => value === 'parents' || value === 'children')
				: ['parents', 'children']
			const maxNodes = 50

			const resolvedStarts = requestedNodes.map((requestedNode) => resolveNodeInput(graph, requestedNode, 'namePath'))
			const startIds = resolvedStarts.filter((entry) => entry.node).map((entry) => entry.node!.id)
			const missing = resolvedStarts.filter((entry) => !entry.node).map((entry) => toRequestedLabel(entry.requested))
			if (!startIds.length) return toolOk('No start nodes found', { ok: false, entryPoint, missing, message: 'No start nodes found' }, callId)

			const neighborhood = collectNeighborhood({
				graph,
				startIds,
				depth,
				directions,
				maxNodes,
			})
			const memo = new Map<string, NamePath>()
			const nodes = neighborhood.nodes.map((node) => buildConciseNodeItem({ graph, node, memo }))
			return toolOk(`Neighborhood returned ${nodes.length} node(s)`, {
				ok: true,
				entryPoint,
				nodes,
				edges: neighborhood.edges,
				missing,
				truncated: neighborhood.truncated,
			}, callId)
		},
	})

	agent.addTool({
		name: 'api_trace_from_globals',
		description: 'Return the preferred path from globals or root nodes to a target API node.',
		parameters: z.object({
			node: z.union([z.array(z.string().min(1)).min(1), z.string().min(1)]),
			nodeFormat: z.enum(['namePath', 'id']).optional(),
		}),
		callback: async (toolArgs) => {
			const callId = readCallId(toolArgs)
			const resolved = resolveGraphForArgs(toolArgs)
			if ('role' in resolved) return resolved
			const { entryPoint, graph } = resolved
			const rec: Record<string, unknown> = isRecord(toolArgs) ? toolArgs : {}
			const nodeFormat = rec.nodeFormat === 'id' || rec.nodeFormat === 'namePath' ? rec.nodeFormat : undefined
			const target = resolveNodeInput(graph, rec.node, nodeFormat)
			if (!target.node) return toolOk('Node not found', { ok: false, entryPoint, requested: target.requested, message: 'Node not found' }, callId)

			const memo = new Map<string, NamePath>()
			const pathNodes = buildPreferredPathToRoot(graph, target.node.id, memo)
			const path = pathNodes.map((node) => toNodeRef(graph, node, memo))
			const relationships = pathNodes.slice(0, -1).map((node, index) => {
				const child = pathNodes[index + 1]!
				const edge = graph.childEdgesOf(node.id).find((item) => item.id === child.id)
				return {
					from: [...buildNamePath(graph, node.id, memo, new Set())],
					to: [...buildNamePath(graph, child.id, memo, new Set())],
					relationship: edge?.relationship ?? 'child',
				}
			})
			const matchedGlobals = matchGlobalsToRoot(args.globals, pathNodes[0])

			return toolOk(`Trace returned ${path.length} node(s)`, {
				ok: true,
				entryPoint,
				target: toNodeRef(graph, target.node, memo),
				globals: matchedGlobals,
				path,
				relationships,
			}, callId)
		},
	})
}
