import ts from 'typescript'

import {
	loadRegisteredApiSpec,
	resolveApiSpecInput,
	type ApiSpecJson,
	type ApiSpecLoader,
} from '../agents/apiSpecRegistry.js'
import { formatNumberedIssueList, toValidationInputPreview } from '../validation/validationDiagnostics.js'
import type {
	GuardCacheEntry,
	RootSelector,
	RuntimeMethodOverload,
	RuntimeObjectSpec,
	ValidationIssue,
	ValidationResult,
} from './coreTypes.js'
import {
	buildObjectSpecFromMembers,
	getSingleNonNullableUnionBranch,
	getTypeDeclarationName,
	isPromiseReference,
	resolveFunctionOverloadsFromTypeNode,
	resolveObjectSpec,
	selectRuntimeWrappableBranch,
	selectRuntimeWrappableBranchForProperty,
	shouldWrapTypeNode,
	unwrapTypeNode,
} from './typeAnalysis.js'

export type CodeAgentApiSpecJson = ApiSpecJson & {
	nodes: Array<{
		id: string
		name: string
		kind: string
		signature?: string
		doc?: string
		meta?: Record<string, unknown>
		children?: Array<{ id: string; relationship: string }>
	}>
	globals?: Array<{ name: string; signature: string }>
	declarationText?: string
}

type CreateDeclarationRuntimeGuardArgs = RootSelector & {
	declarationText: string
}

type CreateApiSpecRuntimeGuardArgs = RootSelector & {
	apiSpec: CodeAgentApiSpecJson
}

type WrapOptions = {
	path?: string
}

const guardCache = new Map<string, GuardCacheEntry>()

const BUILTIN_TYPE_NAMES = new Set([
	'Array',
	'Boolean',
	'Date',
	'Error',
	'Function',
	'Map',
	'Math',
	'NonNullable',
	'Number',
	'Object',
	'Omit',
	'Partial',
	'Pick',
	'Promise',
	'Readonly',
	'ReadonlyArray',
	'Record',
	'Required',
	'ReturnType',
	'Set',
	'String',
	'Symbol',
	'Uint8Array',
	'unknown',
])

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value)
}

function formatIssues(issues: ValidationIssue[]): string {
	return formatNumberedIssueList(issues.map((issue) => `${issue.path}: ${issue.message}`))
}

function typeText(node: ts.TypeNode | undefined, cacheEntry?: GuardCacheEntry): string | undefined {
	if (!node) return undefined
	const text = node.getText(cacheEntry?.sourceFile)
	return text && text.length <= 240 ? text : text ? `${text.slice(0, 237)}...` : undefined
}

function validationError(path: string, issues: ValidationIssue[], input: unknown): Error {
	return new Error(
		`Runtime guard rejected call at ${path}.\n`
		+ `Issues:\n${formatIssues(issues)}\n`
		+ `Input: ${toValidationInputPreview(input, '[unserializable runtime-guard input]')}`,
	)
}

function formatUnknownPropertyKeyList(keys: Iterable<string>, max = 12): string | undefined {
	const values = [...new Set([...keys].filter(Boolean))].sort()
	if (values.length === 0) return undefined
	const visible = values.slice(0, max)
	const suffix = values.length > max ? `, ... (+${values.length - max} more)` : ''
	return `${visible.join(', ')}${suffix}`
}

function unknownPropertyError(args: {
	path: string
	prop: string
	target: object
	spec?: RuntimeObjectSpec | null
	prototypeSpec?: RuntimeObjectSpec | null
}): Error {
	const runtimeType = String((args.target as { constructor?: { name?: string } }).constructor?.name ?? '').trim() || 'Object'
	const declaredKeys = formatUnknownPropertyKeyList([
		...(args.spec?.properties.keys() ?? []),
		...(args.spec?.methods.keys() ?? []),
		...(args.prototypeSpec?.properties.keys() ?? []),
		...(args.prototypeSpec?.methods.keys() ?? []),
	])
	const ownKeys = formatUnknownPropertyKeyList(Reflect.ownKeys(args.target).filter((key): key is string => typeof key === 'string'))
	const hasRuntimeOwnProperty = Object.prototype.hasOwnProperty.call(args.target, args.prop)
	return new Error([
		`${args.path}.${args.prop}: Unknown property`,
		`Runtime type: ${runtimeType}`,
		declaredKeys ? `Known properties: ${declaredKeys}` : '',
		ownKeys ? `Runtime own keys: ${ownKeys}` : '',
		hasRuntimeOwnProperty ? `Diagnostic: "${args.prop}" exists on the runtime object but is not declared in the allowed API surface.` : '',
	].filter(Boolean).join('\n'))
}

function shouldAllowBuiltinPropertyRead(target: object, prop: string): boolean {
	if (prop === 'length') return Array.isArray(target)
	if (Array.isArray(target) && prop in Array.prototype) return true
	if (typeof target === 'function' && prop in Function.prototype) return true
	if (prop in Object.prototype) return true
	return false
}

function ensureTrailingSemicolon(text: string): string {
	const trimmed = String(text ?? '').trim()
	if (!trimmed) return trimmed
	return /[;}]$/.test(trimmed) ? trimmed : `${trimmed};`
}

function stripDeclarePrefix(text: string): string {
	return String(text ?? '').replace(/^declare\s+/, '').trim()
}

function collectReferencedTypeNames(sourceText: string): string[] {
	const text = String(sourceText ?? '').trim()
	if (!text) return []
	const sourceFile = ts.createSourceFile('runtime-guard-types.ts', text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS)
	const names = new Set<string>()
	const visit = (node: ts.Node) => {
		if (ts.isTypeReferenceNode(node)) {
			const typeName = node.typeName.getText(sourceFile).trim()
			if (typeName) names.add(typeName.split('.').pop() ?? typeName)
		}
		if (ts.isExpressionWithTypeArguments(node)) {
			const expressionText = node.expression.getText(sourceFile).trim()
			if (expressionText) names.add(expressionText.split('.').pop() ?? expressionText)
		}
		ts.forEachChild(node, visit)
	}
	ts.forEachChild(sourceFile, visit)
	return [...names]
}

function getAliasTarget(signature: string | undefined, name: string): string {
	const normalizedName = String(name ?? '').trim()
	const text = String(signature ?? '').trim()
	if (!normalizedName || !text) return ''
	const prefix = `${normalizedName}:`
	return text.startsWith(prefix) ? text.slice(prefix.length).trim() : ''
}

function renderCompositeAliasType(name: string, aliasTarget: string, memberLines: readonly string[]): string {
	if (memberLines.length === 0) return `type ${name} = ${aliasTarget}`
	return `type ${name} = ${aliasTarget} & {\n${memberLines.map((line) => `\t${line}`).join('\n')}\n}`
}

function isRenderableTypeNode(node: CodeAgentApiSpecJson['nodes'][number]): boolean {
	return node.kind === 'namespace'
		|| node.kind === 'class'
		|| node.kind === 'interface'
		|| node.kind === 'typeAlias'
		|| node.kind === 'enum'
		|| node.kind === 'unknown'
		|| node.kind === 'function'
		|| node.kind === 'value'
		|| node.kind === 'property'
}

