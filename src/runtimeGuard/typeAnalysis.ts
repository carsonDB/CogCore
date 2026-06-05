import ts from 'typescript'

import type {
	GuardCacheEntry,
	RuntimeIndexSignatureSpec,
	RuntimeMethodOverload,
	RuntimeObjectSpec,
	RuntimeParameterSpec,
	RuntimePropertySpec,
} from './coreTypes.js'

export function getTypeDeclarationName(node: ts.TypeNode): string | undefined {
	if (ts.isTypeReferenceNode(node)) return node.typeName.getText()
	return undefined
}

export function unwrapTypeNode(node: ts.TypeNode): ts.TypeNode {
	let current = node
	while (ts.isParenthesizedTypeNode(current) || ts.isTypeOperatorNode(current)) {
		current = current.type
	}
	return current
}

export function isFunctionLikeTypeNode(node: ts.TypeNode): boolean {
	const current = unwrapTypeNode(node)
	return ts.isFunctionTypeNode(current)
		|| ts.isConstructorTypeNode(current)
}

export function isPromiseReference(node: ts.TypeNode): node is ts.TypeReferenceNode {
	return ts.isTypeReferenceNode(node) && node.typeName.getText() === 'Promise'
}

export function getSingleNonNullableUnionBranch(node: ts.TypeNode): ts.TypeNode | undefined {
	const current = unwrapTypeNode(node)
	if (!ts.isUnionTypeNode(current)) return undefined
	const candidates = current.types.filter((entry) => {
		const unwrapped = unwrapTypeNode(entry)
		return !((unwrapped.kind === ts.SyntaxKind.NullKeyword) || (unwrapped.kind === ts.SyntaxKind.UndefinedKeyword))
	})
	return candidates.length === 1 ? candidates[0] : undefined
}

export function getNonNullableUnionBranches(node: ts.TypeNode): ts.TypeNode[] {
	const current = unwrapTypeNode(node)
	if (!ts.isUnionTypeNode(current)) return [current]
	return current.types.filter((entry) => {
		const unwrapped = unwrapTypeNode(entry)
		return !((unwrapped.kind === ts.SyntaxKind.NullKeyword) || (unwrapped.kind === ts.SyntaxKind.UndefinedKeyword))
	})
}

export function getRuntimeUnionBranches(
	node: ts.TypeNode,
	cacheEntry: GuardCacheEntry,
	seen = new Set<string>(),
): ts.TypeNode[] {
	const current = unwrapTypeNode(node)
	if (ts.isUnionTypeNode(current)) {
		return getNonNullableUnionBranches(current).flatMap((branch) => getRuntimeUnionBranches(branch, cacheEntry, seen))
	}
	if (!ts.isTypeReferenceNode(current)) return [current]

	const name = current.typeName.getText()
	if (name === 'Partial' || name === 'Readonly' || name === 'Required' || name === 'NonNullable') {
		const inner = current.typeArguments?.[0]
		return inner ? getRuntimeUnionBranches(inner, cacheEntry, seen) : [current]
	}
	if (name === 'Array' || name === 'ReadonlyArray' || name === 'Promise' || name === 'Record') return [current]

	const cacheKey = `${name}:${current.getText()}`
	if (seen.has(cacheKey)) return [current]
	const declaration = cacheEntry.typeDeclarations.get(name)
	if (!declaration || !ts.isTypeAliasDeclaration(declaration)) return [current]
	seen.add(cacheKey)
	return getRuntimeUnionBranches(declaration.type, cacheEntry, seen)
}

