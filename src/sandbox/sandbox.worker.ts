/// <reference lib="webworker" />

// Sandbox worker helpers for host-specific worker entry points.

import { wrapGlobalsWithRuntimeTypeGuard } from '../runtimeGuard/runtimeTypeGuard.js'
import type { WorkerRpcRequest, WorkerRpcResponse } from './sandboxTypes.js'
import { AgentIndex } from './sandboxTypes.js'

export type {
	SandboxBuildApiGlobalEntry,
	SandboxBuildApiGlobalsSnapshotResult,
	SandboxWorkerConsoleLog,
	SandboxWorkerExecResult,
	SandboxWorkerExecWithBuildApiResult,
	SandboxWorkerHandlers,
} from './sandboxTypes.js'

import type {
	SandboxBuildApiGlobalEntry,
	SandboxBuildApiGlobalsSnapshotResult,
	SandboxWorkerConsoleLog,
	SandboxWorkerExecutionErrorDetails,
	SandboxWorkerExecutionLocation,
	SandboxWorkerExecutionPhase,
	SandboxWorkerExecResult,
	SandboxWorkerExecWithBuildApiResult,
	SandboxWorkerHandlers,
} from './sandboxTypes.js'

class SandboxWorkerExecutionError extends Error {
	readonly diagnostics?: SandboxWorkerExecResult | SandboxWorkerExecWithBuildApiResult

	constructor(cause: unknown, diagnostics?: SandboxWorkerExecResult | SandboxWorkerExecWithBuildApiResult) {
		super(String((cause as any)?.message || cause))
		this.name = 'SandboxWorkerExecutionError'
		this.diagnostics = diagnostics
	}
}

export type SandboxAgentModule = {
	default: new (payload: any) => AgentIndex<any, any, any>
}

export type SandboxAgentLoader = (entryPoint: string) => Promise<SandboxAgentModule>

type ConsoleLevel = SandboxWorkerConsoleLog['level']
const SANDBOX_USER_CODE_FILE = 'sandbox-user-code.js'
// JavaScript engines report Function-constructor body locations after the
// implicit `function anonymous(...) {\n` wrapper.
const FUNCTION_CONSTRUCTOR_LINE_OFFSET = 2
const MAX_LOG_RENDER_DEPTH = 4
const MAX_LOG_RENDER_ITEMS = 24
const MAX_LOG_RENDER_CHARS = 4000

type SandboxConsole = Record<string, unknown> & {
	log: (...args: any[]) => void
	info: (...args: any[]) => void
	warn: (...args: any[]) => void
	error: (...args: any[]) => void
	debug: (...args: any[]) => void
	assert: (condition?: unknown, ...args: any[]) => void
	clear: () => void
	count: (label?: string) => void
	countReset: (label?: string) => void
	dir: (item?: unknown, options?: unknown) => void
	dirxml: (...args: any[]) => void
	group: (...args: any[]) => void
	groupCollapsed: (...args: any[]) => void
	groupEnd: () => void
	table: (tabularData?: unknown, properties?: string[]) => void
	time: (label?: string) => void
	timeEnd: (label?: string) => void
	timeLog: (label?: string, ...args: any[]) => void
	trace: (...args: any[]) => void
}

function isTypedArrayView(value: unknown): value is ArrayBufferView {
	return ArrayBuffer.isView(value)
}

function canStructuredClone(value: unknown): boolean {
	try {
		structuredClone(value)
		return true
	} catch {
		return false
	}
}