function buildDeclarationTextFromApiSpec(apiSpec: CodeAgentApiSpecJson): string {
	if (typeof apiSpec.declarationText === 'string' && apiSpec.declarationText.trim()) {
		const declarationText = apiSpec.declarationText.trim()
		const dependsOnExternalResolution =
			/\bimport\s+type\b/.test(declarationText)
			|| declarationText.includes('__BuildApiGlobals')
			|| declarationText.includes('ReturnType<')
		if (!dependsOnExternalResolution) {
			return declarationText
		}
	}

	const nodesById = new Map(apiSpec.nodes.map((node) => [node.id, node] as const))
	const nodesByName = new Map<string, CodeAgentApiSpecJson['nodes'][number][]>()
	const typeMemberNodesByTypeId = new Map<string, CodeAgentApiSpecJson['nodes'][number][]>()
	for (const node of apiSpec.nodes) {
		if (!isRenderableTypeNode(node)) continue
		nodesByName.set(node.name, [...(nodesByName.get(node.name) ?? []), node])
		for (const edge of node.children ?? []) {
			if (edge.relationship !== 'type') continue
			typeMemberNodesByTypeId.set(edge.id, [...(typeMemberNodesByTypeId.get(edge.id) ?? []), node])
		}
	}

	const renderedNodeIds = new Set<string>()
	const queuedNames = new Set<string>()
	const pendingNames: string[] = []
	const declarationBlocks: string[] = []
	const renderedSyntheticAliases = new Set<string>()

	const enqueueTypeNames = (names: readonly string[]) => {
		for (const name of names) {
			const normalized = String(name ?? '').trim()
			if (!normalized || BUILTIN_TYPE_NAMES.has(normalized) || queuedNames.has(normalized)) continue
			queuedNames.add(normalized)
			pendingNames.push(normalized)
		}
	}

	const sortNodes = (nodes: readonly CodeAgentApiSpecJson['nodes'][number][]): CodeAgentApiSpecJson['nodes'][number][] => {
		return [...nodes].sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
	}

	const collectMemberNodes = (node: CodeAgentApiSpecJson['nodes'][number]): CodeAgentApiSpecJson['nodes'][number][] => {
		const directMembers = (node.children ?? [])
			.map((edge) => nodesById.get(edge.id))
			.filter((child): child is CodeAgentApiSpecJson['nodes'][number] => Boolean(child))
		const shouldRecoverReverseTypeMembers = node.kind === 'class' || node.kind === 'interface' || node.kind === 'unknown'
		const reverseTypeMembers = shouldRecoverReverseTypeMembers
			? (typeMemberNodesByTypeId.get(node.id) ?? []).filter((member) => member.meta?.role !== 'param')
			: []
		const members = [...directMembers, ...reverseTypeMembers]
		const seen = new Set<string>()
		return sortNodes(members.filter((member) => {
			if (seen.has(member.id)) return false
			seen.add(member.id)
			return member.kind === 'method' || member.kind === 'property' || member.kind === 'value' || member.kind === 'function'
		}))
	}

	const pickPreferred = (nodes: readonly CodeAgentApiSpecJson['nodes'][number][]): CodeAgentApiSpecJson['nodes'][number] | undefined => {
		if (!nodes.length) return undefined
		return [...nodes].sort((left, right) => {
			const leftScore = (left.children?.length ?? 0) + (left.kind === 'namespace' ? 2 : 0) + (left.kind === 'interface' ? 1 : 0)
			const rightScore = (right.children?.length ?? 0) + (right.kind === 'namespace' ? 2 : 0) + (right.kind === 'interface' ? 1 : 0)
			return rightScore - leftScore || left.id.localeCompare(right.id)
		})[0]
	}

	const resolveSyntheticAliasTarget = (name: string): string | undefined => {
		const prefixes = ['PptxEditor', 'Pptx']
		for (const prefix of prefixes) {
			if (!name.startsWith(prefix) || name.length <= prefix.length) continue
			const targetName = name.slice(prefix.length)
			if ((nodesByName.get(targetName) ?? []).length > 0) return targetName
		}
		return undefined
	}

	const renderNode = (node: CodeAgentApiSpecJson['nodes'][number], nestedInNamespace: boolean): string => {
		if (renderedNodeIds.has(node.id)) return ''
		renderedNodeIds.add(node.id)
		const children = sortNodes((node.children ?? [])
			.map((edge) => nodesById.get(edge.id))
			.filter((child): child is CodeAgentApiSpecJson['nodes'][number] => Boolean(child)))

		if (node.kind === 'namespace') {
			const lines = children.map((child) => {
				if (child.kind === 'namespace') return renderNode(child, true)
				if (child.kind === 'class' || child.kind === 'interface' || child.kind === 'typeAlias' || child.kind === 'unknown' || child.kind === 'enum') {
					return stripDeclarePrefix(renderNode(child, false))
				}
				if (child.kind === 'function') {
					const signature = String(child.signature ?? '').trim()
					return signature ? ensureTrailingSemicolon(`function ${signature}`) : ''
				}
				const aliasTarget = getAliasTarget(child.signature, child.name)
				if (aliasTarget) return ensureTrailingSemicolon(`const ${child.name}: ${aliasTarget}`)
				const signature = String(child.signature ?? '').trim()
				return signature ? ensureTrailingSemicolon(signature) : ''
			}).filter(Boolean)
			const prefix = nestedInNamespace ? 'namespace' : 'declare namespace'
			if (lines.length === 0) return `${prefix} ${node.name} {}`
			return `${prefix} ${node.name} {\n${lines.map((line) => line.split('\n').map((part) => part ? `\t${part}` : part).join('\n')).join('\n\n')}\n}`
		}

		const memberLines = collectMemberNodes(node)
			.map((child) => {
				const rawSignature = String(child.signature ?? child.name).trim()
				const normalizedSignature = (child.kind === 'property' || child.kind === 'value')
					? rawSignature.replace(/^([A-Za-z_$][\w$]*)\s*:\s*(.+)\s+\|\s+undefined$/, '$1?: $2')
					: rawSignature
				return ensureTrailingSemicolon(normalizedSignature)
			})
			.filter(Boolean)
		const aliasTarget = getAliasTarget(node.signature, node.name)

		if (node.kind === 'function') {
			const signature = String(node.signature ?? '').trim()
			return signature ? ensureTrailingSemicolon(`declare function ${signature}`) : ''
		}
		if (node.kind === 'class') {
			if (memberLines.length === 0) return `declare class ${node.name} {}`
			return `declare class ${node.name} {\n${memberLines.map((line) => `\t${line}`).join('\n')}\n}`
		}
		if (node.kind === 'typeAlias') {
			if (aliasTarget) return renderCompositeAliasType(node.name, aliasTarget, memberLines)
			if (memberLines.length > 0) return `interface ${node.name} {\n${memberLines.map((line) => `\t${line}`).join('\n')}\n}`
			return `type ${node.name} = unknown`
		}
		if (node.kind === 'interface' || node.kind === 'unknown') {
			if (aliasTarget) return renderCompositeAliasType(node.name, aliasTarget, memberLines)
			if (memberLines.length > 0) return `interface ${node.name} {\n${memberLines.map((line) => `\t${line}`).join('\n')}\n}`
			return `type ${node.name} = unknown`
		}
		if (node.kind === 'enum') return `declare enum ${node.name} {}`
		if (aliasTarget) return ensureTrailingSemicolon(`declare const ${node.name}: ${aliasTarget}`)
		return ''
	}

	const globalDeclarations: string[] = ['declare const log: (...args: unknown[]) => void']
	for (const global of apiSpec.globals ?? []) {
		const name = String(global?.name ?? '').trim()
		if (!name) continue
		const signature = String(global?.signature ?? '').trim() || 'unknown'
		globalDeclarations.push(`declare const ${name}: ${signature}`)
		enqueueTypeNames(collectReferencedTypeNames(`type __RuntimeGuardGlobal_${name} = ${signature}`))
	}

	while (pendingNames.length > 0) {
		const nextName = pendingNames.shift() ?? ''
		const node = pickPreferred(nodesByName.get(nextName) ?? [])
		if (!node) {
			const aliasTarget = resolveSyntheticAliasTarget(nextName)
			if (aliasTarget && !renderedSyntheticAliases.has(nextName)) {
				renderedSyntheticAliases.add(nextName)
				declarationBlocks.push(`type ${nextName} = ${aliasTarget}`)
				enqueueTypeNames([aliasTarget])
			}
			continue
		}
		if (renderedNodeIds.has(node.id)) continue
		const block = renderNode(node, false)
		if (!block.trim()) continue
		declarationBlocks.push(block)
		enqueueTypeNames(collectReferencedTypeNames(block))
	}

	return [...declarationBlocks, ...globalDeclarations, '']
		.filter((block) => typeof block === 'string' && block.trim().length > 0)
		.join('\n\n')
}

