export type {
	SandboxEditPptxSlideArgs,
	SandboxEditPptxSlideResult,
	SandboxBuildApiGlobalsSnapshotResult,
	SandboxExecArgs,
	SandboxExecResult,
	SandboxWorkerExecWithBuildApiResult,
	WorkerRpcRequest,
	WorkerRpcResponse,
} from './sandboxTypes.js'

export type SandboxEntryPoint = string
export type SandboxWorkerFactory = () => Worker
export type WorkerRpcRequestOptions = {
	signal?: AbortSignal
	timeoutMs?: number
}

import type {
	SandboxBuildApiGlobalsSnapshotResult,
	SandboxExecArgs,
	SandboxExecResult,
	SandboxWorkerExecWithBuildApiResult,
	WorkerRpcRequest,
	WorkerRpcResponse,
} from './sandboxTypes.js'

export class WorkerRpcError<TResult = unknown> extends Error {
	readonly result?: TResult

	constructor(message: string, result?: TResult) {
		super(message)
		this.name = 'WorkerRpcError'
		this.result = result
	}
}

function newRequestId(): string {
	return `${Date.now()}_${Math.random().toString(16).slice(2)}`
}

export class WorkerRpcClient {
	private createWorker: () => Worker

	constructor(createWorker: () => Worker) {
		this.createWorker = createWorker
	}

	request<TResult = unknown, TPayload = unknown>(
		type: string,
		payload: TPayload,
		options?: WorkerRpcRequestOptions,
	): Promise<TResult> {
		const requestId = newRequestId()
		const worker = this.createWorker()

		return new Promise<TResult>((resolve, reject) => {
			let finished = false
			const timeoutMs = options?.timeoutMs ?? 30_000
			const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0
				? setTimeout(() => {
					cleanup()
					reject(new Error(`Worker RPC timed out after ${timeoutMs}ms`))
				}, timeoutMs)
				: undefined

			const cleanup = () => {
				if (finished) return
				finished = true
				if (timeout) clearTimeout(timeout)
				worker.removeEventListener('message', onMessage)
				worker.removeEventListener('messageerror', onMessageError)
				worker.removeEventListener('error', onError)
				options?.signal?.removeEventListener('abort', onAbort)
				try { worker.terminate() } catch {}
			}

			const onAbort = () => {
				cleanup()
				reject(new DOMException('Aborted', 'AbortError'))
			}

			const onMessage = (ev: MessageEvent<WorkerRpcResponse<TResult>>) => {
				const msg = ev.data
				if (!msg || msg.requestId !== requestId) return
				cleanup()
				if (msg.ok) resolve(msg.result)
				else reject(new WorkerRpcError<TResult>(msg.error || 'Worker RPC error', msg.result))
			}

			const onMessageError = () => {
				cleanup()
				reject(new Error('Worker messageerror'))
			}

			const onError = (err: ErrorEvent) => {
				cleanup()
				reject(err.error ?? new Error(err.message))
			}

			if (options?.signal?.aborted) return onAbort()
			options?.signal?.addEventListener('abort', onAbort, { once: true })

			worker.addEventListener('message', onMessage)
			worker.addEventListener('messageerror', onMessageError)
			worker.addEventListener('error', onError)

			const req: WorkerRpcRequest<TPayload> = { requestId, type, payload }
			worker.postMessage(req)
		})
	}
}

export class SandboxClientCore {
	private rpc: WorkerRpcClient

	constructor(createWorker: () => Worker) {
		this.rpc = new WorkerRpcClient(createWorker)
	}

	exec(args: SandboxExecArgs, options?: WorkerRpcRequestOptions): Promise<SandboxExecResult> {
		return this.rpc.request<SandboxExecResult>('exec', {
			code: args.code,
			globals: args.globals,
		}, options)
	}

	execWithBuildApi(
		args: { code: string; entryPoint: string; buildApiPayload: unknown },
		options?: WorkerRpcRequestOptions,
	): Promise<SandboxWorkerExecWithBuildApiResult> {
		return this.rpc.request<SandboxWorkerExecWithBuildApiResult>('exec_with_build_api', {
			code: args.code,
			entryPoint: args.entryPoint,
			buildApiPayload: args.buildApiPayload,
		}, options)
	}

	getBuildApiGlobalsSnapshot(
		args: { entryPoint: string; buildApiPayload: unknown },
		options?: WorkerRpcRequestOptions,
	): Promise<SandboxBuildApiGlobalsSnapshotResult> {
		return this.rpc.request<SandboxBuildApiGlobalsSnapshotResult>('build_api_globals_snapshot', {
			entryPoint: args.entryPoint,
			buildApiPayload: args.buildApiPayload,
		}, options)
	}
}
