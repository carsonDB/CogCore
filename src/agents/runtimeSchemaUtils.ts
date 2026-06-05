import type { APIGraphEdge, APIGraphNode, APIGraphNodeKind } from './API.js'

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value)
}

function getCompositeSchemaEntries(schema: Record<string, unknown>): Record<string, unknown>[] {
	const entries: Record<string, unknown>[] = []
	for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
		const value = schema[key]
		if (!Array.isArray(value)) continue
		for (const entry of value) {
			if (isRecord(entry)) entries.push(entry)
		}
	}
	return entries
}

function getObjectLikeSchemas(
	schema: Record<string, unknown>,
	seen = new Set<Record<string, unknown>>(),
): Record<string, unknown>[] {
	if (seen.has(schema)) return []
	seen.add(schema)

	const variants: Record<string, unknown>[] = []
	if (isRecord(schema.properties)) variants.push(schema)
	for (const entry of getCompositeSchemaEntries(schema)) {
		variants.push(...getObjectLikeSchemas(entry, seen))
	}
	return variants
}

function normalizeSectionName(section: unknown): string | null {
	const text = String(section ?? '').trim()
	if (!text) return null
	if (text === 'summary' || text === 'required') return text
	if (/^properties\.[A-Za-z0-9_$.-]+$/.test(text)) return text
	return null
}

function getSchemaTypeLabel(schema: Record<string, unknown>): string | undefined {
	const type = schema.type
	if (typeof type === 'string' && type.trim()) return type.trim()
	if (Array.isArray(type)) {
		const labels = type.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
		if (labels.length) return labels.join(' | ')
	}
	const compositeLabels = getCompositeSchemaEntries(schema)
		.map((entry) => getSchemaTypeLabel(entry))
		.filter((label): label is string => Boolean(label))
	if (compositeLabels.length) return Array.from(new Set(compositeLabels)).join(' | ')
	if (isRecord(schema.items)) return 'array'
	if (isRecord(schema.properties)) return 'object'
	if (Array.isArray(schema.enum) && schema.enum.length) return 'enum'
	return undefined
}

function getSchemaRequiredFields(schema: Record<string, unknown>): string[] {
	const variants = getObjectLikeSchemas(schema)
	if (variants.length === 0 && !Array.isArray(schema.required)) return []
	const required = new Set<string>()
	for (const variant of variants.length > 0 ? variants : [schema]) {
		if (!Array.isArray(variant.required)) continue
		for (const entry of variant.required) {
			const name = String(entry ?? '').trim()
			if (name) required.add(name)
		}
	}
	return [...required]
}

function getSchemaProperties(schema: Record<string, unknown>): Array<[string, Record<string, unknown>]> {
	const variants = getObjectLikeSchemas(schema)
	if (variants.length === 0) return []
	const merged = new Map<string, Record<string, unknown>>()
	for (const variant of variants) {
		if (!isRecord(variant.properties)) continue
		for (const [name, value] of Object.entries(variant.properties)) {
			if (!isRecord(value) || merged.has(name)) continue
			merged.set(name, value)
		}
	}
	return [...merged.entries()]
}

function summarizeSchemaProperty(name: string, schema: Record<string, unknown>, requiredFields: Set<string>): Record<string, unknown> {
	const summary: Record<string, unknown> = {
		name,
		required: requiredFields.has(name),
	}
	const type = getSchemaTypeLabel(schema)
	if (type) summary.type = type
	if (typeof schema.description === 'string' && schema.description.trim()) summary.description = schema.description.trim()
	if (Object.prototype.hasOwnProperty.call(schema, 'default')) summary.default = schema.default
	if (Array.isArray(schema.enum) && schema.enum.length) summary.enum = schema.enum
	if (getSchemaProperties(schema).length > 0) summary.hasNestedProperties = true
	if (isRecord(schema.items)) summary.itemType = getSchemaTypeLabel(schema.items)
	return summary
}

function isMajorSchemaSection(schema: Record<string, unknown>): boolean {
	return getSchemaProperties(schema).length > 0
		|| isRecord(schema.items)
		|| Array.isArray(schema.anyOf)
		|| Array.isArray(schema.oneOf)
		|| Array.isArray(schema.allOf)
}

export function collectRuntimeSchemaSectionNames(
	schema: Record<string, unknown>,
	path: string[] = [],
	acc: string[] = ['summary', 'required'],
	seen = new Set<string>(acc),
	depth = 0,
	maxDepth = 3,
): string[] {
	if (depth >= maxDepth) return acc
	for (const [name, childSchema] of getSchemaProperties(schema)) {
		if (!isMajorSchemaSection(childSchema)) continue
		const nextPath = [...path, name]
		const sectionName = `properties.${nextPath.join('.')}`
		if (!seen.has(sectionName)) {
			seen.add(sectionName)
			acc.push(sectionName)
		}
		collectRuntimeSchemaSectionNames(childSchema, nextPath, acc, seen, depth + 1, maxDepth)
	}
	return acc
}