function createCacheEntry(declarationText: string): GuardCacheEntry {
	const sourceFile = ts.createSourceFile('runtime-guard.d.ts', declarationText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS)
	const typeDeclarations = new Map<string, ts.TypeAliasDeclaration | ts.InterfaceDeclaration | ts.ClassDeclaration | ts.EnumDeclaration>()
	const functionDeclarations = new Map<string, ts.FunctionDeclaration[]>()
	const globalTypes = new Map<string, ts.TypeNode>()

	const collectVariableDeclarations = (statement: ts.VariableStatement) => {
		for (const declaration of statement.declarationList.declarations) {
			if (!ts.isIdentifier(declaration.name) || !declaration.type) continue
			globalTypes.set(declaration.name.text, declaration.type)
		}
	}

	const visitStatement = (statement: ts.Statement) => {
		if (ts.isFunctionDeclaration(statement) && statement.name?.text) {
			functionDeclarations.set(statement.name.text, [...(functionDeclarations.get(statement.name.text) ?? []), statement])
			return
		}
		if (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) {
			if (statement.name?.text) {
				typeDeclarations.set(statement.name.text, statement)
			}
			return
		}
		if (ts.isVariableStatement(statement)) {
			collectVariableDeclarations(statement)
			return
		}
		if (ts.isModuleDeclaration(statement) && statement.name.text === 'global') {
			const body = statement.body
			if (!body || !ts.isModuleBlock(body)) return
			for (const child of body.statements) {
				if (!ts.isVariableStatement(child)) continue
				collectVariableDeclarations(child)
			}
		}
	}

	for (const statement of sourceFile.statements) visitStatement(statement)
	return { sourceFile, typeDeclarations, functionDeclarations, globalTypes }
}

function getCacheEntry(declarationText: string): GuardCacheEntry {
	const key = declarationText
	const cached = guardCache.get(key)
	if (cached) return cached
	const entry = createCacheEntry(declarationText)
	guardCache.set(key, entry)
	return entry
}

function getOverloadArityBounds(overload: RuntimeMethodOverload): { requiredCount: number; maxCount: number } {
	const requiredCount = overload.parameters.filter((parameter) => !parameter.optional && !parameter.rest).length
	const restParameter = overload.parameters.find((parameter) => parameter.rest)
	const maxCount = restParameter ? Number.POSITIVE_INFINITY : overload.parameters.length
	return { requiredCount, maxCount }
}

function getArityDistance(argsLength: number, overload: RuntimeMethodOverload): number {
	const { requiredCount, maxCount } = getOverloadArityBounds(overload)
	if (argsLength < requiredCount) return requiredCount - argsLength
	if (argsLength > maxCount) return argsLength - maxCount
	return 0
}

function getLiteralCandidates(typeNode: ts.TypeNode | undefined, cacheEntry: GuardCacheEntry, seen = new Set<string>()): unknown[] | null {
	if (!typeNode) return null
	const current = unwrapTypeNode(typeNode)
	if (ts.isLiteralTypeNode(current)) {
		if (ts.isStringLiteral(current.literal) || ts.isNumericLiteral(current.literal)) return [current.literal.text]
		if (current.literal.kind === ts.SyntaxKind.TrueKeyword) return [true]
		if (current.literal.kind === ts.SyntaxKind.FalseKeyword) return [false]
		return null
	}
	if (ts.isUnionTypeNode(current)) {
		const values: unknown[] = []
		for (const branch of current.types) {
			const branchValues = getLiteralCandidates(branch, cacheEntry, seen)
			if (!branchValues) return null
			values.push(...branchValues)
		}
		return values
	}
	if (ts.isTypeReferenceNode(current)) {
		const name = current.typeName.getText()
		if (seen.has(name)) return null
		seen.add(name)
		const declaration = cacheEntry.typeDeclarations.get(name)
		if (declaration && ts.isTypeAliasDeclaration(declaration)) {
			return getLiteralCandidates(declaration.type, cacheEntry, seen)
		}
	}
	return null
}

function getLeadingLiteralMatchCount(args: unknown[], overload: RuntimeMethodOverload, cacheEntry: GuardCacheEntry): number {
	let matches = 0
	for (let index = 0; index < Math.min(args.length, overload.parameters.length); index += 1) {
		const candidates = getLiteralCandidates(overload.parameters[index]?.type, cacheEntry)
		if (!candidates || candidates.length === 0) break
		if (candidates.some((candidate) => Object.is(candidate, args[index]))) {
			matches += 1
			continue
		}
		break
	}
	return matches
}

function validateArgs(
	args: unknown[],
	overloads: RuntimeMethodOverload[],
	path: string,
	cacheEntry: GuardCacheEntry,
): ValidationResult {
	const overloadFailures: Array<{
		issues: ValidationIssue[]
		arityDistance: number
		leadingLiteralMatches: number
	}> = []
	for (const overload of overloads) {
		const issues = validateOverloadArgs(args, overload, path, cacheEntry)
		if (issues.length === 0) return { ok: true, overload }
		overloadFailures.push({
			issues,
			arityDistance: getArityDistance(args.length, overload),
			leadingLiteralMatches: getLeadingLiteralMatchCount(args, overload, cacheEntry),
		})
	}
	const bestIssues = overloadFailures.sort((left, right) => {
		if (left.leadingLiteralMatches !== right.leadingLiteralMatches) return right.leadingLiteralMatches - left.leadingLiteralMatches
		if (left.arityDistance !== right.arityDistance) return left.arityDistance - right.arityDistance
		return left.issues.length - right.issues.length
	})[0]?.issues ?? [{ path, message: 'No matching overload.' }]
	return { ok: false, issues: bestIssues }
}

