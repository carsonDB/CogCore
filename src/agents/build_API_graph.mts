import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as morph from 'ts-morph'
import { zodToJSONSchema } from './zodSchemaUtils.mts'
import {
	APIGraph,
	type APIGraphEdge,
	type APIGraphNode,
	type APIGraphNodeKind,
	type APIGraphRelationship,
} from './API.ts'
import { normalizeGraphNodesForSize } from './apiGraphNodeSize.ts'
import { buildRuntimeSchemaGraphNodes } from './runtimeSchemaUtils.ts'

const API_SPECS_DIRNAME = 'api-specs'

export type BuildAPIGraphOptions = {
	/** Hard cap to avoid exploding graphs. */
	maxNodes?: number
	/** Traversal depth cap. */
	maxDepth?: number
	/** Follow named type references discovered in signatures. */
	followTypeReferences?: boolean
	/** Include JSDoc text on nodes. */
	includeDocs?: boolean
	/** Include builder metadata on nodes (disabled for committed artifacts). */
	includeMeta?: boolean
	/** When including meta, include initializer text snippets (may leak implementation details). */
	includeInitializerText?: boolean
	/**
	 * If true, and the root symbol has a containing SourceFile, add a SourceFile "namespace" node and traverse
	 * all top-level declarations as children.
	 *
	 * This is useful for exploration, but for committed API artifacts we keep traversal bounded.
	 */
	includeContainingSourceFile?: boolean
	/** Include private/protected members in class traversal. */
	includeNonPublicMembers?: boolean

	/**
	 * Absolute path to repo root. When provided, the builder will only include symbols whose primary declaration
	 * is in-repo (and will automatically exclude `node_modules` and TypeScript lib symbols).
	 */
	repoRootAbsPath?: string
}

/**
 * Build an `APIGraph` from a ts-morph entity (Node/Symbol/Type/etc).
 */
