import ts from 'typescript'
import { countEstimatedTokens, truncateTextToTokenLimit } from './tokenUtils.js'

export type CodeSemanticDiagnostic = {
	message: string
	lineIndex: number
	columnIndex: number
}

export type CodeSemanticFunctionSummary = {
	name: string
	lineIndex: number
	async: boolean
	params: string[]
	signature: string
}

export type CodeSemanticVariableSummary = {
	name: string
	lineIndex: number
	declarationKind: 'const' | 'let' | 'var'
	initializerKind?: string
	objectMembers?: string[]
}

export type CodeSemanticClassMethodSummary = {
	name: string
	lineIndex: number
	async: boolean
	kind: 'method' | 'get' | 'set'
}

export type CodeSemanticClassSummary = {
	name: string
	lineIndex: number
	methods: CodeSemanticClassMethodSummary[]
}

export type CodeSemanticExportSummary = {
	name: string
	lineIndex: number
	kind: string
	summary?: string
	objectMembers?: string[]
}

export type CodeSemanticSnapshot = {
	diagnostics: CodeSemanticDiagnostic[]
	functions: CodeSemanticFunctionSummary[]
	variables: CodeSemanticVariableSummary[]
	classes: CodeSemanticClassSummary[]
	exports: CodeSemanticExportSummary[]
}

function getLineIndex(sourceFile: ts.SourceFile, node: ts.Node): number {
	return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line
}

function trimText(text: string, maxTokens = 40): string {
	const normalized = text.replace(/\s+/g, ' ').trim()
	if (countEstimatedTokens(normalized) <= maxTokens) return normalized
	return truncateTextToTokenLimit(normalized, maxTokens)
}

function getNodeText(sourceFile: ts.SourceFile, node: ts.Node): string {
	return node.getText(sourceFile)
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
	const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined
	return Boolean(modifiers?.some((modifier: ts.ModifierLike) => modifier.kind === kind))
}

function getParamNames(sourceFile: ts.SourceFile, parameters: readonly ts.ParameterDeclaration[]): string[] {
	return parameters
		.map((parameter) => trimText(getNodeText(sourceFile, parameter.name), 16))
		.filter(Boolean)
}

function getDeclarationKind(node: ts.VariableStatement): 'const' | 'let' | 'var' {
	if (node.declarationList.flags & ts.NodeFlags.Const) return 'const'
	if (node.declarationList.flags & ts.NodeFlags.Let) return 'let'
	return 'var'
}

function getObjectLiteralMembers(sourceFile: ts.SourceFile, node: ts.ObjectLiteralExpression): string[] {
	return node.properties
		.map((property) => {
			if (ts.isPropertyAssignment(property) || ts.isMethodDeclaration(property) || ts.isShorthandPropertyAssignment(property)) {
				return trimText(getNodeText(sourceFile, property.name), 16)
			}
			if (ts.isGetAccessorDeclaration(property) || ts.isSetAccessorDeclaration(property)) {
				return trimText(getNodeText(sourceFile, property.name), 16)
			}
			return ''
		})
		.filter(Boolean)
		.slice(0, 20)
}

function summarizeExpression(sourceFile: ts.SourceFile, expression: ts.Expression): Pick<CodeSemanticExportSummary, 'kind' | 'summary' | 'objectMembers'> {
	if (ts.isCallExpression(expression)) {
		const callee = trimText(getNodeText(sourceFile, expression.expression), 80)
		const objectArg = expression.arguments.find((arg) => ts.isObjectLiteralExpression(arg))
		return {
			kind: 'call_expression',
			summary: `${callee}(...)`,
			objectMembers: objectArg && ts.isObjectLiteralExpression(objectArg) ? getObjectLiteralMembers(sourceFile, objectArg) : undefined,
		}
	}
	if (ts.isObjectLiteralExpression(expression)) {
		return {
			kind: 'object_literal',
			summary: 'object literal',
			objectMembers: getObjectLiteralMembers(sourceFile, expression),
		}
	}
	if (ts.isIdentifier(expression)) {
		return {
			kind: 'identifier',
			summary: expression.text,
		}
	}
	if (ts.isArrowFunction(expression) || ts.isFunctionExpression(expression)) {
		return {
			kind: 'function_expression',
			summary: trimText(getNodeText(sourceFile, expression), 80),
		}
	}
	return {
		kind: ts.SyntaxKind[expression.kind] ?? 'expression',
		summary: trimText(getNodeText(sourceFile, expression), 80),
	}
}

function buildFunctionSignature(sourceFile: ts.SourceFile, name: string, node: ts.FunctionLikeDeclarationBase): string {
	const asyncPrefix = hasModifier(node, ts.SyntaxKind.AsyncKeyword) ? 'async ' : ''
	const params = getParamNames(sourceFile, node.parameters)
	return `${asyncPrefix}${name}(${params.join(', ')})`
}