function validateOverloadArgs(
	args: unknown[],
	overload: RuntimeMethodOverload,
	path: string,
	cacheEntry: GuardCacheEntry,
): ValidationIssue[] {
	const issues: ValidationIssue[] = []
	const parameters = overload.parameters
	const { requiredCount, maxCount } = getOverloadArityBounds(overload)
	const restParameter = parameters.find((parameter) => parameter.rest)
	if (args.length < requiredCount || args.length > maxCount) {
		issues.push({
			path,
			message: `Expected ${restParameter ? `at least ${requiredCount}` : `${requiredCount}-${parameters.length}`} argument(s), received ${args.length}.`,
		})
		return issues
	}

	for (let index = 0; index < parameters.length; index += 1) {
		const parameter = parameters[index]!
		if (parameter.rest) {
			const restElementType = getArrayElementTypeNode(parameter.type) ?? parameter.type
			for (let restIndex = index; restIndex < args.length; restIndex += 1) {
				issues.push(...validateValue(args[restIndex], restElementType, `${path}.${parameter.name}[${restIndex - index}]`, cacheEntry))
			}
			return issues
		}
		if (index >= args.length) {
			if (!parameter.optional) {
				issues.push({ path: `${path}.${parameter.name}`, message: 'Argument is required.' })
			}
			continue
		}
		issues.push(...validateValue(args[index], parameter.type, `${path}.${parameter.name}`, cacheEntry))
	}

	return issues
}

function validateValue(
	value: unknown,
	typeNode: ts.TypeNode | undefined,
	path: string,
	cacheEntry: GuardCacheEntry,
): ValidationIssue[] {
	if (!typeNode) return []
	const current = unwrapTypeNode(typeNode)

	switch (current.kind) {
		case ts.SyntaxKind.AnyKeyword:
		case ts.SyntaxKind.UnknownKeyword:
		case ts.SyntaxKind.ObjectKeyword:
			return []
		case ts.SyntaxKind.StringKeyword:
			return typeof value === 'string' ? [] : [{ path, message: `Expected string, received ${describeValueType(value)}.` }]
		case ts.SyntaxKind.NumberKeyword:
			return typeof value === 'number' && Number.isFinite(value) ? [] : [{ path, message: `Expected finite number, received ${describeValueType(value)}.` }]
		case ts.SyntaxKind.BooleanKeyword:
			return typeof value === 'boolean' ? [] : [{ path, message: `Expected boolean, received ${describeValueType(value)}.` }]
		case ts.SyntaxKind.VoidKeyword:
		case ts.SyntaxKind.UndefinedKeyword:
			return typeof value === 'undefined' ? [] : [{ path, message: `Expected undefined, received ${describeValueType(value)}.` }]
		case ts.SyntaxKind.NullKeyword:
			return value === null ? [] : [{ path, message: `Expected null, received ${describeValueType(value)}.` }]
		case ts.SyntaxKind.NeverKeyword:
			return [{ path, message: 'Value is not assignable to never.' }]
		default:
			break
	}

	if (ts.isLiteralTypeNode(current)) return validateLiteralValue(value, current, path)
	if (ts.isArrayTypeNode(current)) return validateArrayValue(value, current.elementType, path, cacheEntry)
	if (ts.isTupleTypeNode(current)) return validateTupleValue(value, current, path, cacheEntry)
	if (ts.isUnionTypeNode(current)) return validateUnionValue(value, current, path, cacheEntry)
	if (ts.isIntersectionTypeNode(current)) return current.types.flatMap((branch) => validateValue(value, branch, path, cacheEntry))
	if (ts.isTypeLiteralNode(current)) return validateObjectValue(value, current, path, cacheEntry)
	if (ts.isFunctionTypeNode(current) || ts.isConstructorTypeNode(current)) {
		return typeof value === 'function' ? [] : [{ path, message: `Expected function, received ${describeValueType(value)}.` }]
	}
	if (ts.isTypeReferenceNode(current)) return validateTypeReferenceValue(value, current, path, cacheEntry)
	return []
}

function validateLiteralValue(value: unknown, node: ts.LiteralTypeNode, path: string): ValidationIssue[] {
	if (ts.isStringLiteral(node.literal)) {
		return value === node.literal.text ? [] : [{ path, message: `Expected literal "${node.literal.text}", received ${buildValuePreview(value)}.` }]
	}
	if (ts.isNumericLiteral(node.literal)) {
		return value === Number(node.literal.text) ? [] : [{ path, message: `Expected literal ${node.literal.text}, received ${buildValuePreview(value)}.` }]
	}
	if (node.literal.kind === ts.SyntaxKind.TrueKeyword) return value === true ? [] : [{ path, message: `Expected literal true, received ${buildValuePreview(value)}.` }]
	if (node.literal.kind === ts.SyntaxKind.FalseKeyword) return value === false ? [] : [{ path, message: `Expected literal false, received ${buildValuePreview(value)}.` }]
	return []
}

function validateArrayValue(value: unknown, elementType: ts.TypeNode, path: string, cacheEntry: GuardCacheEntry): ValidationIssue[] {
	if (!Array.isArray(value)) return [{ path, message: `Expected array, received ${describeValueType(value)}.` }]
	return value.flatMap((entry, index) => validateValue(entry, elementType, `${path}[${index}]`, cacheEntry))
}

function validateTupleValue(value: unknown, node: ts.TupleTypeNode, path: string, cacheEntry: GuardCacheEntry): ValidationIssue[] {
	if (!Array.isArray(value)) return [{ path, message: `Expected tuple/array, received ${describeValueType(value)}.` }]
	const issues: ValidationIssue[] = []
	const elements = node.elements
	let restIndex = -1
	const requiredCount = elements.filter((element, index) => {
		if (ts.isRestTypeNode(element)) {
			restIndex = index
			return false
		}
		return !(ts.isNamedTupleMember(element) && element.questionToken)
	}).length
	const maxCount = restIndex >= 0 ? Number.POSITIVE_INFINITY : elements.length
	if (value.length < requiredCount || value.length > maxCount) {
		return [{ path, message: `Expected tuple length ${restIndex >= 0 ? `>= ${requiredCount}` : `${requiredCount}-${elements.length}`}, received ${value.length}.` }]
	}
	for (let index = 0; index < elements.length; index += 1) {
		const element = elements[index]!
		if (ts.isRestTypeNode(element)) {
			for (let rest = index; rest < value.length; rest += 1) {
				issues.push(...validateValue(value[rest], element.type, `${path}[${rest}]`, cacheEntry))
			}
			break
		}
		const elementType = ts.isNamedTupleMember(element) ? element.type : element
		if (index >= value.length) {
			if (!(ts.isNamedTupleMember(element) && element.questionToken)) {
				issues.push({ path: `${path}[${index}]`, message: 'Tuple element is required.' })
			}
			continue
		}
		issues.push(...validateValue(value[index], elementType, `${path}[${index}]`, cacheEntry))
	}
	return issues
}