function resolveSchemaSection(schema: Record<string, unknown>, section: string): Record<string, unknown> | null {
	if (section === 'summary' || section === 'required') return schema
	const path = section.startsWith('properties.') ? section.slice('properties.'.length).split('.') : []
	let current: Record<string, unknown> | null = schema
	for (const part of path) {
		if (!current) return null
		const nextEntry: [string, Record<string, unknown>] | undefined = getSchemaProperties(current).find(([name]) => name === part)
		if (!nextEntry) return null
		current = nextEntry[1]
	}
	return current
}

function findClosestAvailableSection(section: string, availableSections: string[]): string | undefined {
	if (availableSections.includes(section)) return section
	if (section === 'summary' || section === 'required') return undefined
	if (!section.startsWith('properties.')) return undefined
	const parts = section.split('.')
	for (let length = parts.length - 1; length >= 2; length -= 1) {
		const candidate = parts.slice(0, length).join('.')
		if (availableSections.includes(candidate)) return candidate
	}
	return availableSections.includes('summary') ? 'summary' : undefined
}

function toSectionReuseKey(section: string): string | undefined {
	if (section === 'summary' || section === 'required') return undefined
	if (!section.startsWith('properties.')) return undefined
	return section.slice('properties.'.length)
}

export function buildRuntimeSchemaSectionPayload(
	section: string,
	schema: Record<string, unknown>,
	maxPropertiesPerSection: number,
): Record<string, unknown> {
	const payload: Record<string, unknown> = { section }
	const reuseKey = toSectionReuseKey(section)
	if (reuseKey) payload.reuseKey = reuseKey
	const type = getSchemaTypeLabel(schema)
	if (type) payload.type = type
	if (typeof schema.description === 'string' && schema.description.trim()) payload.description = schema.description.trim()

	const requiredFields = getSchemaRequiredFields(schema)
	if (requiredFields.length) payload.requiredFields = requiredFields

	const propertyEntries = getSchemaProperties(schema)
	if (propertyEntries.length) {
		const requiredFieldSet = new Set(requiredFields)
		const propertyPayloads = propertyEntries.slice(0, maxPropertiesPerSection).map(([name, childSchema]) => (
			summarizeSchemaProperty(name, childSchema, requiredFieldSet)
		))
		payload.properties = propertyPayloads
		payload.propertiesTruncated = propertyEntries.length > propertyPayloads.length
		const nestedSections = propertyEntries
			.filter(([, childSchema]) => isMajorSchemaSection(childSchema))
			.map(([name]) => section === 'summary' || section === 'required' ? `properties.${name}` : `${section}.${name}`)
		if (nestedSections.length) payload.nestedSections = nestedSections
	}

	if (isRecord(schema.items)) {
		payload.items = {
			type: getSchemaTypeLabel(schema.items),
			description: typeof schema.items.description === 'string' && schema.items.description.trim()
				? schema.items.description.trim()
				: undefined,
		}
	}
	if (Array.isArray(schema.enum) && schema.enum.length) payload.enum = schema.enum
	if (Object.prototype.hasOwnProperty.call(schema, 'default')) payload.default = schema.default
	if (typeof schema.additionalProperties === 'boolean') payload.additionalProperties = schema.additionalProperties
	return payload
}

export function buildRuntimeSchemaPayload(args: {
	type: string
	description?: string
	schema: unknown
	requestedSections?: string[]
	maxSections: number
	maxPropertiesPerSection: number
}): Record<string, unknown> {
	const rootSchema = isRecord(args.schema) ? args.schema : {}
	const availableSections = collectRuntimeSchemaSectionNames(rootSchema)
	const requestedSections = (args.requestedSections ?? [])
		.map((section) => normalizeSectionName(section))
		.filter((section): section is string => Boolean(section))
	const selectedSectionNames = requestedSections.length
		? requestedSections.filter((section, index, list) => availableSections.includes(section) && list.indexOf(section) === index)
		: availableSections.filter((section) => section !== 'summary' && section !== 'required').slice(0, args.maxSections)
	const limitedSectionNames = requestedSections.length ? selectedSectionNames.slice(0, args.maxSections) : selectedSectionNames
	const missingSections = requestedSections.filter((section) => !availableSections.includes(section))
	const closestAvailableSections = missingSections.map((section) => ({
		requested: section,
		closest: findClosestAvailableSection(section, availableSections),
	})).filter((entry) => entry.closest)
	const sections = limitedSectionNames
		.filter((section) => section !== 'summary' && section !== 'required')
		.map((section) => ({
			section,
			schema: resolveSchemaSection(rootSchema, section),
		}))
		.filter((entry): entry is { section: string; schema: Record<string, unknown> } => isRecord(entry.schema))
		.map((entry) => buildRuntimeSchemaSectionPayload(entry.section, entry.schema, args.maxPropertiesPerSection))

	return {
		type: args.type,
		description: args.description || (typeof rootSchema.description === 'string' && rootSchema.description.trim() ? rootSchema.description.trim() : undefined),
		required: getSchemaRequiredFields(rootSchema),
		availableSections,
		sections,
		missingSections,
		closestAvailableSections,
		sectionsTruncated: requestedSections.length ? selectedSectionNames.length > limitedSectionNames.length : availableSections.length - 2 > sections.length,
	}
}

