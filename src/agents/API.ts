
export type APIGraphNodeKind =
    | 'namespace'
    | 'class'
    | 'interface'
    | 'typeAlias'
    | 'enum'
    | 'function'
    | 'method'
    | 'property'
    | 'value'
    | 'unknown'

export type APIGraphRelationship =
    | 'decl'
    | 'method'
    | 'property'
    | 'value'
    | 'param'
    | 'type'
    | 'child'

export type APIGraphEdge = {
    id: string
    relationship: APIGraphRelationship
}

/**
 * Agent-facing API graph node.
 *
 * - `id` is the stable unique node id (source location).
 * - `name` is the display name and is NOT required to be unique.
 * - Connectivity is encoded via `children` (edge objects).
 */
export interface APIGraphNode {
    /** Stable unique id for the node (repo-relative file path + name_path in the file). */
    id: string
    /** Display name (function name, method name, variable name, etc). Not unique. */
    name: string
    /** Semantic kind of the node. */
    kind: APIGraphNodeKind
    /** Display signature (for prompts / search). */
    signature?: string
    /** Optional docs extracted from JSDoc. */
    doc?: string
    /** Extra metadata (builder-specific). */
    meta?: Record<string, unknown>

    /** Outgoing edges. */
    children?: readonly APIGraphEdge[]
}

export type APIGraphNodePredicate = (node: Readonly<APIGraphNode>) => boolean

export type APIGraphSearchArgs = {
    text?: string
    kind?: APIGraphNodeKind | APIGraphNodeKind[]
    predicate?: APIGraphNodePredicate
    limit?: number
}

/**
 * Immutable API graph.
 *
 * Once constructed, the graph does not change.
 */
export class APIGraph {
    private readonly nodesById: ReadonlyMap<string, Readonly<APIGraphNode>>

    constructor(args?: { nodes?: Iterable<APIGraphNode> }) {
        const nodesById = new Map<string, Readonly<APIGraphNode>>()

        for (const n of args?.nodes ?? []) {
            if (!n?.id) throw new Error('APIGraph: node.id is required')
            if (!n?.name) throw new Error('APIGraph: node.name is required')
            const children = Array.isArray(n.children)
                ? n.children
                      .map((e) => ({ id: String(e?.id ?? '').trim(), relationship: e?.relationship ?? 'child' }))
                      .filter((e) => Boolean(e.id))
                : undefined

            const frozen: Readonly<APIGraphNode> = Object.freeze({
                ...n,
                children: children?.length ? children : undefined,
            })
            nodesById.set(n.id, frozen)
        }

        this.nodesById = nodesById
    }

    get size() {
        return this.nodesById.size
    }

    has(id: string) {
        return this.nodesById.has(id)
    }

    get(id: string) {
        return this.nodesById.get(id)
    }

    mustGet(id: string) {
        const node = this.nodesById.get(id)
        if (!node) throw new Error(`APIGraph: node not found: ${id}`)
        return node
    }

    childrenOf(id: string) {
        const node = this.nodesById.get(id)
        const edges = node?.children ?? []
        if (!edges.length) return []
        const out: Readonly<APIGraphNode>[] = []
        const seen = new Set<string>()
        for (const edge of edges) {
            const childId = String(edge.id ?? '').trim()
            if (!childId || seen.has(childId)) continue
            seen.add(childId)
            const child = this.nodesById.get(childId)
            if (child) out.push(child)
        }
        return out
    }

    parentsOf(id: string) {
        if (!id) return []
        const out: Readonly<APIGraphNode>[] = []
        const seen = new Set<string>()
        for (const node of this.nodesById.values()) {
            const edges = node.children ?? []
            for (const edge of edges) {
                if (edge.id !== id) continue
                if (seen.has(node.id)) continue
                seen.add(node.id)
                out.push(node)
                break
            }
        }
        return out
    }

    childEdgesOf(id: string) {
        return this.nodesById.get(id)?.children ?? []
    }

    /** DFS descendants (excluding the starting node). */
    descendantsOf(id: string, opts?: { limit?: number }) {
        const out: Readonly<APIGraphNode>[] = []
        const stack = (this.nodesById.get(id)?.children ?? []).map((e) => e.id)
        const seen = new Set<string>([id])

        while (stack.length) {
            const id = stack.pop()!
            if (seen.has(id)) continue
            seen.add(id)
            const n = this.nodesById.get(id)
            if (!n) continue
            out.push(n)
            if (opts?.limit && out.length >= opts.limit) break
            const edges = n.children ?? []
            for (const c of edges) stack.push(c.id)
        }

        return out
    }

    search(args: APIGraphSearchArgs) {
        const limit = args.limit ?? Number.POSITIVE_INFINITY
        const kinds = Array.isArray(args.kind) ? args.kind : args.kind ? [args.kind] : undefined
        const q = (args.text ?? '').trim().toLowerCase()

        const results: Readonly<APIGraphNode>[] = []
        for (const node of this.nodesById.values()) {
            if (kinds && !kinds.includes(node.kind)) continue
            if (args.predicate && !args.predicate(node)) continue

            if (q) {
                const hay = [node.name, node.signature, node.doc]
                    .filter(Boolean)
                    .join('\n')
                    .toLowerCase()
                if (!hay.includes(q)) continue
            }

            results.push(node)
            if (results.length >= limit) break
        }
        return results
    }

    searchByIdPrefix(prefix: string, opts?: { limit?: number }) {
        const p = prefix ?? ''
        return this.search({ predicate: (n) => n.id.startsWith(p), limit: opts?.limit })
    }

    /** Compact JSON for agent consumption. */
    toJSON() {
        const nodes = Array.from(this.nodesById.values())
        return { nodes }
    }
}