function validateUnionValue(value: unknown, node: ts.UnionTypeNode, path: string, cacheEntry: GuardCacheEntry): ValidationIssue[] {
	const branches = node.types.map((branch) => ({
		branch,
		issues: validateValue(value, branch, path, cacheEntry),
	}))
	if (branches.some((entry) => entry.issues.length === 0)) return []
	const best = branches.sort((left, right) => {
		const leftCompatible = isBroadlyCompatibleWithType(value, left.branch, cacheEntry) ? 0 : 1
		const rightCompatible = isBroadlyCompatibleWithType(value, right.branch, cacheEntry) ? 0 : 1
		if (leftCompatible !== rightCompatible) return leftCompatible - rightCompatible
		return left.issues.length - right.issues.length
	})[0]
	const expected = node.types.map((branch) => typeText(branch, cacheEntry)).filter(Boolean).join(' | ')
	if (!best) return expected ? [{ path, message: `Expected one of: ${expected}.` }] : []
	return best.issues.map((issue, index) => index === 0 && expected
		? { ...issue, message: `${issue.message} Expected one of: ${expected}.` }
		: issue)
}

function isBroadlyCompatibleWithType(value: unknown, node: ts.TypeNode, cacheEntry: GuardCacheEntry): boolean {
	const current = unwrapTypeNode(node)
	if (ts.isTypeReferenceNode(current)) {
		const name = current.typeName.getText()
		if (name === 'Array' || name === 'ReadonlyArray') return Array.isArray(value)
		if (name === 'Record') return isRecord(value)
		if (name === 'Partial' || name === 'Readonly' || name === 'Required' || name === 'NonNullable') {
			const inner = current.typeArguments?.[0]
			return inner ? isBroadlyCompatibleWithType(value, inner, cacheEntry) : true
		}
		const declaration = cacheEntry.typeDeclarations.get(name)
		if (declaration && ts.isTypeAliasDeclaration(declaration)) {
			return isBroadlyCompatibleWithType(value, declaration.type, cacheEntry)
		}
		if (declaration && (ts.isInterfaceDeclaration(declaration) || ts.isClassDeclaration(declaration))) {
			return isRecord(value) || typeof value === 'function'
		}
	}
	if (ts.isTypeLiteralNode(current) || ts.isIntersectionTypeNode(current)) return isRecord(value) || typeof value === 'function'
	if (ts.isArrayTypeNode(current) || ts.isTupleTypeNode(current)) return Array.isArray(value)
	if (ts.isUnionTypeNode(current)) return current.types.some((branch) => isBroadlyCompatibleWithType(value, branch, cacheEntry))
	if (current.kind === ts.SyntaxKind.StringKeyword) return typeof value === 'string'
	if (current.kind === ts.SyntaxKind.NumberKeyword) return typeof value === 'number'
	if (current.kind === ts.SyntaxKind.BooleanKeyword) return typeof value === 'boolean'
	if (current.kind === ts.SyntaxKind.NullKeyword) return value === null
	if (current.kind === ts.SyntaxKind.UndefinedKeyword || current.kind === ts.SyntaxKind.VoidKeyword) return typeof value === 'undefined'
	return true
}

function validateObjectValue(value: unknown, node: ts.TypeLiteralNode, path: string, cacheEntry: GuardCacheEntry): ValidationIssue[] {
	const spec = buildObjectSpecFromMembers(node.members, cacheEntry, new Set())
	return validateObjectAgainstSpec(value, spec, path, cacheEntry)
}

function validateTypeReferenceValue(
	value: unknown,
	node: ts.TypeReferenceNode,
	path: string,
	cacheEntry: GuardCacheEntry,
): ValidationIssue[] {
	const name = node.typeName.getText()
	if (name === 'Array' || name === 'ReadonlyArray') {
		const inner = node.typeArguments?.[0]
		return inner ? validateArrayValue(value, inner, path, cacheEntry) : []
	}
	if (name === 'Promise') {
		return value && typeof (value as { then?: unknown }).then === 'function'
			? []
			: [{ path, message: `Expected Promise-like value, received ${describeValueType(value)}.` }]
	}
	if (name === 'Record') {
		const valueType = node.typeArguments?.[1]
		if (!isRecord(value)) return [{ path, message: `Expected object record, received ${describeValueType(value)}.` }]
		if (!valueType) return []
		return Object.entries(value).flatMap(([key, entry]) => validateValue(entry, valueType, `${path}.${key}`, cacheEntry))
	}
	if (name === 'Partial' || name === 'Readonly' || name === 'Required' || name === 'NonNullable') {
		const inner = node.typeArguments?.[0]
		return inner ? validateValue(value, inner, path, cacheEntry) : []
	}
	const declaration = cacheEntry.typeDeclarations.get(name)
	if (!declaration) return []
	if (ts.isEnumDeclaration(declaration)) {
		const enumValues = declaration.members.map((member) => {
			if (member.initializer && ts.isStringLiteral(member.initializer)) return member.initializer.text
			if (member.initializer && ts.isNumericLiteral(member.initializer)) return Number(member.initializer.text)
			return member.name.getText()
		})
		return enumValues.includes(value as never) ? [] : [{ path, message: `Expected enum ${name}, received ${buildValuePreview(value)}.` }]
	}
	if (ts.isTypeAliasDeclaration(declaration)) return validateValue(value, declaration.type, path, cacheEntry)
	if (ts.isInterfaceDeclaration(declaration) || ts.isClassDeclaration(declaration)) {
		const spec = buildObjectSpecFromMembers(declaration.members, cacheEntry, new Set())
		return validateObjectAgainstSpec(value, spec, path, cacheEntry)
	}
	return []
}

function validateObjectAgainstSpec(
	value: unknown,
	spec: RuntimeObjectSpec,
	path: string,
	cacheEntry: GuardCacheEntry,
): ValidationIssue[] {
	if (!isRecord(value) && typeof value !== 'function') {
		return [{ path, message: `Expected object, received ${describeValueType(value)}.` }]
	}
	const record = value as Record<string, unknown>
	const issues: ValidationIssue[] = []
	const allowedKeys = new Set([
		...spec.properties.keys(),
		...spec.methods.keys(),
	])
	for (const [name, property] of spec.properties) {
		if (!Object.prototype.hasOwnProperty.call(record, name)) {
			if (!property.optional) issues.push({ path: `${path}.${name}`, message: 'Property is required.' })
			continue
		}
		issues.push(...validateValue(record[name], property.type, `${path}.${name}`, cacheEntry))
	}
	for (const [key] of Object.entries(record)) {
		if (!allowedKeys.has(key)) {
			if (!spec.indexSignature) {
				issues.push({ path: `${path}.${key}`, message: 'Unknown key.' })
				continue
			}
			issues.push(...validateValue(record[key], spec.indexSignature.valueType, `${path}.${key}`, cacheEntry))
		}
	}
	return issues
}

function describeValueType(value: unknown): string {
	if (value === null) return 'null'
	if (Array.isArray(value)) return 'array'
	return typeof value
}

function buildValuePreview(value: unknown): string {
	if (typeof value === 'string') return `"${value}"`
	if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) return String(value)
	return describeValueType(value)
}

