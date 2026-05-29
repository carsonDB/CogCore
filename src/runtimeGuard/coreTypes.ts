import ts from 'typescript'

export type ValidationIssue = {
	path: string
	message: string
}

export type ValidationResult =
	| { ok: true; overload: RuntimeMethodOverload }
	| { ok: false; issues: ValidationIssue[] }

export type RuntimeMethodOverload = {
	parameters: RuntimeParameterSpec[]
	returnType?: ts.TypeNode
}

export type RuntimeParameterSpec = {
	name: string
	type?: ts.TypeNode
	optional: boolean
	rest: boolean
}

export type RuntimeObjectSpec = {
	properties: Map<string, RuntimePropertySpec>
	methods: Map<string, RuntimeMethodOverload[]>
	indexSignature?: RuntimeIndexSignatureSpec
}

export type RuntimeIndexSignatureSpec = {
	keyType?: ts.TypeNode
	valueType?: ts.TypeNode
	readonly: boolean
}

export type RuntimePropertySpec = {
	name: string
	type?: ts.TypeNode
	optional: boolean
	readonly: boolean
}

export type RootSelector =
	| { globalName: string; rootTypeName?: never }
	| { rootTypeName: string; globalName?: never }

export type GuardCacheEntry = {
	sourceFile: ts.SourceFile
	typeDeclarations: Map<string, ts.TypeAliasDeclaration | ts.InterfaceDeclaration | ts.ClassDeclaration | ts.EnumDeclaration>
	functionDeclarations: Map<string, ts.FunctionDeclaration[]>
	globalTypes: Map<string, ts.TypeNode>
}