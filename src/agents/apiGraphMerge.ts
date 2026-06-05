import type { APIGraphNode, APIGraphRelationship } from './API.js'
import { normalizeGraphNodesForSize } from './apiGraphNodeSize.js'
import { expandRuntimeSchemaGraphNodes } from './runtimeSchemaUtils.js'

function mergeDocs(baseDoc?: string, extendDoc?: string): string | undefined {
    const base = typeof baseDoc === 'string' ? baseDoc.trim() : ''
    const extend = typeof extendDoc === 'string' ? extendDoc.trim() : ''
    if (!base) return extend || undefined
    if (!extend || extend === base) return base
    return `${base}\n\n${extend}`
}

function mergeNodeChildren(
    baseChildren?: readonly { id: string; relationship: APIGraphRelationship }[],
    extendChildren?: readonly { id: string; relationship: APIGraphRelationship }[],
): APIGraphNode['children'] {
    const source = [...(baseChildren ?? []), ...(extendChildren ?? [])]
    if (source.length === 0) return undefined
    const seen = new Set<string>()
    const merged: Array<{ id: string; relationship: APIGraphRelationship }> = []
    for (const child of source) {
        const id = String(child?.id ?? '').trim()
        if (!id) continue
        const relationship = child?.relationship ?? 'child'
        const key = `${relationship}:${id}`
        if (seen.has(key)) continue
        seen.add(key)
        merged.push({ id, relationship })
    }
    return merged.length ? merged : undefined
}

export function mergeGraphNodes(baseNodes: APIGraphNode[], extendNodes?: APIGraphNode[]): APIGraphNode[] {
    const normalizedBaseNodes = expandRuntimeSchemaGraphNodes({ nodes: baseNodes })
    if (!Array.isArray(extendNodes) || extendNodes.length === 0) return normalizeGraphNodesForSize(normalizedBaseNodes)
    const normalizedExtendNodes = expandRuntimeSchemaGraphNodes({ nodes: extendNodes })
    const merged = new Map<string, APIGraphNode>()
    for (const node of normalizedBaseNodes) merged.set(node.id, node)
    for (const node of normalizedExtendNodes) {
        if (!node || typeof node.id !== 'string' || !node.id.trim() || typeof node.name !== 'string' || !node.name.trim()) continue
        const existing = merged.get(node.id)
        if (!existing) {
            merged.set(node.id, node)
            continue
        }

        merged.set(node.id, {
            ...existing,
            ...node,
            name: existing.name || node.name,
            kind: existing.kind !== 'unknown' ? existing.kind : node.kind,
            signature: node.signature ?? existing.signature,
            doc: mergeDocs(existing.doc, node.doc),
            meta: existing.meta || node.meta
                ? {
                    ...(existing.meta ?? {}),
                    ...(node.meta ?? {}),
                }
                : undefined,
            children: mergeNodeChildren(existing.children, node.children),
        })
    }
    return normalizeGraphNodesForSize([...merged.values()])
}