export async function buildAPIGraph(_entity: unknown, _opts?: BuildAPIGraphOptions): Promise<APIGraph> {
	const opts: Required<BuildAPIGraphOptions> = {
		maxNodes: Math.max(1, _opts?.maxNodes ?? 2500),
		maxDepth: Math.max(1, _opts?.maxDepth ?? 12),
		followTypeReferences: _opts?.followTypeReferences ?? true,
		includeDocs: _opts?.includeDocs ?? true,
		includeMeta: _opts?.includeMeta ?? true,
		includeInitializerText: _opts?.includeInitializerText ?? true,
		includeContainingSourceFile: _opts?.includeContainingSourceFile ?? true,
		includeNonPublicMembers: _opts?.includeNonPublicMembers ?? true,
		repoRootAbsPath: _opts?.repoRootAbsPath ?? '',
	}

	const rootSymbol = getSymbolFromEntity(_entity)
	if (!rootSymbol) throw new Error('buildAPIGraph: unable to resolve a ts-morph Symbol from entity')

	const rootDecl = getPrimaryDeclaration(rootSymbol)
	const sourceFile = rootDecl?.getSourceFile?.()
	const rootFileNodeId = sourceFile ? sourceFileNodeId(sourceFile, opts.repoRootAbsPath) : ''
	const rootFileNodeDisplayName = sourceFile ? sourceFileDisplayName(sourceFile) : ''

	const repoRoot = normalizePathForCompare(opts.repoRootAbsPath)
	const restrictToRepo = Boolean(repoRoot)

	const isAllowedSymbol = (symbol: unknown) => {
		if (!restrictToRepo) return true
		const decl = getPrimaryDeclaration(symbol)
		const sf = decl?.getSourceFile?.()
		if (!sf) return false

		if (typeof sf.isInNodeModules === 'function' && sf.isInNodeModules()) return false
		if (typeof sf.isFromExternalLibrary === 'function' && sf.isFromExternalLibrary()) return false

		const fp = normalizePathForCompare(sf.getFilePath?.() ?? '')
		if (!fp) return false
		if (!fp.startsWith(repoRoot.endsWith('/') ? repoRoot : `${repoRoot}/`)) return false
		if (fp.includes('/node_modules/')) return false
		return true
	}

	const nodesById = new Map<string, APIGraphNode>()
	const childEdgesByFromId = new Map<string, Set<string>>()
	const seenSymbolIds = new Set<string>()

	const ensureNode = (node: APIGraphNode) => {
		if (!node?.id) throw new Error('buildAPIGraph: node.id is required')
		if (!node?.name) throw new Error('buildAPIGraph: node.name is required')

		const existing = nodesById.get(node.id)
		if (existing) {
			// Keep first, but merge missing high-value fields.
			nodesById.set(node.id, {
				...existing,
				signature: existing.signature ?? node.signature,
				doc: existing.doc ?? node.doc,
				meta: existing.meta ?? node.meta,
				kind: existing.kind === 'unknown' ? node.kind : existing.kind,
				name: existing.name || node.name,
			})
			return
		}
		nodesById.set(node.id, node)
	}

	const addChild = (fromId: string, toId: string, relationship: APIGraphRelationship) => {
		if (!fromId || !toId) return
		if (fromId === toId) return
		if (!nodesById.has(fromId) || !nodesById.has(toId)) return
		const set = childEdgesByFromId.get(fromId) ?? new Set<string>()
		set.add(`${relationship}:${toId}`)
		childEdgesByFromId.set(fromId, set)
	}

	const queue: Array<{ symbol: unknown; depth: number }> = []

	// If we can locate a containing source file, optionally traverse the entire file graph.
	if (opts.includeContainingSourceFile && sourceFile && rootFileNodeId) {
		ensureNode({
			id: rootFileNodeId,
			name: rootFileNodeDisplayName || rootFileNodeId,
			kind: 'namespace',
			meta: opts.includeMeta ? { role: 'root' } : undefined,
		})

		const statements = sourceFile.getStatements?.() ?? []
		for (const st of statements) {
			const s = symbolFromStatement(st)
			if (!s) continue
			if (!isAllowedSymbol(s)) continue
			const childId = computeSymbolNodeId(s, { repoRootAbsPath: opts.repoRootAbsPath })
			if (!childId) continue
			ensureNode({
				id: childId,
				name: computeSymbolDisplayName(s),
				kind: 'unknown',
			})
			addChild(rootFileNodeId, childId, 'decl')
			queue.push({ symbol: s, depth: 0 })
		}
	} else {
		queue.push({ symbol: rootSymbol, depth: 0 })
	}

	while (queue.length && nodesById.size < opts.maxNodes) {
		const { symbol, depth } = queue.shift()!
		if (!symbol) continue
		if (depth > opts.maxDepth) continue
		if (!isAllowedSymbol(symbol)) continue

		const id = computeSymbolNodeId(symbol, { repoRootAbsPath: opts.repoRootAbsPath })
		if (!id) continue
		if (seenSymbolIds.has(id)) continue
		seenSymbolIds.add(id)

		const name = computeSymbolDisplayName(symbol)

		const decl = getPrimaryDeclaration(symbol)
		const kind = guessNodeKind(symbol, decl)
		const doc = opts.includeDocs && decl ? extractDoc(decl) : undefined
		const signature = decl ? extractSignature(symbol, decl) : undefined

		ensureNode({
			id,
			name,
			kind,
			signature,
			doc,
			meta: opts.includeMeta && decl ? extractMeta(decl, { includeInitializerText: opts.includeInitializerText }) : undefined,
		})

		const enqueueSymbol = (s: unknown) => {
			if (!isAllowedSymbol(s)) return
			const snId = computeSymbolNodeId(s, { repoRootAbsPath: opts.repoRootAbsPath })
			if (!snId) return
			if (seenSymbolIds.has(snId)) return
			queue.push({ symbol: s, depth: depth + 1 })
		}

		const linkToType = (fromId: string, type: unknown, atNode: unknown) => {
			const syms = [
				...referencedSymbolsFromType(type, atNode),
				...referencedSymbolsFromTypeAnnotation(atNode),
			]
			const seenTargetIds = new Set<string>()
			for (const s of syms) {
				if (!isAllowedSymbol(s)) continue
				const toId = computeSymbolNodeId(s, { repoRootAbsPath: opts.repoRootAbsPath })
				if (!toId) continue
				if (seenTargetIds.has(toId)) continue
				seenTargetIds.add(toId)
				ensureNode({ id: toId, name: computeSymbolDisplayName(s), kind: 'unknown' })
				addChild(fromId, toId, 'type')
				enqueueSymbol(s)
			}
		}

		// Member traversal
		if (decl) {
			if (morph.Node.isClassDeclaration(decl) || morph.Node.isInterfaceDeclaration(decl)) {
				const methods = morph.Node.isClassDeclaration(decl) ? decl.getMethods() : decl.getMethods()
				const props = decl.getProperties?.() ?? []
				const getAccessors = morph.Node.isClassDeclaration(decl) ? decl.getGetAccessors() : []
				const setAccessors = morph.Node.isClassDeclaration(decl) ? decl.getSetAccessors() : []

				// Merge accessors into a single property node per name.
				const accessorsByName = new Map<string, { get?: unknown; set?: unknown }>()
				for (const ga of getAccessors) {
					const n = safeNodeName(ga)
					if (!n) continue
					const prev = accessorsByName.get(n) ?? {}
					accessorsByName.set(n, { ...prev, get: ga })
				}
				for (const sa of setAccessors) {
					const n = safeNodeName(sa)
					if (!n) continue
					const prev = accessorsByName.get(n) ?? {}
					accessorsByName.set(n, { ...prev, set: sa })
				}

				const shouldSkipMember = (member: unknown, memberName: string) => {
					const rawName = safeRawNodeName(member)
					if (!memberName && !rawName) return true
					if (isPrivateIdentifierName(rawName) || memberName.startsWith('#')) return true
					if (!opts.includeNonPublicMembers && isNonPublicMember(member)) return true
					if (isStaticMember(member)) return true
					return false
				}

				// Properties (declared fields/signatures)
				for (const p of props) {
					const memberName = safeNodeName(p)
					if (shouldSkipMember(p, memberName)) continue

					const memberId = nodeIdFromNode(p, { repoRootAbsPath: opts.repoRootAbsPath })
					if (!memberId) continue
					const readonly = isReadonlyProperty(p)
					const typeText = p.getType?.()?.getText?.(p)
					const t = String(typeText ?? '').trim()
					const memberSig = memberName && t ? `${readonly ? 'readonly ' : ''}${memberName}: ${t}` : `${readonly ? 'readonly ' : ''}${memberName}`

					ensureNode({
						id: memberId,
						name: memberName,
						kind: 'property',
						signature: memberSig,
						doc: opts.includeDocs ? extractDoc(p) : undefined,
						meta: opts.includeMeta
							? {
									...extractMemberMeta(p, { includeInitializerText: opts.includeInitializerText }),
									readonly,
								}
							: undefined,
					})

					addChild(id, memberId, 'property')
					if (opts.followTypeReferences) linkToType(memberId, p.getType?.(), p)
				}

				// Accessor-only properties
				for (const [memberName, acc] of accessorsByName) {
					const ga = acc.get
					const sa = acc.set
					const representative = (ga ?? sa) as unknown
					if (shouldSkipMember(representative, memberName)) continue

					const memberId = nodeIdFromNode(representative, { repoRootAbsPath: opts.repoRootAbsPath })
					if (!memberId) continue

					const readonly = Boolean(ga) && !sa
					const typeNode = ga ?? sa
					const t = typeTextFromNode(typeNode)
					const memberSig = memberName && t ? `${readonly ? 'readonly ' : ''}${memberName}: ${t}` : `${readonly ? 'readonly ' : ''}${memberName}`

					ensureNode({
						id: memberId,
						name: memberName,
						kind: 'property',
						signature: memberSig,
						doc: opts.includeDocs ? extractDoc(typeNode) : undefined,
						meta: opts.includeMeta ? { readonly, from: 'accessor' } : undefined,
					})

					addChild(id, memberId, 'property')
					if (opts.followTypeReferences && typeNode && hasFunction(typeNode, 'getType')) {
						linkToType(memberId, typeNode.getType(), typeNode)
					}
				}

				// Methods
				for (const m of methods) {
					const memberName = safeNodeName(m)
					if (shouldSkipMember(m, memberName)) continue

					const memberId = nodeIdFromNode(m, { repoRootAbsPath: opts.repoRootAbsPath })
					if (!memberId) continue
					const memberDoc = opts.includeDocs ? extractDoc(m) : undefined
					const memberSig = extractMemberSignature(m)

					ensureNode({
						id: memberId,
						name: memberName,
						kind: 'method',
						signature: memberSig,
						doc: memberDoc,
						meta: opts.includeMeta ? extractMemberMeta(m, { includeInitializerText: opts.includeInitializerText }) : undefined,
					})

					addChild(id, memberId, 'method')

					// Parameter nodes for methods
					for (const p of m.getParameters()) {
						const pn = String(p.getName?.() ?? '').trim()
						if (!pn) continue

						const paramId = nodeIdFromNode(p, { repoRootAbsPath: opts.repoRootAbsPath })
						if (!paramId) continue
						ensureNode({
							id: paramId,
							name: pn,
							kind: 'value',
							signature: extractParameterSignature(p),
							doc: opts.includeDocs ? extractDoc(p) : undefined,
							meta: opts.includeMeta ? { role: 'param' } : { role: 'param' },
						})
						addChild(memberId, paramId, 'param')

						if (opts.followTypeReferences) linkToType(paramId, p.getType?.(), p)
					}

					if (opts.followTypeReferences) linkToType(memberId, m.getReturnType?.(), m)
				}
			} else if (morph.Node.isFunctionDeclaration(decl)) {
				// Function parameters as child nodes, and optionally follow their type references.
				const params = decl.getParameters?.() ?? []
				for (const p of params) {
					const pn = String(p.getName() ?? '').trim()
					if (!pn) continue
					const paramId = nodeIdFromNode(p, { repoRootAbsPath: opts.repoRootAbsPath })
					if (!paramId) continue
					ensureNode({
						id: paramId,
						name: pn,
						kind: 'value',
						signature: extractParameterSignature(p),
						doc: opts.includeDocs ? extractDoc(p) : undefined,
						meta: { role: 'param' },
					})
					addChild(id, paramId, 'param')

					if (opts.followTypeReferences) {
						linkToType(paramId, p.getType?.(), p)
					}
				}

				if (opts.followTypeReferences) {
					linkToType(id, decl.getReturnType?.(), decl)
				}
			} else if (morph.Node.isTypeAliasDeclaration(decl)) {
				// Expand object-like type aliases into property nodes
				const t = decl.getType()
				const props = t.getProperties?.() ?? []
				for (const p of props) {
					const propName = sanitizeSegment(p.getName())
					if (!propName) continue

					const pDecl = getPrimaryDeclaration(p)
					const propId = pDecl ? nodeIdFromNode(pDecl, { repoRootAbsPath: opts.repoRootAbsPath }) : ''
					if (!propId) continue
					const propTypeText = safeTypeTextFromSymbol(p, decl)
					ensureNode({
						id: propId,
						name: propName,
						kind: 'property',
						signature: propTypeText ? `${propName}: ${propTypeText}` : propName,
						doc: opts.includeDocs && pDecl ? extractDoc(pDecl) : undefined,
						meta: { from: 'typeAlias' },
					})
					addChild(id, propId, 'property')

					if (opts.followTypeReferences) {
						const pt = p.getTypeAtLocation?.(decl)
						linkToType(propId, pt, decl)
					}
				}
			} else if (morph.Node.isModuleDeclaration(decl)) {
				// Namespaces: walk statement children and enqueue their symbols.
				const body = decl.getBody()
				const statements = hasGetStatements(body) ? body.getStatements() : []
				for (const st of statements) {
					const s = symbolFromStatement(st)
					if (!s) continue
					if (!isAllowedSymbol(s)) continue
					const childId = computeSymbolNodeId(s, { repoRootAbsPath: opts.repoRootAbsPath })
					if (!childId) continue
					ensureNode({ id: childId, name: computeSymbolDisplayName(s), kind: 'unknown' })
					addChild(id, childId, 'decl')
					enqueueSymbol(s)
				}
			}
		}

		// Follow type references from top-level values/functions
		if (opts.followTypeReferences && decl) {
			if (morph.Node.isVariableDeclaration(decl) || morph.Node.isPropertyDeclaration(decl) || morph.Node.isPropertySignature(decl)) {
				linkToType(id, decl.getType?.(), decl)
			} else if (morph.Node.isFunctionDeclaration(decl)) {
				linkToType(id, decl.getReturnType?.(), decl)
			}
		}
	}

	const nodesWithChildren: APIGraphNode[] = Array.from(nodesById.values()).map((n) => {
		const edges = childEdgesByFromId.get(n.id)
		if (!edges || edges.size === 0) return n
		const children = Array.from(edges)
			.map((s) => {
				const idx = s.indexOf(':')
				if (idx <= 0) return null
				const relationship = s.slice(0, idx) as APIGraphRelationship
				const id = s.slice(idx + 1)
				if (!id) return null
				return { id, relationship }
			})
			.filter(isNonNullable)
			.sort((a, b) => a.id.localeCompare(b.id) || a.relationship.localeCompare(b.relationship))

		return { ...n, children }
	})

	return new APIGraph({ nodes: normalizeGraphNodesForSize(nodesWithChildren) })
}

