import { readdirSync, readFileSync, statSync } from 'node:fs'
import { relative, resolve } from 'node:path'

const packageRoot = resolve(import.meta.dirname, '..')
const forbiddenWorkspaceNames = [
	'@shared',
	'shared',
	'slide-addin',
	'video-editor',
	'cf-workers',
	'slide-site',
	'pptx_editor',
]
const sourceExtensions = new Set(['.js', '.mjs', '.ts', '.tsx', '.mts'])
const importPattern = /(?:from\s+|import\s*\(|require\s*\()\s*['"]([^'"]+)['"]/g
const violations = []

function extension(path) {
	const match = path.match(/(\.[^.\\/]+)$/)
	return match?.[1] ?? ''
}

function walk(directory) {
	for (const name of readdirSync(directory)) {
		if (name === 'dist' || name === 'node_modules' || name === 'coverage') continue
		const path = resolve(directory, name)
		if (statSync(path).isDirectory()) {
			walk(path)
			continue
		}
		if (!sourceExtensions.has(extension(path))) continue
		const text = readFileSync(path, 'utf8')
		for (const match of text.matchAll(importPattern)) {
			const specifier = match[1]
			const forbiddenPackage = forbiddenWorkspaceNames.find((workspaceName) =>
				specifier === workspaceName || specifier.startsWith(`${workspaceName}/`),
			)
			const escapesPackage = specifier.startsWith('../')
				&& !resolve(path, '..', specifier).startsWith(packageRoot)
			if (forbiddenPackage || escapesPackage) {
				violations.push(`${relative(packageRoot, path)} imports ${specifier}`)
			}
		}
	}
}

walk(resolve(packageRoot, 'src'))
walk(resolve(packageRoot, 'bin'))

if (violations.length > 0) {
	console.error('CogCore must not depend on another workspace:')
	for (const violation of violations) console.error(`- ${violation}`)
	process.exitCode = 1
} else {
	console.log('CogCore workspace dependency boundary is clean.')
}