function formatScalarValue(value: unknown): string {
	if (typeof value === 'string') return value
	return JSON.stringify(value)
}

function appendDoc(baseDoc: string | undefined, extraDoc: string): string {
	const base = typeof baseDoc === 'string' ? baseDoc.trim() : ''
	const extra = String(extraDoc ?? '').trim()
	if (!base) return extra
	if (!extra || extra === base) return base
	return `${base}\n\n${extra}`
}

function appendChildEdge(children: readonly APIGraphEdge[] | undefined, edge: APIGraphEdge): APIGraphEdge[] {
	const source = [...(children ?? [])]
	const key = `${edge.relationship}:${edge.id}`
	if (source.some((child) => `${child.relationship}:${child.id}` === key)) return source
	return [...source, edge]
}

function sectionIdSuffix(section: string): string {
	if (section === 'summary') return 'summary'
	if (section === 'required') return 'required'
	return section.split('.').map((part) => encodeURIComponent(part)).join('::')
}

function formatSchemaSectionDoc(type: string, payload: Record<string, unknown>): string {
	const lines: string[] = []
	const section = String(payload.section ?? 'summary')
	const title = section === 'summary' ? `Runtime schema summary for ${type}` : `Runtime schema section ${section} for ${type}`
	lines.push(title)
	const description = typeof payload.description === 'string' ? payload.description.trim() : ''
	if (description) lines.push(`Description: ${description}`)
	const nodeType = typeof payload.type === 'string' ? payload.type.trim() : ''
	if (nodeType) lines.push(`Type: ${nodeType}`)
	const requiredFields = Array.isArray(payload.requiredFields) ? payload.requiredFields.map((item) => String(item ?? '').trim()).filter(Boolean) : []
	if (requiredFields.length) lines.push(`Required fields: ${requiredFields.join(', ')}`)
	const properties = Array.isArray(payload.properties) ? payload.properties.filter(isRecord) : []
	if (properties.length) {
		lines.push('Properties:')
		for (const property of properties) {
			const name = String(property.name ?? '').trim()
			if (!name) continue
			const parts: string[] = [name]
			if (typeof property.type === 'string' && property.type.trim()) parts.push(`type=${property.type.trim()}`)
			if (property.required === true) parts.push('required')
			if (typeof property.description === 'string' && property.description.trim()) parts.push(property.description.trim())
			if (Array.isArray(property.enum) && property.enum.length) parts.push(`enum=${property.enum.map(formatScalarValue).join(', ')}`)
			if (Object.prototype.hasOwnProperty.call(property, 'default')) parts.push(`default=${formatScalarValue(property.default)}`)
			if (property.hasNestedProperties === true) parts.push('has nested properties')
			if (typeof property.itemType === 'string' && property.itemType.trim()) parts.push(`items=${property.itemType.trim()}`)
			lines.push(`- ${parts.join('; ')}`)
		}
	}
	const nestedSections = Array.isArray(payload.nestedSections) ? payload.nestedSections.map((item) => String(item ?? '').trim()).filter(Boolean) : []
	if (nestedSections.length) lines.push(`Nested sections: ${nestedSections.join(', ')}`)
	if (payload.propertiesTruncated === true) lines.push('Properties truncated for size.')
	if (Array.isArray(payload.enum) && payload.enum.length) lines.push(`Enum: ${payload.enum.map(formatScalarValue).join(', ')}`)
	if (Object.prototype.hasOwnProperty.call(payload, 'default')) lines.push(`Default: ${formatScalarValue(payload.default)}`)
	if (typeof payload.additionalProperties === 'boolean') lines.push(`Additional properties: ${payload.additionalProperties}`)
	if (isRecord(payload.items)) {
		const itemParts: string[] = []
		if (typeof payload.items.type === 'string' && payload.items.type.trim()) itemParts.push(`type=${payload.items.type.trim()}`)
		if (typeof payload.items.description === 'string' && payload.items.description.trim()) itemParts.push(payload.items.description.trim())
		if (itemParts.length) lines.push(`Items: ${itemParts.join('; ')}`)
	}
	return lines.join('\n')
}