function sanitizeForTransport(value: unknown, seen = new WeakSet<object>()): unknown {
	if (value === null || value === undefined) return value
	const valueType = typeof value
	if (valueType === 'string' || valueType === 'number' || valueType === 'boolean') return value
	if (valueType === 'bigint') return value.toString()
	if (valueType === 'symbol') return String(value)
	if (valueType === 'function') {
		const fn = value as Function
		return `[Function${fn.name ? ` ${fn.name}` : ''}]`
	}

	if (value instanceof Date) return new Date(value.getTime())
	if (value instanceof RegExp) return String(value)
	if (value instanceof Error) {
		return {
			name: value.name,
			message: value.message,
			stack: value.stack,
		}
	}
	if (value instanceof ArrayBuffer) return value.slice(0)
	if (isTypedArrayView(value)) {
		if (value instanceof DataView) return new DataView(value.buffer.slice(0), value.byteOffset, value.byteLength)
		const ctor = value.constructor as { new(buffer: ArrayBufferLike, byteOffset?: number, length?: number): ArrayBufferView }
		return new ctor(value.buffer.slice(0), value.byteOffset, (value as { length?: number }).length)
	}
	if (canStructuredClone(value)) return value
	if (Array.isArray(value)) return value.map((entry) => sanitizeForTransport(entry, seen))
	if (valueType !== 'object') return String(value)

	const objectValue = value as Record<string, unknown>
	if (seen.has(objectValue)) return '[Circular]'
	seen.add(objectValue)

	const plain: Record<string, unknown> = {}
	const constructorName = (objectValue as { constructor?: { name?: string } }).constructor?.name
	if (constructorName && constructorName !== 'Object') {
		plain.__type = constructorName
	}
	for (const key of Object.keys(objectValue)) {
		try {
			plain[key] = sanitizeForTransport(objectValue[key], seen)
		} catch (error) {
			plain[key] = `[Unserializable: ${String((error as Error)?.message ?? error)}]`
		}
	}
	return plain
}

function clipRenderedLogText(text: string): string {
	if (text.length <= MAX_LOG_RENDER_CHARS) return text
	return `${text.slice(0, Math.max(0, MAX_LOG_RENDER_CHARS - 12))}... <truncated>`
}

function renderLogValue(value: unknown, depth = 0, seen = new WeakSet<object>()): string {
	if (value === null) return 'null'
	if (typeof value === 'undefined') return 'undefined'
	const valueType = typeof value
	if (valueType === 'string') return String(value)
	if (valueType === 'number' || valueType === 'boolean' || valueType === 'bigint') return String(value)
	if (valueType === 'symbol') return String(value)
	if (valueType === 'function') {
		const fn = value as Function
		return `[Function${fn.name ? ` ${fn.name}` : ''}]`
	}
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
	if (value instanceof RegExp) return String(value)
	if (value instanceof Error) return `${value.name || 'Error'}: ${value.message}`
	if (depth >= MAX_LOG_RENDER_DEPTH) {
		const constructorName = (value as { constructor?: { name?: string } })?.constructor?.name
		return constructorName && constructorName !== 'Object' ? `[${constructorName}]` : '[Object]'
	}
	if (typeof value !== 'object') return String(value)

	const objectValue = value as Record<string, unknown>
	if (seen.has(objectValue)) return '[Circular]'
	seen.add(objectValue)

	if (Array.isArray(value)) {
		const entries = value.slice(0, MAX_LOG_RENDER_ITEMS).map((entry) => renderLogValue(entry, depth + 1, seen))
		if (value.length > MAX_LOG_RENDER_ITEMS) entries.push(`... ${value.length - MAX_LOG_RENDER_ITEMS} more`)
		return `[${entries.join(', ')}]`
	}

	if (value instanceof ArrayBuffer) return `[ArrayBuffer ${value.byteLength}]`
	if (isTypedArrayView(value)) {
		const ctor = (value as { constructor?: { name?: string } }).constructor?.name ?? 'TypedArray'
		return `[${ctor} ${(value as { byteLength?: number }).byteLength ?? 0}]`
	}

	const keys = Object.keys(objectValue)
	const constructorName = (objectValue as { constructor?: { name?: string } }).constructor?.name
	const prefix = constructorName && constructorName !== 'Object' ? `${constructorName} ` : ''
	const entries = keys.slice(0, MAX_LOG_RENDER_ITEMS).map((key) => {
		let rendered = ''
		try {
			rendered = renderLogValue(objectValue[key], depth + 1, seen)
		} catch (error) {
			rendered = `[Unreadable: ${String((error as Error)?.message ?? error)}]`
		}
		return `${key}: ${rendered}`
	})
	if (keys.length > MAX_LOG_RENDER_ITEMS) entries.push(`... ${keys.length - MAX_LOG_RENDER_ITEMS} more`)
	return `${prefix}{ ${entries.join(', ')} }`
}

