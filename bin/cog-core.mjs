#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [, , command, ...args] = process.argv

if (command !== 'build-api-specs') {
	console.error([
		'Usage: cog-core <command>',
		'',
		'Commands:',
		'  build-api-specs  Generate API specs from host-owned *.api.ts files.',
	].join('\n'))
	process.exitCode = 1
	process.exit()
}

const here = dirname(fileURLToPath(import.meta.url))
const script = resolve(here, '../dist/agents/build_API_graph.mjs')
const require = createRequire(import.meta.url)
const tsxImport = pathToFileURL(require.resolve('tsx')).href
const runnerArgs = script.endsWith('.ts') || script.endsWith('.tsx') || script.endsWith('.mts')
	? ['--import', tsxImport, script, ...args]
	: [script, ...args]
const result = spawnSync(process.execPath, runnerArgs, {
	stdio: 'inherit',
})

if (typeof result.status === 'number') {
	process.exitCode = result.status
} else if (result.error) {
	console.error(result.error)
	process.exitCode = 1
}