export function buildRuntimeSchemaGraphNodes(args: {
	nodeId: string
	nodeName: string
	type: string
	schema: unknown
	description?: string
	kind?: APIGraphNodeKind
	signature?: string
	doc?: string
	meta?: Record<string, unknown>
	children?: readonly APIGraphEdge[]
	maxSections?: number
	maxPropertiesPerSection?: number
}): APIGraphNode[] {
	const maxSections = Math.max(1, args.maxSections ?? 24)
	const maxPropertiesPerSection = Math.max(1, args.maxPropertiesPerSection ?? 24)
	const payload = buildRuntimeSchemaPayload({
		type: args.type,
		description: args.description,
		schema: args.schema,
		maxSections,
		maxPropertiesPerSection,
	})
	const availableSections = Array.isArray(payload.availableSections)
		? payload.availableSections.map((item) => String(item ?? '').trim()).filter(Boolean)
		: []
	const baseChildren = [...(args.children ?? [])]
	const sectionNodes: APIGraphNode[] = []
	const sectionIds = new Map<string, string>()
	for (const section of availableSections) {
		const nodeId = `${args.nodeId}::schema::${sectionIdSuffix(section)}`
		sectionIds.set(section, nodeId)
	}
	for (const section of availableSections) {
		if (section === 'summary' || section === 'required') continue
		const sectionSchema = resolveSchemaSection(isRecord(args.schema) ? args.schema : {}, section)
		if (!sectionSchema) continue
		const sectionPayload = buildRuntimeSchemaSectionPayload(section, sectionSchema, maxPropertiesPerSection)
		const sectionId = sectionIds.get(section)
		if (!sectionId) continue
		const parentSection = section.includes('.') ? section.split('.').slice(0, -1).join('.') : ''
		const parentId = parentSection && sectionIds.has(parentSection) ? sectionIds.get(parentSection)! : args.nodeId
		if (parentId === args.nodeId) {
			baseChildren.push({ id: sectionId, relationship: 'child' })
		} else {
			const parentNode = sectionNodes.find((node) => node.id === parentId)
			if (parentNode) parentNode.children = appendChildEdge(parentNode.children, { id: sectionId, relationship: 'child' })
		}
		sectionNodes.push({
			id: sectionId,
			name: `${args.nodeName} ${section}`,
			kind: 'value',
			doc: formatSchemaSectionDoc(args.type, sectionPayload),
			meta: {
				role: 'runtimeSchemaSection',
				sourceNodeId: args.nodeId,
				runtimeSchemaType: args.type,
				section,
			},
		})
	}
	const summaryDoc = formatSchemaSectionDoc(args.type, isRecord(payload.summary) ? payload.summary : { section: 'summary' })
	const baseNode: APIGraphNode = {
		id: args.nodeId,
		name: args.nodeName,
		kind: args.kind ?? 'typeAlias',
		signature: args.signature,
		doc: appendDoc(args.doc, summaryDoc),
		meta: {
			...(args.meta ?? {}),
			runtimeSchemaType: args.type,
			runtimeSchemaSectionCount: availableSections.filter((section) => section !== 'summary' && section !== 'required').length,
		},
		children: baseChildren.length ? baseChildren.reduce<APIGraphEdge[]>((acc, edge) => appendChildEdge(acc, edge), []) : undefined,
	}
	return [baseNode, ...sectionNodes]
}

export function expandRuntimeSchemaGraphNodes(args: {
	nodes: readonly APIGraphNode[]
	maxSections?: number
	maxPropertiesPerSection?: number
}): APIGraphNode[] {
	const out: APIGraphNode[] = []
	for (const node of args.nodes) {
		const runtimeSchema = isRecord(node.meta) ? node.meta.runtimeSchema : undefined
		if (!isRecord(runtimeSchema)) {
			out.push(node)
			continue
		}
		const nextMeta = { ...(node.meta ?? {}) }
		delete nextMeta.runtimeSchema
		const type = typeof nextMeta.runtimeSchemaType === 'string' && nextMeta.runtimeSchemaType.trim()
			? nextMeta.runtimeSchemaType.trim()
			: node.name
		const description = typeof nextMeta.runtimeSchemaDescription === 'string' && nextMeta.runtimeSchemaDescription.trim()
			? nextMeta.runtimeSchemaDescription.trim()
			: undefined
		out.push(...buildRuntimeSchemaGraphNodes({
			nodeId: node.id,
			nodeName: node.name,
			type,
			schema: runtimeSchema,
			description,
			kind: node.kind,
			signature: node.signature,
			doc: node.doc,
			meta: nextMeta,
			children: node.children,
			maxSections: args.maxSections,
			maxPropertiesPerSection: args.maxPropertiesPerSection,
		}))
	}
	return out
}