function installWorkerShims() {
	// Keep these no-ops to avoid accidental `$RefreshSig$` crashes if any dependency
	// includes the pattern but the runtime isn't present in the worker scope.
	;(self as any).$RefreshReg$ = (self as any).$RefreshReg$ || (() => {})
	;(self as any).$RefreshSig$ = (self as any).$RefreshSig$ || (() => (type: any) => type)

	// Web Worker environment shims for browser-only globals some modules expect.
	const __g: any = self as any
	if (!__g.window) __g.window = __g
	if (typeof __g.localStorage === 'undefined') {
		const store = new Map<string, string>()
		__g.localStorage = {
			getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
			setItem: (k: string, v: string) => { store.set(k, String(v)) },
			removeItem: (k: string) => { store.delete(k) },
			clear: () => { store.clear() },
			key: (i: number) => Array.from(store.keys())[i] ?? null,
			get length() { return store.size },
		}
	}
}

export function defaultNormalizeLogArgs(args: any[]): any {
	if (args.length === 0) return ''
	if (args.length === 1) return clipRenderedLogText(renderLogValue(args[0]))
	const rendered = args
		.map((a) => {
			try {
				return renderLogValue(a)
			} catch {
				return String(a)
			}
		})
		.join(' ')
	return clipRenderedLogText(rendered)
}

function normalizeLogText(message: unknown): string {
	if (typeof message === 'string') return message.trim()
	if (Array.isArray(message)) return message.map((entry) => normalizeLogText(entry)).join(' ').trim()
	if (message === null || message === undefined) return ''
	try {
		return JSON.stringify(message)
	} catch {
		return String(message)
	}
}

export function isEnvironmentConsoleMessage(message: unknown): boolean {
	const normalized = normalizeLogText(message).toLowerCase()
	if (!normalized) return false
	return /^\[(vite|webpack|hmr)\](?:\s|$)/.test(normalized)
}

function getNowMs(): number {
	return typeof performance !== 'undefined' && typeof performance.now === 'function'
		? performance.now()
		: Date.now()
}

function normalizeFingerprintText(value: string): string {
	return value.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim()
}

function buildCodeExcerpt(code: string, lineIndex: number): string[] | undefined {
	const lines = code.split(/\r\n|\n/)
	if (lineIndex < 0 || lineIndex >= lines.length) return undefined
	const start = Math.max(0, lineIndex - 2)
	const end = Math.min(lines.length - 1, lineIndex + 2)
	const excerpt: string[] = []
	for (let current = start; current <= end; current += 1) {
		const marker = current === lineIndex ? '>' : ' '
		excerpt.push(`${marker} ${current}| ${lines[current]}`)
	}
	return excerpt
}