function isNonNullable<T>(v: T | null | undefined): v is T {
	return v !== null && v !== undefined
}

function sanitizeSegment(seg: string) {
	const s = String(seg ?? '').trim()
	if (!s) return ''
	return s.replace(/^['"]|['"]$/g, '')
}

function normalizePathForCompare(p: string) {
	return String(p ?? '').replace(/\\/g, '/').replace(/\/+$/g, '')
}

function resolveAliasedSymbol(symbol: any) {
	let current = symbol
	const seen = new Set<any>()
	while (current && !seen.has(current)) {
		seen.add(current)
		const aliased = current.getAliasedSymbol?.()
		if (!aliased || aliased === current) break
		current = aliased
	}
	return current
}

function getPrimaryDeclaration(symbol: any) {
	const resolved = resolveAliasedSymbol(symbol)
	const decls = resolved?.getDeclarations?.()
	return Array.isArray(decls) && decls.length ? decls[0] : undefined
}

function getSymbolFromEntity(entity: unknown): unknown | undefined {
	if (!entity) return undefined

	// ts-morph Symbol
	if (isMorphSymbol(entity)) return entity

	// ts-morph Node
	if (hasFunction(entity, 'getSymbol')) {
		const s = entity.getSymbol()
		if (s) return s
		if (hasFunction(entity, 'getType')) {
			const t = entity.getType()
			if (t && hasFunction(t, 'getSymbol')) return t.getSymbol()
		}
		return undefined
	}

	// ts-morph Type
	if (hasFunction(entity, 'getSymbol') && hasFunction(entity, 'getText')) {
		return entity.getSymbol()
	}

	// SourceFile
	if (hasFunction(entity, 'getFilePath') && hasFunction(entity, 'getStatements')) {
		const defaultExport = hasFunction(entity, 'getDefaultExportSymbol') ? entity.getDefaultExportSymbol() : undefined
		if (defaultExport) return defaultExport
		const raw = entity.getStatements()
		const stmts = Array.isArray(raw) ? raw : []
		for (const st of stmts) {
			const s = symbolFromStatement(st)
			if (s) return s
		}
		return undefined
	}

	return undefined
}

function computeSymbolDisplayName(symbol: any): string {
	const resolved = resolveAliasedSymbol(symbol)
	return sanitizeSegment(resolved?.getName?.() ?? symbol?.getName?.() ?? '')
}

function computeSymbolNodeId(symbol: any, opts?: { repoRootAbsPath?: string }): string {
	const decl = getPrimaryDeclaration(symbol)
	if (!decl) return ''
	const id = nodeIdFromNode(decl, { repoRootAbsPath: opts?.repoRootAbsPath ?? '' })
	return id
}

function guessNodeKind(_symbol: any, decl: any): APIGraphNodeKind {
	if (!decl) return 'unknown'
	if (morph.Node.isModuleDeclaration(decl)) return 'namespace'
	if (morph.Node.isClassDeclaration(decl)) return 'class'
	if (morph.Node.isInterfaceDeclaration(decl)) return 'interface'
	if (morph.Node.isTypeAliasDeclaration(decl)) return 'typeAlias'
	if (morph.Node.isEnumDeclaration(decl)) return 'enum'
	if (morph.Node.isFunctionDeclaration(decl)) return 'function'
	if (morph.Node.isMethodDeclaration(decl)) return 'method'
	if (morph.Node.isPropertyDeclaration(decl) || morph.Node.isVariableDeclaration(decl) || morph.Node.isPropertySignature(decl)) return 'value'
	return 'unknown'
}

function safeNodeName(node: any): string {
	const name = sanitizeSegment(node?.getName?.() ?? '')
	if (name) return name
	// Constructors don't have an identifier name: use 'constructor'
	if (morph.Node.isConstructorDeclaration(node)) return 'constructor'
	return ''
}

function safeRawNodeName(node: any): string {
	const n = typeof node?.getName === 'function' ? node.getName() : ''
	return String(n ?? '').trim()
}

function isPrivateIdentifierName(rawName: string): boolean {
	return String(rawName ?? '').trim().startsWith('#')
}

function extractDoc(node: any): string | undefined {
	const docs = node?.getJsDocs?.() ?? []
	const parts: string[] = []

	for (const d of docs) {
		const c = d.getComment?.()
		if (typeof c === 'string' && c.trim()) {
			parts.push(c.trim())
		}

		const tags = d.getTags?.() ?? []
		for (const tag of tags) {
			const tagName = String(tag?.getTagName?.() ?? '').trim()
			if (!tagName) continue
			const tagTargetName = String(tag?.getName?.() ?? '').trim()

			const commentRaw = tag?.getComment?.()
			const comment = typeof commentRaw === 'string' ? commentRaw.trim() : ''
			const head = tagTargetName ? `@${tagName} ${tagTargetName}` : `@${tagName}`
			parts.push(comment ? `${head} ${comment}` : head)
		}
	}

	const doc = parts.join('\n').trim()
	return doc || undefined
}

function extractSignature(_symbol: any, decl: any): string | undefined {
	if (!decl) return undefined
	if (morph.Node.isFunctionDeclaration(decl)) return extractCallableSignature(decl)
	if (morph.Node.isClassDeclaration(decl) || morph.Node.isInterfaceDeclaration(decl) || morph.Node.isTypeAliasDeclaration(decl)) {
		const name = sanitizeSegment(decl.getName?.() ?? '')
		const typeText = decl.getType?.()?.getText?.(decl)
		const t = String(typeText ?? '').trim()
		return name && t ? `${name}: ${t}` : t || name || undefined
	}
	if (morph.Node.isEnumDeclaration(decl)) return sanitizeSegment(decl.getName?.() ?? '') || undefined
	if (morph.Node.isVariableDeclaration(decl) || morph.Node.isPropertyDeclaration(decl) || morph.Node.isPropertySignature(decl)) {
		const name = sanitizeSegment(decl.getName?.() ?? '')
		const typeText = decl.getType?.()?.getText?.(decl)
		const t = String(typeText ?? '').trim()
		return name && t ? `${name}: ${t}` : t || name || undefined
	}
	return undefined
}

function extractCallableSignature(fnDecl: any): string | undefined {
	const name = sanitizeSegment(fnDecl.getName?.() ?? '')
	const params = fnDecl.getParameters?.() ?? []
	const paramText = params
		.map((p: any) => extractParameterSignature(p))
		.filter(Boolean)
		.join(', ')
	const rt = fnDecl.getReturnType?.()?.getText?.(fnDecl)
	const rtt = String(rt ?? '').trim()
	if (name) return `${name}(${paramText})${rtt ? `: ${rtt}` : ''}`
	return `(${paramText})${rtt ? `: ${rtt}` : ''}`
}

function extractParameterSignature(parameter: any): string {
	const name = sanitizeSegment(parameter.getName?.() ?? '')
	const typeText = String(parameter.getType?.()?.getText?.(parameter) ?? '').trim()
	const isRest = Boolean(parameter.isRestParameter?.())
	const isOptional = Boolean(parameter.isOptional?.() || parameter.hasQuestionToken?.() || parameter.hasInitializer?.())
	const formattedName = `${isRest ? '...' : ''}${name}${isOptional && !isRest ? '?' : ''}`
	if (formattedName && typeText) return `${formattedName}: ${typeText}`
	return formattedName || typeText
}

function extractMemberSignature(member: any): string | undefined {
	if (morph.Node.isMethodDeclaration(member) || morph.Node.isConstructorDeclaration(member)) {
		const name = safeNodeName(member)
		const params = member.getParameters?.() ?? []
		const paramText = params
			.map((p: any) => extractParameterSignature(p))
			.filter(Boolean)
			.join(', ')
		const rt = member.getReturnType?.()?.getText?.(member)
		const rtt = String(rt ?? '').trim()
		return `${name}(${paramText})${rtt ? `: ${rtt}` : ''}`
	}

	if (morph.Node.isPropertyDeclaration(member) || morph.Node.isPropertySignature(member) || morph.Node.isGetAccessorDeclaration(member) || morph.Node.isSetAccessorDeclaration(member)) {
		const name = safeNodeName(member)
		const typeText = member.getType?.()?.getText?.(member)
		const t = String(typeText ?? '').trim()
		return name && t ? `${name}: ${t}` : t || name || undefined
	}

	return undefined
}

function extractMeta(decl: any, opts?: { includeInitializerText?: boolean }): Record<string, unknown> | undefined {
	if (!decl) return undefined
	if (morph.Node.isVariableDeclaration(decl) || morph.Node.isPropertyDeclaration(decl)) {
		const init = decl.getInitializer?.()
		const initText = init?.getText?.()
		const typeText = decl.getType?.()?.getText?.(decl)
		const meta: Record<string, unknown> = {}
		if (typeText) meta.typeText = String(typeText)
		if (opts?.includeInitializerText !== false && initText) {
			meta.initializerText = truncate(String(initText), 400)
			if (looksLikeZod(initText)) meta.schemaKind = 'zod'
		}
		return Object.keys(meta).length ? meta : undefined
	}
	return undefined
}

function extractMemberMeta(member: any, opts?: { includeInitializerText?: boolean }): Record<string, unknown> | undefined {
	if (morph.Node.isPropertyDeclaration(member)) {
		if (opts?.includeInitializerText !== false) {
			const init = member.getInitializer?.()?.getText?.()
			if (init && looksLikeZod(init)) return { schemaKind: 'zod', initializerText: truncate(init, 400) }
		}
	}
	return undefined
}

function isNonPublicMember(member: any): boolean {
	const scope = typeof member?.getScope === 'function' ? member.getScope() : undefined
	const s = String(scope ?? '').toLowerCase()
	if (s.includes('private') || s.includes('protected')) return true

	// Handle ECMAScript #private fields/methods.
	const rawName = safeRawNodeName(member)
	if (isPrivateIdentifierName(rawName)) return true

	const hasModifier = typeof member?.hasModifier === 'function'
	if (hasModifier) {
		if (member.hasModifier(morph.SyntaxKind.PrivateKeyword)) return true
		if (member.hasModifier(morph.SyntaxKind.ProtectedKeyword)) return true
	}

	return false
}

function isNonPublicSymbol(symbol: any): boolean {
	const decls = resolveAliasedSymbol(symbol)?.getDeclarations?.() ?? []
	for (const d of decls) {
		if (!d) continue
		// Any class/interface member with non-public visibility should be excluded.
		if (
			morph.Node.isMethodDeclaration(d) ||
			morph.Node.isPropertyDeclaration(d) ||
			morph.Node.isGetAccessorDeclaration(d) ||
			morph.Node.isSetAccessorDeclaration(d) ||
			morph.Node.isConstructorDeclaration(d)
		) {
			if (isNonPublicMember(d)) return true
			const rn = safeRawNodeName(d)
			if (isPrivateIdentifierName(rn)) return true
		}
	}
	return false
}

function isStaticMember(member: any): boolean {
	if (!member) return false
	const isStaticFn = typeof member.isStatic === 'function'
	if (isStaticFn && member.isStatic()) return true

	const hasModifier = typeof member.hasModifier === 'function'
	if (hasModifier && member.hasModifier(morph.SyntaxKind.StaticKeyword)) return true
	return false
}

function looksLikeZod(text: string) {
	const t = String(text ?? '')
	return /\bz\s*\.|\bZ\s*\.|\.object\s*\(|\.array\s*\(|\.enum\s*\(/.test(t)
}

function truncate(text: string, maxLen: number) {
	const t = String(text ?? '')
	if (t.length <= maxLen) return t
	return `${t.slice(0, maxLen)}…`
}

function safeTypeTextFromSymbol(symbol: any, atNode: any): string {
	try {
		const t = symbol.getTypeAtLocation?.(atNode)
		const tt = t?.getText?.(atNode)
		return String(tt ?? '').trim()
	} catch {
		throw new Error('safeTypeTextFromSymbol: unable to get type text safely')
	}
}

function referencedSymbolsFromType(type: any, atNode?: any): any[] {
	if (!type) return []

	const out: any[] = []
	const seen = new Set<any>()
	const stack: any[] = [type]

	const safeTypeAtLocation = (symbol: any, loc: any) => {
		if (!symbol || typeof symbol.getTypeAtLocation !== 'function') return undefined
		return symbol.getTypeAtLocation(loc)
	}

	const safeTypeFromDeclaration = (symbol: any) => {
		const d = safeFirstDecl(symbol)
		if (d && hasFunction(d, 'getType')) return d.getType()
		return undefined
	}

	const safeFirstDecl = (symbol: any) => {
		const decls = symbol?.getDeclarations?.()
		return Array.isArray(decls) && decls.length ? decls[0] : undefined
	}

	while (stack.length) {
		const t = stack.pop()
		if (!t || seen.has(t)) continue
		seen.add(t)

		const alias = t.getAliasSymbol?.()
		if (alias && !isNonPublicSymbol(alias)) out.push(alias)

		const sym = t.getSymbol?.()
		if (sym && !isNonPublicSymbol(sym)) out.push(sym)

		const typeArgs = t.getTypeArguments?.() ?? []
		for (const a of typeArgs) stack.push(a)

		// Deep traversal is ONLY for anonymous-ish type literals / function types.
		// Note: TS can assign a Symbol to an anonymous TypeLiteral/FunctionType; detect those by declaration kind.
		// Named types (classes/interfaces) will be traversed by buildAPIGraph itself (and filtered to public).
		const shouldExpandDeep = (() => {
			const s = t.getSymbol?.() ?? t.getAliasSymbol?.()
			if (!s) return true
			const d = safeFirstDecl(s)
			const kind = String(d?.getKindName?.() ?? '')
			if (kind === 'TypeLiteral' || kind === 'FunctionType' || kind === 'FunctionTypeNode') return true
			return false
		})()

		if (shouldExpandDeep) {
			// If this is an object/function-like type, traverse its members and signatures.
			// This is key for cases like definePlugin2d(plugin: { draw: (drawer: PluginDrawer2d, ...) => void })
			// where PluginDrawer2d is nested inside an anonymous type literal.
			const callSigs = (t.getCallSignatures?.() ?? []).slice(0, 50)
			for (const sig of callSigs) {
				stack.push(sig.getReturnType?.())
				const params = (sig.getParameters?.() ?? []).slice(0, 50)
				for (const ps of params) {
					const pType = safeTypeFromDeclaration(ps) ?? safeTypeAtLocation(ps, sig.getDeclaration?.() ?? atNode)
					if (pType) stack.push(pType)
				}
			}

			const ctorSigs = (t.getConstructSignatures?.() ?? []).slice(0, 20)
			for (const sig of ctorSigs) {
				stack.push(sig.getReturnType?.())
				const params = (sig.getParameters?.() ?? []).slice(0, 50)
				for (const ps of params) {
					const pType = safeTypeFromDeclaration(ps) ?? safeTypeAtLocation(ps, sig.getDeclaration?.() ?? atNode)
					if (pType) stack.push(pType)
				}
			}

			const props = t.getProperties?.() ?? []
			// Avoid exploding on mega-object types.
			if (props.length && props.length <= 200) {
				for (const ps of props) {
					if (ps && isNonPublicSymbol(ps)) continue
					const loc = safeFirstDecl(ps) ?? atNode
					const pType = safeTypeFromDeclaration(ps) ?? safeTypeAtLocation(ps, loc)
					if (pType) stack.push(pType)
				}
			}
		}

		if (t.isUnion?.()) {
			const uts = t.getUnionTypes?.() ?? []
			for (const u of uts) stack.push(u)
		}

		if (t.isIntersection?.()) {
			const its = t.getIntersectionTypes?.() ?? []
			for (const i of its) stack.push(i)
		}

		if (t.isArray?.()) {
			const el = t.getArrayElementType?.()
			if (el) stack.push(el)
		}

		if (t.isTuple?.()) {
			const els = t.getTupleElements?.() ?? []
			for (const e of els) stack.push(e)
		}

		const bases = t.getBaseTypes?.() ?? []
		for (const b of bases) stack.push(b)
	}

	return out
}

function referencedSymbolsFromTypeAnnotation(atNode: any): any[] {
	if (!atNode) return []

	const out: any[] = []
	const seen = new Set<any>()

	const pushSymbol = (sym: any) => {
		if (!sym || seen.has(sym)) return
		if (isNonPublicSymbol(sym)) return
		seen.add(sym)
		out.push(sym)
	}

	const pushFromTypeNode = (typeNode: any) => {
		if (!typeNode) return

		const refs: any[] = []
		if (morph.Node.isTypeReference(typeNode)) refs.push(typeNode)
		const descendantsRaw = hasFunction(typeNode, 'getDescendantsOfKind')
			? typeNode.getDescendantsOfKind(morph.SyntaxKind.TypeReference)
			: []
		const descendants = Array.isArray(descendantsRaw) ? descendantsRaw : []
		refs.push(...descendants)

		for (const ref of refs) {
			const typeName = hasFunction(ref, 'getTypeName') ? ref.getTypeName() : undefined
			if (typeName && hasFunction(typeName, 'getSymbol')) {
				pushSymbol(typeName.getSymbol())
			}

			const t: any = hasFunction(ref, 'getType') ? ref.getType() : undefined
			if (t) {
				pushSymbol(t.getAliasSymbol?.())
				pushSymbol(t.getSymbol?.())
			}
		}

		const rootType: any = hasFunction(typeNode, 'getType') ? typeNode.getType() : undefined
		if (rootType) {
			pushSymbol(rootType.getAliasSymbol?.())
			pushSymbol(rootType.getSymbol?.())
		}
	}

	if (hasFunction(atNode, 'getTypeNode')) {
		pushFromTypeNode(atNode.getTypeNode())
	}

	if (hasFunction(atNode, 'getReturnTypeNode')) {
		pushFromTypeNode(atNode.getReturnTypeNode())
	}

	if (hasFunction(atNode, 'getParameters')) {
		const paramsRaw = atNode.getParameters() ?? []
		const params = Array.isArray(paramsRaw) ? paramsRaw : []
		for (const p of params) {
			if (!p || !hasFunction(p, 'getTypeNode')) continue
			pushFromTypeNode(p.getTypeNode())
		}
	}

	return out
}

function sourceFileDisplayName(sourceFile: any): string {
	return sanitizeSegment(sourceFile.getBaseNameWithoutExtension?.() ?? '')
}

function sourceFileNodeId(sourceFile: any, repoRootAbsPath: string): string {
	const fpRaw = String(sourceFile.getFilePath?.() ?? '').replace(/\\/g, '/')
	if (!fpRaw) return ''
	const rel = repoRelativePath(fpRaw, repoRootAbsPath)
	return rel ? `${rel}#<file>` : ''
}

function nodeIdFromNode(node: any, opts?: { repoRootAbsPath?: string }): string {
	const sf = node?.getSourceFile?.()
	const fpRaw = String(sf?.getFilePath?.() ?? '').replace(/\\/g, '/')
	if (!fpRaw) return ''

	const rel = repoRelativePath(fpRaw, opts?.repoRootAbsPath ?? '')

	const namePath = namePathFromNode(node)
	if (!namePath) return rel
	return `${rel}#${namePath}`
}

function repoRelativePath(filePathRaw: string, repoRootAbsPath: string): string {
	const fp = normalizePathForCompare(filePathRaw)
	if (!fp) return ''

	const root = normalizePathForCompare(repoRootAbsPath)
	if (root) {
		const prefix = root.endsWith('/') ? root : `${root}/`
		if (fp.startsWith(prefix)) return fp.slice(prefix.length)
	}
	// Strip Windows drive letters if not repo-relative.
	return fp.replace(/^[A-Za-z]:\/?/, '')
}

function namePathFromNode(node: any): string {
	const segments: string[] = []
	let cur: any = node
	const visited = new Set<any>()
	while (cur && !visited.has(cur)) {
		visited.add(cur)
		if (typeof cur.getKindName === 'function' && cur.getKindName() === 'SourceFile') break

		const seg = segmentFromNode(cur)
		if (seg) segments.push(seg)

		cur = typeof cur.getParent === 'function' ? cur.getParent() : undefined
	}

	return segments.reverse().filter(Boolean).join('.')
}

function segmentFromNode(node: any): string {
	const named = sanitizeSegment(node?.getName?.() ?? '')
	if (named) return named

	// Constructors
	const kindName = sanitizeSegment(node?.getKindName?.() ?? '')
	if (kindName === 'Constructor') return 'constructor'

	// Fallback: stable-ish structural segment
	const parent = node?.getParent?.()
	const idx = typeof parent?.getChildren === 'function' ? parent.getChildren().indexOf(node) : -1
	const k = kindName || 'Node'
	return idx >= 0 ? `<${k}:${idx}>` : `<${k}>`
}

function hasFunction<TName extends string>(v: unknown, name: TName): v is Record<TName, (...args: unknown[]) => unknown> {
	return Boolean(v) && typeof (v as Record<string, unknown>)[name] === 'function'
}

function typeTextFromNode(node: unknown): string {
	if (!node) return ''
	if (!hasFunction(node, 'getType')) return ''
	const t = node.getType()
	if (!t || !hasFunction(t, 'getText')) return ''
	try {
		return String(t.getText(node) ?? '').trim()
	} catch {
		return ''
	}
}

function isMorphSymbol(v: unknown): v is { getDeclarations: () => unknown[]; getName: () => string } {
	return hasFunction(v, 'getDeclarations') && hasFunction(v, 'getName')
}

function hasGetStatements(v: unknown): v is { getStatements: () => unknown[] } {
	return hasFunction(v, 'getStatements')
}

function symbolFromStatement(st: unknown): unknown | undefined {
	if (!st) return undefined

	if (hasFunction(st, 'getSymbol')) {
		const s = st.getSymbol()
		if (s) return s
	}

	if (hasFunction(st, 'getFirstDescendant')) {
		const d = st.getFirstDescendant((n: unknown) => hasFunction(n, 'getSymbol') && Boolean(n.getSymbol()))
		if (d && hasFunction(d, 'getSymbol')) {
			const s = d.getSymbol()
			if (s) return s
		}
	}

	return undefined
}

function isReadonlyProperty(member: any): boolean {
	if (!member) return false
	const isReadonlyFn = typeof member.isReadonly === 'function'
	if (isReadonlyFn && member.isReadonly()) return true

	const hasModifier = typeof member.hasModifier === 'function'
	if (hasModifier && member.hasModifier(morph.SyntaxKind.ReadonlyKeyword)) return true
	return false
}

function stableStringify(value: unknown) {
	return JSON.stringify(value, null, 2) + '\n'
}

function isZodSchema(value: unknown): value is { safeParse: (input: unknown) => unknown } {
	return Boolean(value) && typeof (value as { safeParse?: unknown }).safeParse === 'function'
}

async function enrichRuntimeSchemaNodes(args: {
	repoRoot: string
	nodes: APIGraphNode[]
	runtimeSchemaModules: string[]
}): Promise<APIGraphNode[]> {
	const schemaByNodeId = new Map<string, { schema: unknown; meta: Record<string, unknown> }>()

	for (const runtimeSchemaModule of args.runtimeSchemaModules) {
		const schemaAbs = path.resolve(args.repoRoot, runtimeSchemaModule)
		if (!fileExists(schemaAbs)) {
			throw new Error(`Runtime schema module not found: ${schemaAbs}`)
		}

		const moduleUrl = pathToFileURL(schemaAbs).href
		const schemaModule = await import(moduleUrl) as Record<string, unknown>
		const sourcePath = path.relative(args.repoRoot, schemaAbs).split(path.sep).join('/')

		for (const [exportName, exportValue] of Object.entries(schemaModule)) {
			if (!exportName.endsWith('Schema')) continue
			if (!isZodSchema(exportValue)) continue

			const typeName = exportName.slice(0, -'Schema'.length).trim()
			if (!typeName) continue

			schemaByNodeId.set(`${sourcePath}#${typeName}`, {
				schema: zodToJSONSchema(exportValue as any),
				meta: {
					runtimeSchemaExport: exportName,
					runtimeSchemaModule: sourcePath,
					runtimeSchemaSource: 'zod',
				},
			})
		}
	}

	if (schemaByNodeId.size === 0) return args.nodes

	const out: APIGraphNode[] = []
	for (const node of args.nodes) {
		const patch = schemaByNodeId.get(node.id)
		if (!patch) {
			out.push(node)
			continue
		}
		out.push(...buildRuntimeSchemaGraphNodes({
			nodeId: node.id,
			nodeName: node.name,
			type: node.name,
			schema: patch.schema,
			kind: node.kind,
			signature: node.signature,
			doc: node.doc,
			meta: {
				...(node.meta ?? {}),
				...patch.meta,
			},
			children: node.children,
		}))
	}
	return out
}

function sortGraphJson(json: { nodes: APIGraphNode[] }) {
	const nodes = [...json.nodes]
		.map((n) => ({
			...n,
			children: n.children ? sortEdges(n.children) : undefined,
		}))
		.sort((a, b) => a.id.localeCompare(b.id) || a.name.localeCompare(b.name))
	return { nodes }
}

function sortEdges(edges: readonly APIGraphEdge[]) {
	return [...edges].sort((a, b) => a.id.localeCompare(b.id) || a.relationship.localeCompare(b.relationship))
}

function dedupeEdges(edges: readonly APIGraphEdge[]) {
	const seen = new Set<string>()
	const out: APIGraphEdge[] = []
	for (const e of edges) {
		const id = String(e?.id ?? '').trim()
		if (!id) continue
		const rel = e?.relationship ?? 'child'
		const k = `${rel}:${id}`
		if (seen.has(k)) continue
		seen.add(k)
		out.push({ id, relationship: rel })
	}
	return sortEdges(out)
}

function dedupeById(nodes: APIGraphNode[]) {
	const map = new Map<string, APIGraphNode>()
	for (const n of nodes) {
		if (!n?.id) continue
		const prev = map.get(n.id)
		if (!prev) {
			map.set(n.id, n)
			continue
		}

		const prevChildren = Array.isArray(prev.children) ? prev.children : []
		const nextChildren = Array.isArray(n.children) ? n.children : []
		const merged = dedupeEdges([...prevChildren, ...nextChildren])
		const children = merged.length ? merged : undefined
		map.set(n.id, { ...prev, ...n, children, name: prev.name || n.name })
	}
	return Array.from(map.values())
}

function filterExternalNodes(nodes: APIGraphNode[]) {
	const isExternalId = (id: string) => id.startsWith('/node_modules/') || id.includes('/node_modules/')
	const allowed = new Set(nodes.filter((n) => n?.id && !isExternalId(n.id)).map((n) => n.id))

	return nodes
		.filter((n) => n?.id && allowed.has(n.id))
		.map((n) => {
			if (!Array.isArray(n.children) || n.children.length === 0) return n
			const children = n.children.filter((e) => allowed.has(String(e?.id ?? '')))
			return { ...n, children: children.length ? children : undefined }
		})
}

function fileExists(p: string) {
	return fs.existsSync(p)
}

function findRepoRoot(startDir: string) {
	let cur = path.resolve(startDir)
	for (let i = 0; i < 12; i++) {
		const marker = path.join(cur, 'pnpm-workspace.yaml')
		if (fileExists(marker)) return cur
		const parent = path.dirname(cur)
		if (parent === cur) break
		cur = parent
	}
	throw new Error('Unable to locate repo root (pnpm-workspace.yaml not found).')
}

function discoverEntryFiles(repoRoot: string): Array<{ entryPoint: string; sourcePath: string }> {
	const root = path.resolve(repoRoot)
	const results: Array<{ entryPoint: string; sourcePath: string }> = []

	const walk = (dir: string) => {
		const entries = fs.readdirSync(dir, { withFileTypes: true })
		for (const entry of entries) {
			const abs = path.join(dir, entry.name)
			if (entry.isDirectory()) {
				if (entry.name === 'node_modules') continue
				walk(abs)
				continue
			}
			if (!entry.isFile()) continue
			if (!entry.name.endsWith('.api.ts')) continue

			const rel = path.relative(root, abs).split(path.sep).join('/')
			const entryPoint = path.basename(entry.name, '.api.ts')
			results.push({ entryPoint, sourcePath: rel })
		}
	}

	walk(root)
	results.sort((a, b) => a.entryPoint.localeCompare(b.entryPoint) || a.sourcePath.localeCompare(b.sourcePath))
	return results
}

function parseCliArgs(argv: string[]) {
	const args: {
		root?: string
		outDir?: string
		entries: string[]
		runtimeSchemaModules: string[]
		help?: boolean
	} = { entries: [], runtimeSchemaModules: [] }
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]
		if (arg === '--help' || arg === '-h') {
			args.help = true
			continue
		}
		if (arg === '--root') {
			args.root = argv[++i]
			continue
		}
		if (arg.startsWith('--root=')) {
			args.root = arg.slice('--root='.length)
			continue
		}
		if (arg === '--outDir' || arg === '--out-dir') {
			args.outDir = argv[++i]
			continue
		}
		if (arg.startsWith('--outDir=')) {
			args.outDir = arg.slice('--outDir='.length)
			continue
		}
		if (arg.startsWith('--out-dir=')) {
			args.outDir = arg.slice('--out-dir='.length)
			continue
		}
		if (arg === '--entry') {
			args.entries.push(argv[++i])
			continue
		}
		if (arg.startsWith('--entry=')) {
			args.entries.push(arg.slice('--entry='.length))
			continue
		}
		if (arg === '--runtimeSchemaModule' || arg === '--runtime-schema-module') {
			args.runtimeSchemaModules.push(argv[++i])
			continue
		}
		if (arg.startsWith('--runtimeSchemaModule=')) {
			args.runtimeSchemaModules.push(arg.slice('--runtimeSchemaModule='.length))
			continue
		}
		if (arg.startsWith('--runtime-schema-module=')) {
			args.runtimeSchemaModules.push(arg.slice('--runtime-schema-module='.length))
			continue
		}
		throw new Error(`Unknown argument: ${arg}`)
	}
	return args
}

function printHelp() {
	console.log([
		'Usage: cog-core build-api-specs [--root <dir>] [--outDir <dir>] [--entry <file>...] [--runtimeSchemaModule <file>...]',
		'',
		'Options:',
		'  --root                 Project root used for source ids and relative entry paths. Defaults to the current working directory.',
		'  --outDir               Output directory for generated *.json and *.d.ts files. Defaults to <root>/generated/api-specs.',
		'  --entry                Specific *.api.ts file to build. May be repeated. Defaults to discovering all *.api.ts files under root.',
		'  --runtimeSchemaModule  Optional module exporting Zod schemas named <TypeName>Schema. May be repeated.',
	].join('\n'))
}

function findNearestPackageDir(args: { repoRoot: string; filePath: string }) {
	let cur = path.dirname(path.resolve(args.filePath))
	const root = path.resolve(args.repoRoot)

	for (let i = 0; i < 20; i++) {
		const pkgPath = path.join(cur, 'package.json')
		if (fileExists(pkgPath)) return cur
		const parent = path.dirname(cur)
		if (parent === cur) break
		cur = parent
		if (!cur.startsWith(root)) break
	}

	throw new Error(`Unable to locate package.json for entry point: ${path.relative(args.repoRoot, args.filePath)}`)
}

function toPosixRelativeImport(fromFilePath: string, toFilePath: string) {
	let relativePath = path.relative(path.dirname(fromFilePath), toFilePath).split(path.sep).join('/')
	relativePath = relativePath.replace(/\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/i, '')
	if (!relativePath.startsWith('.')) relativePath = `./${relativePath}`
	return relativePath
}

function buildApiSpecAmbientSource(args: {
	entryAbs: string
	wrapperPath: string
	globalNames: string[]
}) {
	const importPath = toPosixRelativeImport(args.wrapperPath, args.entryAbs)
	const globalLines = [
		'\tconst log: (...args: unknown[]) => void',
		...args.globalNames.map((name) => `\tconst ${name}: __BuildApiGlobals[${JSON.stringify(name)}]`),
	]
	return [
		`import type AgentIndexEntry from ${JSON.stringify(importPath)}`,
		'',
		'type __Awaited<T> = T extends PromiseLike<infer U> ? __Awaited<U> : T',
		"type __BuildApiGlobals = __Awaited<ReturnType<AgentIndexEntry['buildAPI']>>",
		'',
		'declare global {',
			...globalLines,
		'}',
		'',
		'export {}',
		'',
	].join('\n')
}

function buildApiSpecDeclarationText(args: {
	entryAbs: string
	entryPoint: string
	outDir: string
	globalNames: string[]
}) {
	const declarationPath = path.join(args.outDir, `${args.entryPoint}.d.ts`)
	return buildApiSpecAmbientSource({
		entryAbs: args.entryAbs,
		wrapperPath: declarationPath,
		globalNames: args.globalNames,
	})
}

async function buildGraphForEntryPoint(args: {
	repoRoot: string
	outDir: string
	entryPoint: string
	sourcePath: string
	runtimeSchemaModules: string[]
}) {
	const entryAbs = path.join(args.repoRoot, args.sourcePath)
	if (!fileExists(entryAbs)) {
		throw new Error(`Entry point not found: ${entryAbs}`)
	}

	const packageDir = findNearestPackageDir({ repoRoot: args.repoRoot, filePath: entryAbs })

	const tsconfigPath = path.join(packageDir, 'tsconfig.json')
	const project = fileExists(tsconfigPath)
		? new morph.Project({ tsConfigFilePath: tsconfigPath, skipAddingFilesFromTsConfig: true })
		: new morph.Project({ compilerOptions: { strict: true } })

	try {
		const sf = project.addSourceFileAtPath(entryAbs)
		// Only pull in what we need for type-checking, rather than the entire tsconfig file set.
		if (typeof project.resolveSourceFileDependencies === 'function') {
			project.resolveSourceFileDependencies()
		}
		const defaultClass = sf.getClasses().find((c) => c.isDefaultExport())
		if (!defaultClass) {
			throw new Error(`Expected a default-exported AgentIndex class in ${args.sourcePath}`)
		}
		const buildApiMethod = defaultClass.getMethod('buildAPI')
		if (!buildApiMethod) {
			throw new Error(`Expected default export class to define buildAPI() in ${args.sourcePath}`)
		}

		let globalsType = buildApiMethod.getReturnType()
		// Most AgentIndex entry points are async and return Promise<Globals>.
		const typeArgs = globalsType.getTypeArguments?.() ?? []
		if (typeArgs.length === 1) globalsType = typeArgs[0]

		const roots = globalsType.getProperties?.() ?? []
		if (roots.length === 0) {
			throw new Error(`buildAPI() return type has no properties (no globals found): ${args.sourcePath}`)
		}

		const globals = roots
			.map((rootSym) => {
				const name = sanitizeSegment(rootSym.getName?.() ?? '')
				if (!name) return null
				let signature: string | undefined
				try {
					signature = safeTypeTextFromSymbol(rootSym, buildApiMethod)
				} catch {
					signature = undefined
				}
				return {
					name,
					signature: signature || undefined,
				}
			})
			.filter(isNonNullable)
			.sort((a, b) => a.name.localeCompare(b.name) || String(a.signature ?? '').localeCompare(String(b.signature ?? '')))

		const allNodes: APIGraphNode[] = []

		for (const rootSym of roots) {
			const g = await buildAPIGraph(rootSym, {
				followTypeReferences: true,
				maxNodes: 3500,
				maxDepth: 12,
				includeDocs: true,
				includeMeta: false,
				includeInitializerText: false,
				includeContainingSourceFile: false,
				includeNonPublicMembers: false,
				repoRootAbsPath: args.repoRoot,
			})
			const json = g.toJSON() as { nodes: APIGraphNode[] }
			allNodes.push(...json.nodes)
		}

		const merged = sortGraphJson({
			nodes: dedupeById(allNodes),
		})
		const filtered = sortGraphJson({
			nodes: filterExternalNodes(merged.nodes),
		})
		const enrichedNodes = args.runtimeSchemaModules.length > 0
			? await enrichRuntimeSchemaNodes({
				repoRoot: args.repoRoot,
				nodes: filtered.nodes,
				runtimeSchemaModules: args.runtimeSchemaModules,
			})
			: filtered.nodes
		const enriched = sortGraphJson({ nodes: enrichedNodes })
		const normalized = sortGraphJson({ nodes: normalizeGraphNodesForSize(enriched.nodes) })

		const outDir = path.resolve(args.outDir)
		fs.mkdirSync(outDir, { recursive: true })
		const graphPath = path.join(outDir, `${args.entryPoint}.json`)
		const declarationPath = path.join(outDir, `${args.entryPoint}.d.ts`)
		const nextGraphText = stableStringify({
			globals,
			nodes: normalized.nodes,
		})
		const nextDeclarationText = buildApiSpecDeclarationText({
			entryAbs,
			entryPoint: args.entryPoint,
			outDir,
			globalNames: globals.map((global) => global.name),
		})

		const prevGraphText = fileExists(graphPath) ? fs.readFileSync(graphPath, 'utf8') : ''
		const prevDeclarationText = fileExists(declarationPath) ? fs.readFileSync(declarationPath, 'utf8') : ''
		const wroteGraph = prevGraphText !== nextGraphText
		const wroteDeclaration = prevDeclarationText !== nextDeclarationText
		if (!wroteGraph && !wroteDeclaration) {
			const links = normalized.nodes.reduce((acc, n) => acc + (Array.isArray(n.children) ? n.children.length : 0), 0)
			return { wrote: false, outPath: outDir, nodes: normalized.nodes.length, links }
		}

		if (wroteGraph) fs.writeFileSync(graphPath, nextGraphText)
		if (wroteDeclaration) fs.writeFileSync(declarationPath, nextDeclarationText)
		const links = normalized.nodes.reduce((acc, n) => acc + (Array.isArray(n.children) ? n.children.length : 0), 0)
		return { wrote: true, outPath: outDir, nodes: normalized.nodes.length, links }
	} finally {
		// ts-morph can retain significant compiler state; dispose helps GC between entry points.
		const sourceFiles = typeof project.getSourceFiles === 'function' ? project.getSourceFiles() : []
		for (const sf of sourceFiles) {
			if (sf && typeof sf.forgetDescendants === 'function') sf.forgetDescendants()
		}
	}
}

async function main() {
	const cli = parseCliArgs(process.argv.slice(2))
	if (cli.help) {
		printHelp()
		return
	}
	const repoRoot = path.resolve(cli.root ?? process.cwd())
	const outDir = path.resolve(repoRoot, cli.outDir ?? path.join('generated', API_SPECS_DIRNAME))

	const discovered = cli.entries.length > 0
		? cli.entries.map((entry) => {
			const abs = path.resolve(repoRoot, entry)
			const rel = path.relative(repoRoot, abs).split(path.sep).join('/')
			return {
				entryPoint: path.basename(entry, '.api.ts'),
				sourcePath: rel,
			}
		})
		: discoverEntryFiles(repoRoot)
	if (discovered.length === 0) {
		console.log('No *.api.ts files discovered. Nothing to do.')
		return
	}

	let wroteCount = 0
	let failedCount = 0
	for (const e of discovered) {
		try {
			const r = await buildGraphForEntryPoint({
				repoRoot,
				outDir,
				entryPoint: e.entryPoint,
				sourcePath: e.sourcePath,
				runtimeSchemaModules: cli.runtimeSchemaModules,
			})
			if (r.wrote) wroteCount++
			console.log(
				`OK ${r.wrote ? 'WROTE' : 'SKIP '} ${e.entryPoint} -> ${path.relative(repoRoot, r.outPath)} [nodes=${r.nodes}, links=${r.links}]`,
			)
		} catch (err: any) {
			failedCount += 1
			console.error(`FAIL ${e.entryPoint} -> ${e.sourcePath}: ${String(err?.message ?? err)}`)
		}
	}

	console.log(`Done. Updated ${wroteCount}/${discovered.length} graph(s). Failed: ${failedCount}.`)
}

// Only run as a script (not when imported by tests/build).
const isDirectRun = (() => {
	const thisFile = fileURLToPath(import.meta.url)
	const entry = process.argv?.[1]
	if (!entry) return false
	return path.resolve(entry) === path.resolve(thisFile)
})()

if (isDirectRun) {
	main().catch((err) => {
		console.error(err)
		process.exitCode = 1
	})
}
