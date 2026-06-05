import type { APIGraphEdge, APIGraphNode, APIGraphRelationship } from './API.js'
import { countEstimatedPayloadTokens } from './tokenUtils.js'

export const API_GRAPH_NODE_TOKEN_LIMIT = 2500

type TextFieldName = 'signature' | 'doc' | 'meta'

type OverflowSegment = {
	field: TextFieldName
	text: string
}

export function normalizeGraphNodesForSize(nodes: readonly APIGraphNode[], opts?: { maxTokens?: number }): APIGraphNode[] {
	const maxTokens = Math.max(150, Math.trunc(opts?.maxTokens ?? API_GRAPH_NODE_TOKEN_LIMIT))
	const out: APIGraphNode[] = []
	for (const node of nodes) out.push(...splitGraphNodeForSize(node, maxTokens))
	return out
}

export function measureGraphNodePayloadTokens(node: APIGraphNode): number {
	return countEstimatedPayloadTokens({
		id: node.id,
		name: node.name,
		kind: node.kind,
		signature: node.signature,
		doc: node.doc,
		meta: node.meta,
	})
}

function splitGraphNodeForSize(node: APIGraphNode, maxTokens: number): APIGraphNode[] {
	const normalized = cloneNode(node)
	if (measureGraphNodePayloadTokens(normalized) <= maxTokens) return [normalized]

	const base: APIGraphNode = {
		...normalized,
		signature: undefined,
		doc: undefined,
		meta: undefined,
	}
	const overflow: OverflowSegment[] = []

	const signatureText = normalizeText(normalized.signature)
	if (signatureText) {
		const chunk = takeLargestFittingText(signatureText, (value) => ({ ...base, signature: value }), maxTokens)
		if (chunk) base.signature = chunk
		const rest = normalizeText(signatureText.slice(chunk.length))
		if (rest) overflow.push({ field: 'signature', text: rest })
	}

	const docText = normalizeText(normalized.doc)
	if (docText) {
		const chunk = takeLargestFittingText(docText, (value) => ({ ...base, doc: value }), maxTokens)
		if (chunk) base.doc = chunk
		const rest = normalizeText(docText.slice(chunk.length))
		if (rest) overflow.push({ field: 'doc', text: rest })
	}

	if (normalized.meta && Object.keys(normalized.meta).length > 0) {
		const metaCandidate = { ...base, meta: normalized.meta }
		if (measureGraphNodePayloadTokens(metaCandidate) <= maxTokens) {
			base.meta = normalized.meta
		} else {
			const metaText = JSON.stringify(normalized.meta, null, 2)
			if (metaText) overflow.push({ field: 'meta', text: metaText })
		}
	}

	if (overflow.length === 0) return [base]

	const continuationNodes = buildContinuationNodes(base, overflow, maxTokens)
	if (continuationNodes.length === 0) return [base]

	const firstContinuation = continuationNodes[0]
	base.children = appendChildEdge(base.children, { id: firstContinuation.id, relationship: 'child' })

	for (let index = 0; index < continuationNodes.length - 1; index += 1) {
		continuationNodes[index].children = appendChildEdge(continuationNodes[index].children, {
			id: continuationNodes[index + 1].id,
			relationship: 'child',
		})
	}

	return [base, ...continuationNodes]
}

function buildContinuationNodes(base: APIGraphNode, overflow: readonly OverflowSegment[], maxTokens: number): APIGraphNode[] {
	const nodes: APIGraphNode[] = []
	let part = 1

	for (const segment of overflow) {
		let remaining = normalizeText(segment.text)
		while (remaining) {
			const candidate: APIGraphNode = {
				id: `${base.id}::part${part}`,
				name: `${base.name} (part ${part})`,
				kind: 'value',
				meta: {
					role: 'continuation',
					sourceNodeId: base.id,
					field: segment.field,
					part,
				},
			}
			const chunk = takeLargestFittingText(remaining, (value) => ({
				...candidate,
				doc: formatContinuationDoc(segment.field, value),
			}), maxTokens)
			if (!chunk) break

			candidate.doc = formatContinuationDoc(segment.field, chunk)
			nodes.push(candidate)
			remaining = normalizeText(remaining.slice(chunk.length))
			part += 1
		}
	}

	return nodes
}

function formatContinuationDoc(field: TextFieldName, text: string): string {
	const prefix = field === 'meta' ? 'Meta continuation:\n' : field === 'signature' ? 'Signature continuation:\n' : 'Doc continuation:\n'
	return `${prefix}${text}`
}

function takeLargestFittingText(text: string, buildNode: (value: string) => APIGraphNode, maxTokens: number): string {
	const source = normalizeText(text)
	if (!source) return ''

	let low = 1
	let high = source.length
	let best = ''

	while (low <= high) {
		const middle = Math.floor((low + high) / 2)
		const candidate = source.slice(0, chooseBreakIndex(source, middle))
		if (!candidate) {
			high = middle - 1
			continue
		}

		if (measureGraphNodePayloadTokens(buildNode(candidate)) <= maxTokens) {
			best = candidate
			low = middle + 1
			continue
		}

		high = middle - 1
	}

	if (best) return best
	return measureGraphNodePayloadTokens(buildNode(source.slice(0, 1))) <= maxTokens ? source.slice(0, 1) : ''
}

function chooseBreakIndex(text: string, preferredLength: number): number {
	if (preferredLength >= text.length) return text.length
	const minLength = Math.max(1, Math.floor(preferredLength * 0.6))
	for (let index = preferredLength; index >= minLength; index -= 1) {
		const ch = text[index - 1]
		if (ch === '\n' || ch === '\r' || ch === ' ' || ch === '\t') return index
	}
	return preferredLength
}

function appendChildEdge(children: readonly APIGraphEdge[] | undefined, edge: { id: string; relationship: APIGraphRelationship }): APIGraphEdge[] {
	const source = [...(children ?? [])]
	const key = `${edge.relationship}:${edge.id}`
	if (source.some((child) => `${child.relationship}:${child.id}` === key)) return source
	return [...source, edge]
}

function cloneNode(node: APIGraphNode): APIGraphNode {
	return {
		...node,
		meta: node.meta ? { ...node.meta } : undefined,
		children: node.children ? [...node.children] : undefined,
	}
}

function normalizeText(value: unknown): string {
	return typeof value === 'string' ? value.trim() : ''
}