function sanitizeExecutionStack(stack?: string, fileName: string = SANDBOX_USER_CODE_FILE): string | undefined {
	const text = String(stack ?? '').trim()
	if (!text) return undefined
	const lines = text.split(/\r\n|\n/)
	const sanitized = lines.filter((line, index) => {
		const trimmed = line.trim()
		if (!trimmed) return false
		if (index === 0) return true
		if (trimmed.includes(`${fileName}:`)) return true
		if (trimmed.includes('<anonymous>:') || trimmed.includes('Function:')) return true
		if (/https?:\/\/localhost:\d+\//i.test(trimmed)) return false
		if (/webpack|vite|node_modules/i.test(trimmed) && !trimmed.includes(`${fileName}:`)) return false
		return true
	})
	return sanitized.length > 0 ? sanitized.join('\n') : undefined
}

export function extractExecutionErrorLocation(args: {
	stack?: string
	code?: string
	fileName?: string
}): SandboxWorkerExecutionLocation | undefined {
	const stack = String(args.stack ?? '')
	if (!stack.trim()) return undefined
	const fileName = args.fileName ?? SANDBOX_USER_CODE_FILE
	const escapedFileName = fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
	const patterns = [
		new RegExp(`${escapedFileName}:(\\d+):(\\d+)`),
		/<anonymous>:(\d+):(\d+)/,
		/Function:(\d+):(\d+)/,
	]
	for (const pattern of patterns) {
		const match = stack.match(pattern)
		if (!match) continue
		const stackLine = Number(match[1])
		const stackColumn = Number(match[2])
		if (!Number.isFinite(stackLine) || stackLine <= 0) continue
		const lineIndex = Math.max(0, stackLine - FUNCTION_CONSTRUCTOR_LINE_OFFSET - 1)
		const columnIndex = Number.isFinite(stackColumn) && stackColumn > 0
			? stackColumn - 1
			: undefined
		return {
			fileName,
			lineIndex,
			columnIndex,
			excerpt: typeof args.code === 'string' ? buildCodeExcerpt(args.code, lineIndex) : undefined,
		}
	}
	return undefined
}

export function buildExecutionErrorDetails(args: {
	cause: unknown
	phase: SandboxWorkerExecutionPhase
	code?: string
	fileName?: string
}): SandboxWorkerExecutionErrorDetails {
	const error = args.cause instanceof Error ? args.cause : new Error(String(args.cause))
	const message = String(error.message ?? args.cause ?? 'Sandbox execution failed')
	const fileName = args.fileName ?? SANDBOX_USER_CODE_FILE
	const stack = sanitizeExecutionStack(typeof error.stack === 'string' ? error.stack : undefined, fileName)
	const location = extractExecutionErrorLocation({
		stack,
		code: args.code,
		fileName,
	})
	return {
		name: error.name || 'Error',
		message,
		phase: args.phase,
		stack,
		location,
		errorFingerprint: normalizeFingerprintText([
			args.phase,
			error.name || 'Error',
			message,
			location?.fileName ?? '',
			location?.lineIndex ?? '',
			location?.columnIndex ?? '',
		].join('|')),
	}
}

export function createConsoleCapture(normalizeLogArgs: (args: any[]) => any = defaultNormalizeLogArgs) {
	const logs: SandboxWorkerConsoleLog[] = []
	const g: any = typeof self !== 'undefined' ? self : globalThis
	const originalConsole = g.console
	const counters = new Map<string, number>()
	const timers = new Map<string, number>()
	let groupDepth = 0

	const pushLog = (level: ConsoleLevel, args: any[]) => {
		const indent = groupDepth > 0 ? '  '.repeat(groupDepth) : ''
		const effectiveArgs = !indent
			? args
			: args.length === 0
				? [indent]
				: typeof args[0] === 'string'
					? [`${indent}${args[0]}`, ...args.slice(1)]
					: [indent, ...args]
		const message = normalizeLogArgs(effectiveArgs)
		if (isEnvironmentConsoleMessage(message)) return
		logs.push({ level, message })
	}

	const formatTimerMessage = (label: string) => `${label}: ${(getNowMs() - (timers.get(label) ?? getNowMs())).toFixed(3)}ms`
	const consoleObject: SandboxConsole = Object.create(null)
	consoleObject.log = (...args: any[]) => pushLog('log', args)
	consoleObject.info = (...args: any[]) => pushLog('info', args)
	consoleObject.warn = (...args: any[]) => pushLog('warn', args)
	consoleObject.error = (...args: any[]) => pushLog('error', args)
	consoleObject.debug = (...args: any[]) => pushLog('debug', args)
	consoleObject.assert = (condition?: unknown, ...args: any[]) => {
		if (condition) return
		pushLog('error', args.length > 0 ? ['Assertion failed:', ...args] : ['Assertion failed'])
	}
	consoleObject.clear = () => {
		logs.length = 0
		groupDepth = 0
		counters.clear()
		timers.clear()
	}
	consoleObject.count = (label = 'default') => {
		const next = (counters.get(label) ?? 0) + 1
		counters.set(label, next)
		pushLog('log', [`${label}: ${next}`])
	}
	consoleObject.countReset = (label = 'default') => {
		counters.delete(label)
	}
	consoleObject.dir = (item?: unknown, options?: unknown) => pushLog('log', options === undefined ? [item] : [item, options])
	consoleObject.dirxml = (...args: any[]) => pushLog('log', args)
	consoleObject.group = (...args: any[]) => {
		if (args.length > 0) pushLog('log', args)
		groupDepth += 1
	}
	consoleObject.groupCollapsed = (...args: any[]) => {
		if (args.length > 0) pushLog('log', args)
		groupDepth += 1
	}
	consoleObject.groupEnd = () => {
		groupDepth = Math.max(0, groupDepth - 1)
	}
	consoleObject.table = (tabularData?: unknown, properties?: string[]) => {
		pushLog('log', properties && properties.length > 0 ? [tabularData, { properties }] : [tabularData])
	}
	consoleObject.time = (label = 'default') => {
		timers.set(label, getNowMs())
	}
	consoleObject.timeEnd = (label = 'default') => {
		if (!timers.has(label)) {
			pushLog('warn', [`Timer '${label}' does not exist`])
			return
		}
		pushLog('log', [formatTimerMessage(label)])
		timers.delete(label)
	}
	consoleObject.timeLog = (label = 'default', ...args: any[]) => {
		if (!timers.has(label)) {
			pushLog('warn', [`Timer '${label}' does not exist`])
			return
		}
		pushLog('log', [formatTimerMessage(label), ...args])
	}
	consoleObject.trace = (...args: any[]) => {
		const trace = new Error('Trace').stack
		pushLog('debug', trace ? [...args, trace] : args)
	}

	g.console = consoleObject
	return {
		logs,
		restore: () => {
			g.console = originalConsole
		},
	}
}

function normalizeSandboxUserCode(code: string): string {
	return code.replace(/(^|\n)([ \t]*)export\s+default\b/, '$1$2return ')
}

const sandboxJson = Object.freeze({
	...JSON,
	parse: JSON.parse.bind(JSON),
	stringify() {
		throw new Error('JSON.stringify is disabled in sandbox user code. Log plain objects or manually copy primitive fields into plain objects instead.')
	},
})

export async function runUserCode(args: { code: string; globals: Record<string, any> }): Promise<any> {
	const globals = {
		...args.globals,
		JSON: sandboxJson,
	}
	const names = Object.keys(globals)
	const values = names.map((k) => (globals as any)[k])
	const normalizedCode = normalizeSandboxUserCode(args.code)
	// eslint-disable-next-line no-new-func
	const fn = new Function(...names, `${normalizedCode}\n//# sourceURL=${SANDBOX_USER_CODE_FILE}\n`)
	let value = fn(...values)
	if (value && typeof (value as any).then === 'function') value = await value
	return value
}

function buildExecResult(args: {
	value: unknown
	logs: SandboxWorkerConsoleLog[]
	error?: SandboxWorkerExecutionErrorDetails
	toJSONResult?: unknown
}): SandboxWorkerExecWithBuildApiResult {
	const transportValue = sanitizeForTransport(args.value)
	const transportLogs = args.logs.map((log) => ({
		...log,
		message: sanitizeForTransport(log.message),
	}))
	const transportToJSONResult = sanitizeForTransport(args.toJSONResult)
	return {
		value: transportValue,
		logs: transportLogs,
		error: args.error ? sanitizeForTransport(args.error) as SandboxWorkerExecutionErrorDetails : undefined,
		toJSONResult: transportToJSONResult,
		globalsJSON: transportToJSONResult,
	}
}

function summarizeSandboxGlobalValue(name: string, value: unknown): SandboxBuildApiGlobalEntry {
	if (value === null) return { name, type: 'null', preview: 'null' }
	if (value === undefined) return { name, type: 'undefined', preview: 'undefined' }
	if (typeof value === 'string') {
		const preview = value.length > 120 ? `${value.slice(0, 117)}...` : value
		return { name, type: 'string', preview }
	}
	if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' || typeof value === 'symbol') {
		return { name, type: typeof value, preview: String(value) }
	}
	if (typeof value === 'function') {
		const keys = Object.keys(value).slice(0, 12)
		return {
			name,
			type: 'function',
			constructorName: (value as { constructor?: { name?: string } }).constructor?.name,
			preview: (value as Function).name ? `function ${(value as Function).name}` : 'function',
			keys: keys.length ? keys : undefined,
		}
	}
	if (Array.isArray(value)) {
		return {
			name,
			type: 'array',
			constructorName: value.constructor?.name,
			preview: `Array(${value.length})`,
			length: value.length,
		}
	}
	const objectValue = value as Record<string, unknown>
	const keys = Object.keys(objectValue).slice(0, 12)
	const constructorName = (objectValue as { constructor?: { name?: string } }).constructor?.name
	return {
		name,
		type: 'object',
		constructorName: constructorName && constructorName !== 'Object' ? constructorName : undefined,
		preview: constructorName && constructorName !== 'Object' ? constructorName : 'Object',
		keys: keys.length ? keys : undefined,
	}
}

