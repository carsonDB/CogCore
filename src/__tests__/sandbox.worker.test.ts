import { describe, expect, it, vi } from 'vitest'

import {
	buildExecutionErrorDetails,
	createConsoleCapture,
	extractExecutionErrorLocation,
	isEnvironmentConsoleMessage,
	runUserCode,
} from '../sandbox/sandbox.worker.js'
import { createSingleEntrySandboxAgentLoader } from '../sandbox/workerAdapters.js'

describe('sandbox worker helpers', () => {
	it('classifies Vite and HMR logs as environment logs', () => {
		expect(isEnvironmentConsoleMessage('[vite] connecting...')).toBe(true)
		expect(isEnvironmentConsoleMessage('[vite] connected.')).toBe(true)
		expect(isEnvironmentConsoleMessage('[hmr] update available')).toBe(true)
		expect(isEnvironmentConsoleMessage('user output')).toBe(false)
	})

	it('extracts line-aware locations from sandbox stack traces', () => {
		const code = [
			'const value = 1',
			'console.log(value)',
			'throw new Error("boom")',
		].join('\n')
		const location = extractExecutionErrorLocation({
			stack: 'Error: boom\n    at sandbox-user-code.js:5:7',
			code,
		})

		expect(location).toEqual({
			fileName: 'sandbox-user-code.js',
			lineIndex: 2,
			columnIndex: 6,
			excerpt: [
				'  0| const value = 1',
				'  1| console.log(value)',
				'> 2| throw new Error("boom")',
			],
		})
	})

	it('removes the Function-constructor wrapper drift from real user-code errors', async () => {
		const code = [
			'const value = 1',
			'throw new Error("boom")',
		].join('\n')

		try {
			await runUserCode({ code, globals: {} })
			throw new Error('Expected user code to fail')
		} catch (cause) {
			const details = buildExecutionErrorDetails({
				cause,
				phase: 'execute_user_code',
				code,
			})
			expect(details.location).toMatchObject({
				lineIndex: 1,
			})
			expect(details.location?.excerpt).toContain('> 1| throw new Error("boom")')
		}
	})

	it('sanitizes bundled localhost frames while preserving user-code stack locations', () => {
		const code = [
			'const value = 1',
			'throw new Error("boom")',
		].join('\n')
		const error = new Error('boom')
		error.stack = [
			'Error: boom',
			'    at sandbox-user-code.js:4:7',
			'    at https://localhost:3001/src_sandbox_slideAgent_worker_ts.js:918:17',
			'    at __webpack_require__ (https://localhost:3001/taskpane.js:12:3)',
		].join('\n')

		const details = buildExecutionErrorDetails({
			cause: error,
			phase: 'execute_user_code',
			code,
		})

		expect(details.location).toEqual({
			fileName: 'sandbox-user-code.js',
			lineIndex: 1,
			columnIndex: 6,
			excerpt: [
				'  0| const value = 1',
				'> 1| throw new Error("boom")',
			],
		})
		expect(details.stack).toContain('sandbox-user-code.js:4:7')
		expect(details.stack).not.toContain('https://localhost:3001/')
	})

	it('normalizes execution error fallback fields', () => {
		const nameless = new Error('plain failure')
		nameless.name = ''
		nameless.stack = { not: 'a string' } as never

		const namelessDetails = buildExecutionErrorDetails({
			cause: nameless,
			phase: 'execute',
		})

		expect(namelessDetails.name).toBe('Error')
		expect(namelessDetails.message).toBe('plain failure')
		expect(namelessDetails.stack).toBeUndefined()
		expect(namelessDetails.location).toBeUndefined()
		expect(namelessDetails.errorFingerprint).toContain('execute|error|plain failure')

		const causeFallback = new Error('ignored')
		causeFallback.name = 'CustomFailure'
		causeFallback.message = undefined as never
		causeFallback.toString = () => 'fallback from cause'

		const fallbackDetails = buildExecutionErrorDetails({
			cause: causeFallback,
			phase: 'build_api',
		})

		expect(fallbackDetails.name).toBe('CustomFailure')
		expect(fallbackDetails.message).toBe('fallback from cause')
		expect(fallbackDetails.errorFingerprint).toContain('build_api|customfailure|fallback from cause')
	})

	it('loads only the configured single sandbox entry point', async () => {
		const module = { default: class TestAgentIndex {} } as never
		const loadModule = vi.fn(async () => module)
		const loadEntry = createSingleEntrySandboxAgentLoader('svg', loadModule)

		await expect(loadEntry('svg')).resolves.toBe(module)
		expect(loadModule).toHaveBeenCalledOnce()

		await expect(loadEntry('slides')).rejects.toThrow('Unknown entryPoint: slides')
		expect(loadModule).toHaveBeenCalledOnce()
	})

	it('disables JSON.stringify inside sandbox user code', async () => {
		await expect(runUserCode({
			code: 'return JSON.stringify({ ok: true })',
			globals: {},
		})).rejects.toThrow('JSON.stringify is disabled in sandbox user code')
	})

	it('keeps JSON.parse available inside sandbox user code', async () => {
		await expect(runUserCode({
			code: 'return JSON.parse("{\\"ok\\":true}").ok',
			globals: {},
		})).resolves.toBe(true)
	})

	it('installs an isolated sandbox console with common console methods', () => {
		const originalConsole = globalThis.console
		const capture = createConsoleCapture()

		expect(globalThis.console).not.toBe(originalConsole)
		expect(Object.getPrototypeOf(globalThis.console)).toBeNull()

		globalThis.console.count('frame')
		globalThis.console.count('frame')
		globalThis.console.assert(false, 'broken')
		globalThis.console.group('outer')
		globalThis.console.log('inside')
		globalThis.console.groupEnd()

		expect(capture.logs).toEqual([
			{ level: 'log', message: 'frame: 1' },
			{ level: 'log', message: 'frame: 2' },
			{ level: 'error', message: 'Assertion failed: broken' },
			{ level: 'log', message: 'outer' },
			{ level: 'log', message: '  inside' },
		])

		capture.restore()
		expect(globalThis.console).toBe(originalConsole)
	})

	it('renders logged objects recursively instead of [object Object]', () => {
		const originalConsole = globalThis.console
		const capture = createConsoleCapture()

		globalThis.console.log('Size:', { type: 'value', value: 45 })
		globalThis.console.log({ fontFace: { type: 'value', value: 'Calibri' }, missing: undefined })

		expect(capture.logs).toEqual([
			{ level: 'log', message: 'Size: { type: value, value: 45 }' },
			{ level: 'log', message: '{ fontFace: { type: value, value: Calibri }, missing: undefined }' },
		])

		capture.restore()
		expect(globalThis.console).toBe(originalConsole)
	})
})