export function buildCodeSemanticSnapshot(code?: string): CodeSemanticSnapshot | undefined {
	const sourceText = typeof code === 'string' ? code : ''
	if (!sourceText.trim()) return undefined

	const sourceFile = ts.createSourceFile('code-agent-buffer.js', sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
	const functions: CodeSemanticFunctionSummary[] = []
	const variables: CodeSemanticVariableSummary[] = []
	const classes: CodeSemanticClassSummary[] = []
	const exports: CodeSemanticExportSummary[] = []
	const parseDiagnostics = (sourceFile as ts.SourceFile & {
		parseDiagnostics?: readonly ts.DiagnosticWithLocation[]
	}).parseDiagnostics ?? []
	const diagnostics: CodeSemanticDiagnostic[] = parseDiagnostics.slice(0, 8).map((diagnostic: ts.DiagnosticWithLocation) => {
		const start = typeof diagnostic.start === 'number' ? diagnostic.start : 0
		const pos = sourceFile.getLineAndCharacterOfPosition(start)
		return {
			message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
			lineIndex: pos.line,
			columnIndex: pos.character,
		}
	})

	for (const statement of sourceFile.statements) {
		if (ts.isFunctionDeclaration(statement) && statement.name) {
			functions.push({
				name: statement.name.text,
				lineIndex: getLineIndex(sourceFile, statement),
				async: hasModifier(statement, ts.SyntaxKind.AsyncKeyword),
				params: getParamNames(sourceFile, statement.parameters),
				signature: buildFunctionSignature(sourceFile, statement.name.text, statement),
			})
			continue
		}

		if (ts.isVariableStatement(statement)) {
			const declarationKind = getDeclarationKind(statement)
			for (const declaration of statement.declarationList.declarations) {
				if (!ts.isIdentifier(declaration.name)) continue
				const summary: CodeSemanticVariableSummary = {
					name: declaration.name.text,
					lineIndex: getLineIndex(sourceFile, declaration),
					declarationKind,
				}
				if (declaration.initializer) {
					summary.initializerKind = ts.SyntaxKind[declaration.initializer.kind] ?? 'expression'
					if (ts.isObjectLiteralExpression(declaration.initializer)) {
						summary.objectMembers = getObjectLiteralMembers(sourceFile, declaration.initializer)
					}
					if (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer)) {
						functions.push({
							name: declaration.name.text,
							lineIndex: getLineIndex(sourceFile, declaration),
							async: hasModifier(declaration.initializer, ts.SyntaxKind.AsyncKeyword),
							params: getParamNames(sourceFile, declaration.initializer.parameters),
							signature: buildFunctionSignature(sourceFile, declaration.name.text, declaration.initializer),
						})
					}
				}
				variables.push(summary)
			}
			continue
		}

		if (ts.isClassDeclaration(statement) && statement.name) {
			const methods: CodeSemanticClassMethodSummary[] = []
			for (const member of statement.members) {
				if (!('name' in member) || !member.name) continue
				if (!(ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member))) continue
				methods.push({
					name: trimText(getNodeText(sourceFile, member.name), 48),
					lineIndex: getLineIndex(sourceFile, member),
					async: Boolean(ts.isMethodDeclaration(member) && hasModifier(member, ts.SyntaxKind.AsyncKeyword)),
					kind: ts.isGetAccessorDeclaration(member) ? 'get' : ts.isSetAccessorDeclaration(member) ? 'set' : 'method',
				})
			}
			classes.push({
				name: statement.name.text,
				lineIndex: getLineIndex(sourceFile, statement),
				methods,
			})
			continue
		}

		if (ts.isExportAssignment(statement)) {
			const expressionSummary = summarizeExpression(sourceFile, statement.expression)
			exports.push({
				name: 'default',
				lineIndex: getLineIndex(sourceFile, statement),
				...expressionSummary,
			})
			continue
		}

		if (hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
			if (ts.isFunctionDeclaration(statement) && statement.name) {
				exports.push({
					name: statement.name.text,
					lineIndex: getLineIndex(sourceFile, statement),
					kind: 'function',
					summary: buildFunctionSignature(sourceFile, statement.name.text, statement),
				})
				continue
			}
			if (ts.isClassDeclaration(statement) && statement.name) {
				exports.push({
					name: statement.name.text,
					lineIndex: getLineIndex(sourceFile, statement),
					kind: 'class',
					summary: statement.name.text,
				})
				continue
			}
			if (ts.isVariableStatement(statement)) {
				for (const declaration of statement.declarationList.declarations) {
					if (!ts.isIdentifier(declaration.name)) continue
					exports.push({
						name: declaration.name.text,
						lineIndex: getLineIndex(sourceFile, declaration),
						kind: 'variable',
						summary: declaration.name.text,
						objectMembers: declaration.initializer && ts.isObjectLiteralExpression(declaration.initializer)
							? getObjectLiteralMembers(sourceFile, declaration.initializer)
							: undefined,
					})
				}
			}
		}
	}

	return {
		diagnostics,
		functions,
		variables,
		classes,
		exports,
	}
}