function wrapResultIfNeeded(
	result: unknown,
	typeNode: ts.TypeNode | undefined,
	path: string,
	state: RuntimeTypeGuardState,
	allowUnknownPropertyReads = false,
): unknown {
	if (!typeNode || result === null || result === undefined) return result
	const current = unwrapTypeNode(typeNode)
	if (Array.isArray(result)) {
		const elementType = getArrayElementTypeNode(current)
		if (elementType && shouldWrapTypeNode(elementType, state.cacheEntry)) {
			return state.wrapArray(result, elementType, path, allowUnknownPropertyReads)
		}
	}
	if (isPromiseReference(current) && result && typeof (result as PromiseLike<unknown>).then === 'function') {
		const inner = current.typeArguments?.[0]
		if (!inner || !shouldWrapTypeNode(inner, state.cacheEntry)) return result
		return Promise.resolve(result).then((resolved) => wrapResultIfNeeded(resolved, inner, path, state, allowUnknownPropertyReads))
	}
	const unionBranch = ts.isUnionTypeNode(current) ? getSingleNonNullableUnionBranch(current) : undefined
	const effective = unionBranch ?? selectRuntimeWrappableBranch(result, current, state.cacheEntry) ?? current
	if (!shouldWrapTypeNode(effective, state.cacheEntry)) return result
	if (!result || (typeof result !== 'object' && typeof result !== 'function')) return result
	return state.wrap(result as object, current, path, allowUnknownPropertyReads)
}

type RuntimeTypeGuardState = {
	cacheEntry: GuardCacheEntry
	proxiesByTarget: WeakMap<object, Map<string, unknown>>
	wrappedFunctionsByTarget: WeakMap<Function, Map<string, unknown>>
	wrap: (target: object, typeNode: ts.TypeNode, path: string, allowUnknownPropertyReads?: boolean) => unknown
	wrapArray: (target: unknown[], elementType: ts.TypeNode, path: string, allowUnknownPropertyReads?: boolean) => unknown
	wrapCallback: (callback: Function, typeNode: ts.TypeNode, path: string, allowUnknownPropertyReads?: boolean) => unknown
}

function getArrayElementTypeNode(typeNode: ts.TypeNode | undefined): ts.TypeNode | undefined {
	if (!typeNode) return undefined
	const current = unwrapTypeNode(typeNode)
	if (ts.isArrayTypeNode(current)) return current.elementType
	if (ts.isTypeReferenceNode(current)) {
		const name = current.typeName.getText()
		if (name === 'Array' || name === 'ReadonlyArray') return current.typeArguments?.[0]
	}
	const unionBranch = ts.isUnionTypeNode(current) ? getSingleNonNullableUnionBranch(current) : undefined
	return unionBranch ? getArrayElementTypeNode(unionBranch) : undefined
}

function isArrayIndexProperty(prop: string): boolean {
	return /^(0|[1-9]\d*)$/.test(prop)
}