export function shouldWrapTypeNode(node: ts.TypeNode | undefined, cacheEntry: GuardCacheEntry): boolean {
	if (!node) return false
	const current = unwrapTypeNode(node)
	if (ts.isTypeLiteralNode(current) || ts.isTypeReferenceNode(current) || ts.isIntersectionTypeNode(current)) return true
	if (ts.isUnionTypeNode(current)) {
		const single = getSingleNonNullableUnionBranch(current)
		return Boolean(single && shouldWrapTypeNode(single, cacheEntry))
	}
	if (isPromiseReference(current)) {
		const inner = current.typeArguments?.[0]
		return Boolean(inner && shouldWrapTypeNode(inner, cacheEntry))
	}
	const refName = getTypeDeclarationName(current)
	if (!refName) return false
	const declaration = cacheEntry.typeDeclarations.get(refName)
	if (!declaration) return false
	return ts.isTypeAliasDeclaration(declaration) || ts.isInterfaceDeclaration(declaration) || ts.isClassDeclaration(declaration)
}

export function resolveObjectSpec(node: ts.TypeNode, cacheEntry: GuardCacheEntry, seen = new Set<string>()): RuntimeObjectSpec | null {
	const current = unwrapTypeNode(node)
	if (ts.isTypeLiteralNode(current)) {
		return buildObjectSpecFromMembers(current.members, cacheEntry, seen)
	}
	if (ts.isIntersectionTypeNode(current)) {
		const merged: RuntimeObjectSpec = { properties: new Map(), methods: new Map() }
		let found = false
		for (const branch of current.types) {
			const spec = resolveObjectSpec(branch, cacheEntry, seen)
			if (!spec) continue
			found = true
			for (const [name, property] of spec.properties) {
				if (!merged.properties.has(name)) merged.properties.set(name, property)
			}
			for (const [name, overloads] of spec.methods) {
				merged.methods.set(name, [...(merged.methods.get(name) ?? []), ...overloads])
			}
			if (spec.indexSignature && !merged.indexSignature) {
				merged.indexSignature = spec.indexSignature
			}
		}
		return found ? merged : null
	}
	if (ts.isUnionTypeNode(current)) {
		const single = getSingleNonNullableUnionBranch(current)
		return single ? resolveObjectSpec(single, cacheEntry, seen) : null
	}
	if (ts.isTypeReferenceNode(current)) {
		const name = current.typeName.getText()
		const cacheKey = `${name}:${current.getText()}`
		if (seen.has(cacheKey)) return null
		seen.add(cacheKey)

		if (name === 'Array' || name === 'ReadonlyArray' || name === 'Promise') return null
		if (name === 'Record') {
			return {
				properties: new Map(),
				methods: new Map(),
				indexSignature: {
					keyType: current.typeArguments?.[0],
					valueType: current.typeArguments?.[1],
					readonly: false,
				},
			}
		}
		if (name === 'Partial' || name === 'Readonly' || name === 'Required' || name === 'NonNullable') {
			const inner = current.typeArguments?.[0]
			const innerSpec = inner ? resolveObjectSpec(inner, cacheEntry, seen) : null
			if (!innerSpec || name !== 'Readonly') return innerSpec
			if (innerSpec.indexSignature) {
				innerSpec.indexSignature = {
					...innerSpec.indexSignature,
					readonly: true,
				}
			}
			return innerSpec
		}

		const declaration = cacheEntry.typeDeclarations.get(name)
		if (!declaration) return null
		if (ts.isTypeAliasDeclaration(declaration)) return resolveObjectSpec(declaration.type, cacheEntry, seen)
		if (ts.isInterfaceDeclaration(declaration) || ts.isClassDeclaration(declaration)) {
			return buildObjectSpecFromMembers(declaration.members, cacheEntry, seen)
		}
	}
	return null
}