async function createAgentIndexInstance(args: {
	entryPoint: string
	buildApiPayload: unknown
	logs: SandboxWorkerConsoleLog[]
	loadAgentModule: SandboxAgentLoader
}): Promise<AgentIndex<any, any, any>> {
	let mod: any
	try {
		mod = await args.loadAgentModule(args.entryPoint)
	} catch (err) {
		throw new SandboxWorkerExecutionError(err, buildExecResult({
			value: undefined,
			logs: args.logs,
			error: buildExecutionErrorDetails({
				cause: err,
				phase: 'load_entry_module',
			}),
		}))
	}
	const exportKeys = Object.keys(mod ?? {}).filter((k) => k !== 'default' && k !== '__esModule')
	if (exportKeys.length > 0) {
		throw new Error(
			`AgentIndex module must only default-export one class. Unexpected exports: ${exportKeys.join(', ')}`
		)
	}

	const AgentIndexClass = mod?.default
	if (typeof AgentIndexClass !== 'function') {
		throw new Error('AgentIndex module missing default export class')
	}

	const agentIndex = new AgentIndexClass(args.buildApiPayload) as AgentIndex<any, any, any>
	if (!agentIndex || typeof (agentIndex as any).buildAPI !== 'function') throw new Error('AgentIndex class missing method: buildAPI')
	if (!agentIndex || typeof (agentIndex as any).toJSON !== 'function') throw new Error('AgentIndex class missing method: toJSON')
	return agentIndex
}

