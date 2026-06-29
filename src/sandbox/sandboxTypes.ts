export type WorkerRpcRequest<TPayload = unknown> = {
	requestId: string
	type: string
	payload: TPayload
}

export type WorkerRpcResponse<TResult = unknown> =
	| { requestId: string; ok: true; result: TResult }
	| { requestId: string; ok: false; error: string; result?: TResult }

export type SandboxExecArgs = {
	code: string
	globals: Record<string, any>
}

export type SandboxExecResult = {
	value: any
	logs: any[]
}

export type SandboxEditPptxSlideArgs = {
	pptxBytes: Uint8Array
	slideIndex: number
	code: string
}

export type SandboxEditPptxSlideResult = {
	editedDeckBytes: Uint8Array
	originalSlideXmlBase64: string
	newSlideXmlBase64: string
	logs: any[]
	picturePlaceholders?: Array<{ name: string; imageSource: string }>
}

export type SandboxWorkerConsoleLog = {
	level: 'log' | 'info' | 'warn' | 'error' | 'debug'
	message: any
}

export type SandboxWorkerExecutionPhase =
	| 'load_entry_module'
	| 'build_api'
	| 'execute_user_code'
	| 'serialize_result'
	| 'execute'

export type SandboxWorkerExecutionLocation = {
	fileName?: string
	/** Zero-based line index in the authored user code. */
	lineIndex: number
	/** Zero-based column index in the authored user code. */
	columnIndex?: number
	excerpt?: string[]
}

export type SandboxWorkerExecutionErrorDetails = {
	name: string
	message: string
	phase: SandboxWorkerExecutionPhase
	stack?: string
	errorFingerprint: string
	location?: SandboxWorkerExecutionLocation
}

export type SandboxWorkerExecResult = {
	value: any
	logs: SandboxWorkerConsoleLog[]
	error?: SandboxWorkerExecutionErrorDetails
}

export type SandboxWorkerExecWithBuildApiResult = SandboxWorkerExecResult & {
	toJSONResult?: unknown
	globalsJSON?: unknown
}

export type SandboxBuildApiGlobalEntry = {
	name: string
	type: string
	constructorName?: string
	preview?: string
	keys?: string[]
	length?: number
}

export type SandboxBuildApiGlobalsSnapshotResult = {
	entries: SandboxBuildApiGlobalEntry[]
}

export type SandboxWorkerHandlers = Record<string, (payload: any) => any | Promise<any>>

export abstract class AgentIndex<
	TPayload = unknown,
	TGlobals extends Record<string, any> = Record<string, any>,
	TJson = unknown,
> {
	protected readonly payload: TPayload

	constructor(payload: TPayload) {
		this.payload = payload
	}

	abstract buildAPI(): Promise<TGlobals> | TGlobals
	abstract toJSON(): Promise<TJson> | TJson
}
