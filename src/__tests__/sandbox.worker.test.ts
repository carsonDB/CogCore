import { describe, expect, it, vi } from 'vitest'

import {
	buildExecutionErrorDetails,
	createConsoleCapture,
	extractExecutionErrorLocation,
	isEnvironmentConsoleMessage,
	runUserCode,
} from '../sandbox/sandbox.worker.js'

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
			stack: 'Error: boom\n    at sandbox-user-code.js:3:7',
			code,
		})

		expect(location).toEqual({
			fileName: 'sandbox-user-code.js',
			line: 3,
			column: 7,
			excerpt: [
				'  1| const value = 1',
				'  2| console.log(value)',
				'> 3| throw new Error("boom")',
			],
		})
	})

	it('sanitizes bundled localhost frames while preserving user-code stack locations', () => {
		const code = [
			'const value = 1',
			'throw new Error("boom")',
		].join('\n')
		const error = new Error('boom')
		error.stack = [
			'Error: boom',
			'    at sandbox-user-code.js:2:7',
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
			line: 2,
			column: 7,
			excerpt: [
				'  1| const value = 1',
				'> 2| throw new Error("boom")',
			],
		})
		expect(details.stack).toContain('sandbox-user-code.js:2:7')
		expect(details.stack).not.toContain('https://localhost:3001/')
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

