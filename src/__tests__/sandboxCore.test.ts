import { describe, expect, it, vi } from 'vitest'

import { WorkerRpcClient, WorkerRpcError } from '../sandbox/core.js'
import type { WorkerRpcResponse } from '../sandbox/sandboxTypes.js'

type Listener = (event: any) => void

class FakeWorker {
	private listeners = new Map<string, Set<Listener>>()
	posted: unknown[] = []
	terminate = vi.fn()

	addEventListener(type: string, listener: Listener) {
		const listeners = this.listeners.get(type) ?? new Set<Listener>()
		listeners.add(listener)
		this.listeners.set(type, listeners)
	}

	removeEventListener(type: string, listener: Listener) {
		this.listeners.get(type)?.delete(listener)
	}

	postMessage(message: unknown) {
		this.posted.push(message)
	}

	emit(type: string, event: unknown) {
		for (const listener of this.listeners.get(type) ?? []) listener(event)
	}
}

function createClient() {
	const worker = new FakeWorker()
	return {
		worker,
		client: new WorkerRpcClient(() => worker as unknown as Worker),
	}
}

describe('WorkerRpcClient', () => {
	it('ignores unrelated responses and resolves the matching response', async () => {
		const { client, worker } = createClient()
		const pending = client.request<number>('sum', { values: [1, 2] })
		const request = worker.posted[0] as { requestId: string }

		worker.emit('message', { data: { requestId: 'other', ok: true, result: 99 } })
		worker.emit('message', { data: { requestId: request.requestId, ok: true, result: 3 } })

		await expect(pending).resolves.toBe(3)
		expect(worker.terminate).toHaveBeenCalledOnce()
	})

	it('preserves structured worker error results', async () => {
		const { client, worker } = createClient()
		const pending = client.request('exec', {})
		const request = worker.posted[0] as { requestId: string }
		const response: WorkerRpcResponse = {
			requestId: request.requestId,
			ok: false,
			error: 'execution failed',
			result: { phase: 'execute' },
		}

		worker.emit('message', { data: response })

		await expect(pending).rejects.toMatchObject({
			name: 'WorkerRpcError',
			message: 'execution failed',
			result: { phase: 'execute' },
		} satisfies Partial<WorkerRpcError>)
		expect(worker.terminate).toHaveBeenCalledOnce()
	})

	it('rejects immediately when already aborted', async () => {
		const { client, worker } = createClient()
		const controller = new AbortController()
		controller.abort()

		await expect(client.request('exec', {}, { signal: controller.signal })).rejects.toMatchObject({
			name: 'AbortError',
		})
		expect(worker.posted).toEqual([])
		expect(worker.terminate).toHaveBeenCalledOnce()
	})

	it('rejects an in-flight request when aborted', async () => {
		const { client, worker } = createClient()
		const controller = new AbortController()
		const pending = client.request('exec', {}, { signal: controller.signal })

		controller.abort()

		await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
		expect(worker.terminate).toHaveBeenCalledOnce()
	})

	it('rejects message and worker errors', async () => {
		const messageFailure = createClient()
		const messagePending = messageFailure.client.request('exec', {})
		messageFailure.worker.emit('messageerror', {})
		await expect(messagePending).rejects.toThrow('Worker messageerror')

		const workerFailure = createClient()
		const workerPending = workerFailure.client.request('exec', {})
		workerFailure.worker.emit('error', { message: 'worker crashed' })
		await expect(workerPending).rejects.toThrow('worker crashed')
	})

	it('terminates workers that exceed the request timeout', async () => {
		vi.useFakeTimers()
		try {
			const { client, worker } = createClient()
			const pending = client.request('exec', {}, { timeoutMs: 25 })
			const assertion = expect(pending).rejects.toThrow('Worker RPC timed out after 25ms')

			await vi.advanceTimersByTimeAsync(25)

			await assertion
			expect(worker.terminate).toHaveBeenCalledOnce()
		} finally {
			vi.useRealTimers()
		}
	})
})