async function buildAgentApiGlobals(args: {
	entryPoint: string
	agentIndex: AgentIndex<any, any, any>
	logs: SandboxWorkerConsoleLog[]
}): Promise<Record<string, any>> {
	try {
		const apiGlobals = await Promise.resolve(args.agentIndex.buildAPI())
		const globals = {
			...(apiGlobals ?? {}),
		}
		return await wrapGlobalsWithRuntimeTypeGuard({
			entryPoint: args.entryPoint,
			globals,
		})
	} catch (err) {
		throw new SandboxWorkerExecutionError(err, buildExecResult({
			value: undefined,
			logs: args.logs,
			error: buildExecutionErrorDetails({
				cause: err,
				phase: 'build_api',
			}),
		}))
	}
}

export function installSandboxWorkerWithLoader(loadAgentModule: SandboxAgentLoader) {
	installWorkerShims()

	// Allow multiple modules to register handlers without installing multiple
	// competing message listeners (important for host-specific worker entry points).
	const g: any = self as any
	if (!g.__sandboxWorkerHandlers) g.__sandboxWorkerHandlers = {}

	if (g.__sandboxWorkerInstalled) return
	g.__sandboxWorkerInstalled = true

	const handlers: SandboxWorkerHandlers = {
		exec: async (payload: { code: string; globals: Record<string, any> }) => {
			const { logs, restore } = createConsoleCapture()
			try {
				const value = await runUserCode({ code: payload.code, globals: payload.globals ?? {} })
				const result: SandboxWorkerExecResult = {
					value,
					logs,
				}
				return result
			} catch (err) {
				throw new SandboxWorkerExecutionError(err, {
					value: undefined,
					logs,
					error: buildExecutionErrorDetails({
						cause: err,
						phase: 'execute',
						code: payload.code,
					}),
				})
			} finally {
				restore()
			}
		},
		build_api_globals_snapshot: async (payload: {
			entryPoint: string
			buildApiPayload: unknown
		}): Promise<SandboxBuildApiGlobalsSnapshotResult> => {
			const { logs, restore } = createConsoleCapture()
			try {
				const agentIndex = await createAgentIndexInstance({
					entryPoint: payload.entryPoint,
					buildApiPayload: payload.buildApiPayload,
					logs,
					loadAgentModule,
				})
				const globals = await buildAgentApiGlobals({ entryPoint: payload.entryPoint, agentIndex, logs })
				const entries = Object.entries(globals ?? {}).map(([name, value]) => summarizeSandboxGlobalValue(name, value))
				return { entries }
			} catch (err) {
				if (err instanceof SandboxWorkerExecutionError) throw err
				throw new SandboxWorkerExecutionError(err, buildExecResult({
					value: undefined,
					logs,
					error: buildExecutionErrorDetails({
						cause: err,
						phase: 'build_api',
					}),
				}))
			} finally {
				restore()
			}
		},
		exec_with_build_api: async (payload: {
			code: string
			entryPoint: string
			buildApiPayload: unknown
		}) => {
				const { logs, restore } = createConsoleCapture()
			let toJSONResult: unknown = undefined
			try {
					const agentIndex = await createAgentIndexInstance({
						entryPoint: payload.entryPoint,
						buildApiPayload: payload.buildApiPayload,
						logs,
						loadAgentModule,
					})

					const globals = await buildAgentApiGlobals({ entryPoint: payload.entryPoint, agentIndex, logs })

					let value: unknown
					try {
						value = await runUserCode({ code: payload.code, globals: globals ?? {} })
					} catch (err) {
						throw new SandboxWorkerExecutionError(err, buildExecResult({
							value: undefined,
							logs,
							error: buildExecutionErrorDetails({
								cause: err,
								phase: 'execute_user_code',
								code: payload.code,
							}),
						}))
					}

					try {
						toJSONResult = await Promise.resolve(agentIndex.toJSON())
					} catch (err) {
						throw new SandboxWorkerExecutionError(err, buildExecResult({
							value,
							logs,
							error: buildExecutionErrorDetails({
								cause: err,
								phase: 'serialize_result',
							}),
						}))
					}

					return buildExecResult({
						value,
						logs,
						toJSONResult,
					})
			} catch (err) {
					if (err instanceof SandboxWorkerExecutionError) throw err
					throw new SandboxWorkerExecutionError(err, buildExecResult({
						value: undefined,
						logs,
						toJSONResult,
						error: buildExecutionErrorDetails({
							cause: err,
							phase: 'build_api',
						}),
					}))
			} finally {
				restore()
			}
		},
	}

	Object.assign(g.__sandboxWorkerHandlers, handlers)

	self.addEventListener('message', async (ev: MessageEvent<WorkerRpcRequest<any>>) => {
		const msg = ev.data
		if (!msg || typeof msg.requestId !== 'string') return

		const respond = (res: WorkerRpcResponse) => {
			;(self as any).postMessage(sanitizeForTransport(res))
		}

		try {
			const allHandlers: SandboxWorkerHandlers = (self as any).__sandboxWorkerHandlers ?? {}
			const handler = allHandlers[msg.type]
			if (!handler) {
				respond({ requestId: msg.requestId, ok: false, error: `Unknown request type: ${String(msg.type)}` })
				return
			}

			const result = await handler(msg.payload)
			respond({ requestId: msg.requestId, ok: true, result })
		} catch (err: any) {
			const diagnostics = err instanceof SandboxWorkerExecutionError ? err.diagnostics : undefined
			respond({
				requestId: msg.requestId,
				ok: false,
				error: String(err?.message || err),
				result: diagnostics,
			})
		}
	})
}