export function buildObjectSpecFromMembers(
	members: ts.NodeArray<ts.TypeElement | ts.ClassElement>,
	cacheEntry: GuardCacheEntry,
	seen: Set<string>,
): RuntimeObjectSpec {
	void cacheEntry
	void seen
	const properties = new Map<string, RuntimePropertySpec>()
	const methods = new Map<string, RuntimeMethodOverload[]>()
	let indexSignature: RuntimeIndexSignatureSpec | undefined

	for (const member of members) {
		if (ts.isIndexSignatureDeclaration(member)) {
			indexSignature = {
				keyType: member.parameters[0]?.type,
				valueType: member.type,
				readonly: Boolean(member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ReadonlyKeyword)),
			}
			continue
		}
		if ((ts.isPropertySignature(member) || ts.isPropertyDeclaration(member)) && member.name && ts.isIdentifier(member.name)) {
			const name = member.name.text
			if (member.type && isFunctionLikeTypeNode(member.type)) {
				const overload = functionTypeToOverload(member.type)
				methods.set(name, [...(methods.get(name) ?? []), overload])
				continue
			}
			properties.set(name, {
				name,
				type: member.type,
				optional: Boolean((member as ts.PropertySignature).questionToken),
				readonly: Boolean(member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ReadonlyKeyword)),
			})
			continue
		}
		if ((ts.isMethodSignature(member) || ts.isMethodDeclaration(member)) && member.name && ts.isIdentifier(member.name)) {
			const name = member.name.text
			const overload = signatureDeclarationToOverload(member)
			methods.set(name, [...(methods.get(name) ?? []), overload])
			continue
		}
		if ((ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) && member.name && ts.isIdentifier(member.name)) {
			const name = member.name.text
			if (ts.isGetAccessorDeclaration(member)) {
				properties.set(name, {
					name,
					type: member.type,
					optional: false,
					readonly: true,
				})
			} else {
				properties.set(name, {
					name,
					type: member.parameters[0]?.type,
					optional: false,
					readonly: false,
				})
			}
		}
	}

	return { properties, methods, indexSignature }
}

function functionTypeToOverload(node: ts.TypeNode): RuntimeMethodOverload {
	if (!ts.isFunctionTypeNode(node) && !ts.isConstructorTypeNode(node)) {
		return { parameters: [], returnType: undefined }
	}
	return {
		parameters: node.parameters.map(parameterToSpec),
		returnType: node.type,
	}
}

function signatureDeclarationToOverload(node: ts.SignatureDeclarationBase): RuntimeMethodOverload {
	return {
		parameters: node.parameters.map(parameterToSpec),
		returnType: node.type,
	}
}

export function resolveFunctionOverloadsFromTypeNode(
	node: ts.TypeNode | undefined,
	cacheEntry: GuardCacheEntry,
	seen = new Set<string>(),
): RuntimeMethodOverload[] | null {
	if (!node) return null
	const current = unwrapTypeNode(node)
	if (ts.isFunctionTypeNode(current) || ts.isConstructorTypeNode(current)) {
		return [functionTypeToOverload(current)]
	}
	if (ts.isUnionTypeNode(current)) {
		const single = getSingleNonNullableUnionBranch(current)
		return single ? resolveFunctionOverloadsFromTypeNode(single, cacheEntry, seen) : null
	}
	if (ts.isTypeQueryNode(current)) {
		const name = current.exprName.getText()
		if (seen.has(`query:${name}`)) return null
		seen.add(`query:${name}`)
		const declarations = cacheEntry.functionDeclarations.get(name)
		if (declarations?.length) {
			return declarations.map((declaration) => signatureDeclarationToOverload(declaration))
		}
		const globalType = cacheEntry.globalTypes.get(name)
		return globalType ? resolveFunctionOverloadsFromTypeNode(globalType, cacheEntry, seen) : null
	}
	if (ts.isTypeReferenceNode(current)) {
		const name = current.typeName.getText()
		if (seen.has(`ref:${name}`)) return null
		seen.add(`ref:${name}`)
		const declaration = cacheEntry.typeDeclarations.get(name)
		if (declaration && ts.isTypeAliasDeclaration(declaration)) {
			return resolveFunctionOverloadsFromTypeNode(declaration.type, cacheEntry, seen)
		}
	}
	return null
}

function parameterToSpec(parameter: ts.ParameterDeclaration): RuntimeParameterSpec {
	return {
		name: ts.isIdentifier(parameter.name) ? parameter.name.text : parameter.name.getText(),
		type: parameter.type,
		optional: Boolean(parameter.questionToken || parameter.initializer),
		rest: Boolean(parameter.dotDotDotToken),
	}
}