function createState(cacheEntry: GuardCacheEntry): RuntimeTypeGuardState {
	const proxiesByTarget = new WeakMap<object, Map<string, unknown>>()
	const wrappedFunctionsByTarget = new WeakMap<Function, Map<string, unknown>>()
	const prototypeSpecCache = new WeakMap<object, RuntimeObjectSpec | null>()

	const mergeObjectSpecs = (primary: RuntimeObjectSpec, fallback: RuntimeObjectSpec): RuntimeObjectSpec => {
		const merged: RuntimeObjectSpec = {
			properties: new Map(primary.properties),
			methods: new Map([...primary.methods].map(([name, overloads]) => [name, [...overloads]])),
			indexSignature: primary.indexSignature,
		}
		for (const [name, property] of fallback.properties) {
			if (!merged.properties.has(name)) merged.properties.set(name, property)
		}
		for (const [name, overloads] of fallback.methods) {
			if (!merged.methods.has(name)) merged.methods.set(name, [...overloads])
		}
		if (!merged.indexSignature && fallback.indexSignature) merged.indexSignature = fallback.indexSignature
		return merged
	}

	const getRuntimePrototypeSpec = (target: object): RuntimeObjectSpec | null => {
		const cached = prototypeSpecCache.get(target)
		if (typeof cached !== 'undefined') return cached

		let merged: RuntimeObjectSpec | null = null
		let currentProto = Object.getPrototypeOf(target)
		while (currentProto && currentProto !== Object.prototype && currentProto !== Function.prototype) {
			const ctor = (currentProto as { constructor?: { name?: string } }).constructor
			const name = String(ctor?.name ?? '').trim()
			if (name) {
				const declaration = cacheEntry.typeDeclarations.get(name)
				if (declaration && (ts.isInterfaceDeclaration(declaration) || ts.isClassDeclaration(declaration))) {
					const spec = buildObjectSpecFromMembers(declaration.members, cacheEntry, new Set())
					merged = merged ? mergeObjectSpecs(merged, spec) : spec
				}
			}
			currentProto = Object.getPrototypeOf(currentProto)
		}

		prototypeSpecCache.set(target, merged)
		return merged
	}

	const wrapArgumentIfNeeded = (
		value: unknown,
		typeNode: ts.TypeNode | undefined,
		path: string,
		allowUnknownPropertyReads: boolean,
	): unknown => {
		if (!typeNode || value === null || value === undefined) return value
		const current = unwrapTypeNode(typeNode)
		const unionBranch = ts.isUnionTypeNode(current) ? getSingleNonNullableUnionBranch(current) : undefined
		const effective = unionBranch ?? current
		if (resolveFunctionOverloadsFromTypeNode(effective, cacheEntry)?.length) {
			return typeof value === 'function'
				? state.wrapCallback(value, effective, path, false) as unknown
				: value
		}
		if (!shouldWrapTypeNode(effective, cacheEntry)) return value
		if (!value || (typeof value !== 'object' && typeof value !== 'function')) return value
		return state.wrap(value as object, effective, path, allowUnknownPropertyReads)
	}

	const wrapCallback = (callback: Function, typeNode: ts.TypeNode, path: string, allowUnknownPropertyReads = false): unknown => {
		const typeKey = `${typeNode.getText()}:${allowUnknownPropertyReads ? 'host-read' : 'strict'}`
		const cached = wrappedFunctionsByTarget.get(callback)?.get(typeKey)
		if (cached) return cached

		const overloads = resolveFunctionOverloadsFromTypeNode(typeNode, cacheEntry)
		if (!overloads?.length) return callback
		const wrappedCallback = function (this: unknown, ...args: unknown[]) {
			const validation = validateArgs(args, overloads, `${path}()`, cacheEntry)
			if (!validation.ok) throw validationError(`${path}()`, validation.issues, args)
			const preparedArgs = validation.overload.parameters.map((parameter, index) => {
				if (parameter.rest) {
					const restElementType = getArrayElementTypeNode(parameter.type) ?? parameter.type
					return args.slice(index).map((entry, restIndex) => wrapArgumentIfNeeded(
						entry,
						restElementType,
						`${path}().${parameter.name}[${restIndex}]`,
						allowUnknownPropertyReads,
					))
				}
				return wrapArgumentIfNeeded(args[index], parameter.type, `${path}().${parameter.name}`, allowUnknownPropertyReads)
			}).flat()
			const result = Reflect.apply(callback, this, preparedArgs)
			return wrapResultIfNeeded(result, validation.overload.returnType, `${path}()`, state)
		}

		const callbackMap = wrappedFunctionsByTarget.get(callback) ?? new Map<string, unknown>()
		callbackMap.set(typeKey, wrappedCallback)
		wrappedFunctionsByTarget.set(callback, callbackMap)
		return wrappedCallback
	}

	const wrapArray = (target: unknown[], elementType: ts.TypeNode, path: string, allowUnknownPropertyReads = false): unknown => {
		const typeKey = `array:${elementType.getText()}:${allowUnknownPropertyReads ? 'host-read' : 'strict'}`
		const cached = proxiesByTarget.get(target)?.get(typeKey)
		if (cached) return cached

		const proxy = new Proxy(target, {
			get(currentTarget, prop, receiver) {
				if (typeof prop === 'string' && isArrayIndexProperty(prop)) {
					const raw = Reflect.get(currentTarget, prop, receiver)
					return wrapResultIfNeeded(raw, elementType, `${path}[${prop}]`, state, allowUnknownPropertyReads)
				}
				if (prop === Symbol.iterator) {
					return function* wrappedIterator() {
						for (let index = 0; index < currentTarget.length; index += 1) {
							yield wrapResultIfNeeded(currentTarget[index], elementType, `${path}[${index}]`, state, allowUnknownPropertyReads)
						}
					}
				}
				return Reflect.get(currentTarget, prop, receiver)
			},
			set(currentTarget, prop, value, receiver) {
				if (typeof prop === 'string' && isArrayIndexProperty(prop)) {
					const issues = validateValue(value, elementType, `${path}[${prop}]`, cacheEntry)
					if (issues.length > 0) throw validationError(`${path}[${prop}]`, issues, value)
				}
				return Reflect.set(currentTarget, prop, value, receiver)
			},
		})

		const proxyMap = proxiesByTarget.get(target) ?? new Map<string, unknown>()
		proxyMap.set(typeKey, proxy)
		proxiesByTarget.set(target, proxyMap)
		return proxy
	}

	const wrap = (target: object, typeNode: ts.TypeNode, path: string, allowUnknownPropertyReads = false): unknown => {
		const selectedTypeNode = resolveObjectSpec(typeNode, cacheEntry)
			? typeNode
			: selectRuntimeWrappableBranch(target, typeNode, cacheEntry) ?? typeNode
		const spec = resolveObjectSpec(selectedTypeNode, cacheEntry)
		if (!spec) return target
		const typeKey = `${typeNode.getText()}:${allowUnknownPropertyReads ? 'host-read' : 'strict'}`
		const cached = proxiesByTarget.get(target)?.get(typeKey)
		if (cached) return cached

		const methodCache = new Map<PropertyKey, unknown>()
		const proxy = new Proxy(target, {
			get(currentTarget, prop, receiver) {
				if (typeof prop !== 'string') return Reflect.get(currentTarget, prop, receiver)
				const descriptor = Reflect.getOwnPropertyDescriptor(currentTarget, prop)
				const raw = Reflect.get(currentTarget, prop, currentTarget)
				const fallbackBranch = (!spec.methods.has(prop) && !spec.properties.has(prop) && !spec.indexSignature)
					? selectRuntimeWrappableBranchForProperty(currentTarget, typeNode, prop, cacheEntry)
					: undefined
				const activeSpec = fallbackBranch ? (resolveObjectSpec(fallbackBranch, cacheEntry) ?? spec) : spec
				const prototypeSpec = (!activeSpec.methods.has(prop) && !activeSpec.properties.has(prop) && !activeSpec.indexSignature)
					? getRuntimePrototypeSpec(currentTarget)
					: null
				const resolvedMethodOverloads = activeSpec.methods.get(prop) ?? prototypeSpec?.methods.get(prop)
				const resolvedProperty = activeSpec.properties.get(prop) ?? prototypeSpec?.properties.get(prop)
				if (prop === 'then' && !resolvedMethodOverloads && !resolvedProperty && !Reflect.has(currentTarget, prop)) {
					return undefined
				}
				if (!resolvedMethodOverloads && !resolvedProperty && !activeSpec.indexSignature && shouldAllowBuiltinPropertyRead(currentTarget, prop)) {
					return raw
				}
				if (!resolvedMethodOverloads && !resolvedProperty && !activeSpec.indexSignature) {
					// Host implementations may probe validated input objects to select a
					// union branch. Strict unknown-property reads still apply to API outputs.
					if (allowUnknownPropertyReads) return raw
					throw unknownPropertyError({
						path,
						prop,
						target: currentTarget,
						spec: activeSpec,
						prototypeSpec,
					})
				}
				// Proxy invariants require returning the exact stored value for
				// non-configurable, non-writable data properties on frozen snapshots.
				if (descriptor && 'value' in descriptor && descriptor.configurable === false && descriptor.writable === false) {
					return raw
				}
				if (resolvedMethodOverloads && typeof raw === 'function') {
					const cachedMethod = methodCache.get(prop)
					if (cachedMethod) return cachedMethod
					const wrappedMethod = (...args: unknown[]) => {
						const validation = validateArgs(args, resolvedMethodOverloads, `${path}.${prop}()`, cacheEntry)
						if (!validation.ok) throw validationError(`${path}.${prop}()`, validation.issues, args)
						const preparedArgs = validation.overload.parameters.map((parameter, index) => {
							if (parameter.rest) {
								const restElementType = getArrayElementTypeNode(parameter.type) ?? parameter.type
								return args.slice(index).map((entry, restIndex) => wrapArgumentIfNeeded(
									entry,
									restElementType,
									`${path}.${prop}().${parameter.name}[${restIndex}]`,
									// Methods on host-readable input objects are callbacks into user code.
									!allowUnknownPropertyReads,
								))
							}
							return wrapArgumentIfNeeded(
								args[index],
								parameter.type,
								`${path}.${prop}().${parameter.name}`,
								!allowUnknownPropertyReads,
							)
						}).flat()
						const result = Reflect.apply(raw, currentTarget, preparedArgs)
						const returnType = validation.overload.returnType
						return wrapResultIfNeeded(result, returnType, `${path}.${prop}()`, state)
					}
					methodCache.set(prop, wrappedMethod)
					return wrappedMethod
				}
				if (!resolvedProperty) {
					if (!activeSpec.indexSignature?.valueType) return raw
					return wrapResultIfNeeded(raw, activeSpec.indexSignature.valueType, `${path}.${prop}`, state, allowUnknownPropertyReads)
				}
				if (typeof raw === 'undefined') return raw
				if (!resolvedProperty.type) return raw
				return wrapResultIfNeeded(raw, resolvedProperty.type, `${path}.${prop}`, state, allowUnknownPropertyReads)
			},
			set(currentTarget, prop, value, receiver) {
				if (typeof prop === 'string') {
					const fallbackBranch = (!spec.methods.has(prop) && !spec.properties.has(prop) && !spec.indexSignature)
						? selectRuntimeWrappableBranchForProperty(currentTarget, typeNode, prop, cacheEntry)
						: undefined
					const activeSpec = fallbackBranch ? (resolveObjectSpec(fallbackBranch, cacheEntry) ?? spec) : spec
					const prototypeSpec = (!activeSpec.methods.has(prop) && !activeSpec.properties.has(prop) && !activeSpec.indexSignature)
						? getRuntimePrototypeSpec(currentTarget)
						: null
					const property = activeSpec.properties.get(prop) ?? prototypeSpec?.properties.get(prop)
					const methodOverloads = activeSpec.methods.get(prop) ?? prototypeSpec?.methods.get(prop)
					if (!property && !methodOverloads && !activeSpec.indexSignature) {
						throw unknownPropertyError({
							path,
							prop,
							target: currentTarget,
							spec: activeSpec,
							prototypeSpec,
						})
					}
					if (property?.type) {
						const issues = validateValue(value, property.type, `${path}.${prop}`, cacheEntry)
						if (issues.length > 0) throw validationError(`${path}.${prop}`, issues, value)
					}
					if (!property && activeSpec.indexSignature?.valueType) {
						const issues = validateValue(value, activeSpec.indexSignature.valueType, `${path}.${prop}`, cacheEntry)
						if (issues.length > 0) throw validationError(`${path}.${prop}`, issues, value)
					}
				}
				return Reflect.set(currentTarget, prop, value, currentTarget)
			},
			deleteProperty(currentTarget, prop) {
				if (typeof prop === 'string') {
					const fallbackBranch = (!spec.methods.has(prop) && !spec.properties.has(prop) && !spec.indexSignature)
						? selectRuntimeWrappableBranchForProperty(currentTarget, typeNode, prop, cacheEntry)
						: undefined
					const activeSpec = fallbackBranch ? (resolveObjectSpec(fallbackBranch, cacheEntry) ?? spec) : spec
					const prototypeSpec = (!activeSpec.methods.has(prop) && !activeSpec.properties.has(prop) && !activeSpec.indexSignature)
						? getRuntimePrototypeSpec(currentTarget)
						: null
					const property = activeSpec.properties.get(prop) ?? prototypeSpec?.properties.get(prop)
					const methodOverloads = activeSpec.methods.get(prop) ?? prototypeSpec?.methods.get(prop)
					if (!property && !methodOverloads && !activeSpec.indexSignature) {
						throw unknownPropertyError({
							path,
							prop,
							target: currentTarget,
							spec: activeSpec,
							prototypeSpec,
						})
					}
					if (property && !property.optional) {
						throw new Error(`${path}.${prop}: Cannot delete required property`)
					}
				}
				return Reflect.deleteProperty(currentTarget, prop)
			},
		})

		const proxyMap = proxiesByTarget.get(target) ?? new Map<string, unknown>()
		proxyMap.set(typeKey, proxy)
		proxiesByTarget.set(target, proxyMap)
		return proxy
	}

	const state: RuntimeTypeGuardState = {
		cacheEntry,
		proxiesByTarget,
		wrappedFunctionsByTarget,
		wrap,
		wrapArray,
		wrapCallback,
	}
	return state
}