export function scoreRuntimeObjectSpecMatch(
	value: object,
	spec: RuntimeObjectSpec,
): {
	hits: number
	unknownExtraKeys: number
	missingRequiredProperties: number
	hasIndexSignature: boolean
} {
	const record = value as Record<string, unknown>
	const ownKeys = Object.keys(record)
	const allowedKeys = new Set([...spec.properties.keys(), ...spec.methods.keys()])
	let hits = 0
	let missingRequiredProperties = 0

	for (const [name, property] of spec.properties) {
		if (Reflect.has(value, name)) {
			hits += 1
			continue
		}
		if (!property.optional) missingRequiredProperties += 1
	}
	for (const name of spec.methods.keys()) {
		if (Reflect.has(value, name)) hits += 1
	}

	const unknownExtraKeys = spec.indexSignature
		? 0
		: ownKeys.filter((key) => !allowedKeys.has(key)).length

	return {
		hits,
		unknownExtraKeys,
		missingRequiredProperties,
		hasIndexSignature: Boolean(spec.indexSignature),
	}
}

export function selectRuntimeWrappableBranch(
	value: unknown,
	typeNode: ts.TypeNode,
	cacheEntry: GuardCacheEntry,
): ts.TypeNode | undefined {
	if (!value || (typeof value !== 'object' && typeof value !== 'function')) return undefined
	const branches = getRuntimeUnionBranches(typeNode, cacheEntry)
	if (branches.length <= 1) return undefined
	const candidates = branches
		.map((branch) => {
			if (!shouldWrapTypeNode(branch, cacheEntry)) return null
			const spec = resolveObjectSpec(branch, cacheEntry)
			if (!spec) return null
			return { branch, ...scoreRuntimeObjectSpecMatch(value as object, spec) }
		})
		.filter((candidate): candidate is {
			branch: ts.TypeNode
			hits: number
			unknownExtraKeys: number
			missingRequiredProperties: number
			hasIndexSignature: boolean
		} => Boolean(candidate))
		.sort((left, right) => {
			if (left.unknownExtraKeys !== right.unknownExtraKeys) return left.unknownExtraKeys - right.unknownExtraKeys
			if (left.hits !== right.hits) return right.hits - left.hits
			if (left.missingRequiredProperties !== right.missingRequiredProperties) {
				return left.missingRequiredProperties - right.missingRequiredProperties
			}
			if (left.hasIndexSignature !== right.hasIndexSignature) return Number(right.hasIndexSignature) - Number(left.hasIndexSignature)
			return 0
		})
	return candidates[0]?.branch
}

export function selectRuntimeWrappableBranchForProperty(
	value: object,
	typeNode: ts.TypeNode,
	prop: string,
	cacheEntry: GuardCacheEntry,
): ts.TypeNode | undefined {
	const branches = getRuntimeUnionBranches(typeNode, cacheEntry)
	if (branches.length <= 1) return undefined
	const candidates = branches
		.map((branch) => {
			if (!shouldWrapTypeNode(branch, cacheEntry)) return null
			const spec = resolveObjectSpec(branch, cacheEntry)
			if (!spec) return null
			if (!spec.methods.has(prop) && !spec.properties.has(prop) && !spec.indexSignature) return null
			return { branch, ...scoreRuntimeObjectSpecMatch(value, spec) }
		})
		.filter((candidate): candidate is {
			branch: ts.TypeNode
			hits: number
			unknownExtraKeys: number
			missingRequiredProperties: number
			hasIndexSignature: boolean
		} => Boolean(candidate))
		.sort((left, right) => {
			if (left.unknownExtraKeys !== right.unknownExtraKeys) return left.unknownExtraKeys - right.unknownExtraKeys
			if (left.hits !== right.hits) return right.hits - left.hits
			if (left.missingRequiredProperties !== right.missingRequiredProperties) {
				return left.missingRequiredProperties - right.missingRequiredProperties
			}
			if (left.hasIndexSignature !== right.hasIndexSignature) return Number(right.hasIndexSignature) - Number(left.hasIndexSignature)
			return 0
		})
	return candidates[0]?.branch
}