function getRootTypeNode(args: RootSelector, cacheEntry: GuardCacheEntry): ts.TypeNode {
	if ('globalName' in args && typeof args.globalName === 'string') {
		const globalName = args.globalName
		const typeNode = cacheEntry.globalTypes.get(globalName)
		if (!typeNode) throw new Error(`Runtime guard could not resolve global "${globalName}".`)
		return typeNode
	}
	const declaration = cacheEntry.typeDeclarations.get(args.rootTypeName)
	if (!declaration) throw new Error(`Runtime guard could not resolve type "${args.rootTypeName}".`)
	if (ts.isTypeAliasDeclaration(declaration)) return declaration.type
	if (ts.isInterfaceDeclaration(declaration) || ts.isClassDeclaration(declaration)) return ts.factory.createTypeReferenceNode(args.rootTypeName)
	throw new Error(`Runtime guard does not support root enum "${args.rootTypeName}".`)
}

export type RuntimeGuard = {
	wrap<T extends object>(value: T, options?: WrapOptions): T
}

const apiSpecPromiseCache = new Map<string, Promise<CodeAgentApiSpecJson>>()

async function loadApiSpecJson(entryPoint: string, apiSpec?: CodeAgentApiSpecJson | ApiSpecLoader): Promise<CodeAgentApiSpecJson> {
	const key = String(entryPoint ?? '').trim()
	if (!key) throw new Error('Runtime type guard requires a non-empty entry point.')
	if (apiSpec) return await resolveApiSpecInput(apiSpec) as CodeAgentApiSpecJson
	const cached = apiSpecPromiseCache.get(key)
	if (cached) return cached
	const promise = loadRegisteredApiSpec(key)
		.then((spec) => spec as CodeAgentApiSpecJson)
		.catch(() => {
			throw new Error(`Runtime type guard could not load API spec for entry point "${key}".`)
		})
	apiSpecPromiseCache.set(key, promise)
	return await promise
}

export function createDeclarationRuntimeGuard(args: CreateDeclarationRuntimeGuardArgs): RuntimeGuard {
	const cacheEntry = getCacheEntry(args.declarationText)
	const rootTypeNode = getRootTypeNode(args, cacheEntry)
	const state = createState(cacheEntry)
	const defaultPath = 'globalName' in args && typeof args.globalName === 'string' ? args.globalName : args.rootTypeName
	const rootFunctionOverloads = resolveFunctionOverloadsFromTypeNode(rootTypeNode, cacheEntry)

	return {
		wrap<T extends object>(value: T, options?: WrapOptions): T {
			if (!value || (typeof value !== 'object' && typeof value !== 'function')) return value
			if (typeof value === 'function' && rootFunctionOverloads?.length) {
				return state.wrapCallback(value, rootTypeNode, options?.path ?? defaultPath, true) as T
			}
			const effectiveRootTypeNode = selectRuntimeWrappableBranch(value, rootTypeNode, cacheEntry) ?? rootTypeNode
			return state.wrap(value, effectiveRootTypeNode, options?.path ?? defaultPath) as T
		},
	}
}

export function createApiSpecRuntimeGuard(args: CreateApiSpecRuntimeGuardArgs): RuntimeGuard {
	const declarationText = buildDeclarationTextFromApiSpec(args.apiSpec)
	if ('globalName' in args && typeof args.globalName === 'string') {
		return createDeclarationRuntimeGuard({
			declarationText,
			globalName: args.globalName,
		})
	}
	return createDeclarationRuntimeGuard({
		declarationText,
		rootTypeName: args.rootTypeName,
	})
}

export async function wrapGlobalsWithRuntimeTypeGuard(args: {
	entryPoint: string
	globals: Record<string, any>
	apiSpec?: CodeAgentApiSpecJson | ApiSpecLoader
}): Promise<Record<string, any>> {
	const globals = args.globals ?? {}
	const apiSpec = await loadApiSpecJson(args.entryPoint, args.apiSpec)
	const wrapped: Record<string, any> = { ...globals }
	for (const global of apiSpec.globals ?? []) {
		const name = String(global?.name ?? '').trim()
		if (!name) continue
		const value = globals[name]
		if (!value || (typeof value !== 'object' && typeof value !== 'function')) continue
		const guard = createApiSpecRuntimeGuard({
			apiSpec,
			globalName: name,
		})
		wrapped[name] = guard.wrap(value, { path: name })
	}
	return wrapped
}
