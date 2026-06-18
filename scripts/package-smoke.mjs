import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const packageRoot = resolve(import.meta.dirname, '..')
const packageJson = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
const pnpmCommand = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
const smokeRoot = mkdtempSync(join(tmpdir(), 'cog-core-package-smoke-'))
const packRoot = join(smokeRoot, 'pack')
const installRoot = join(smokeRoot, 'consumer')

try {
	mkdirSync(packRoot, { recursive: true })
	mkdirSync(installRoot, { recursive: true })
	execFileSync(pnpmCommand, ['pack', '--pack-destination', packRoot], {
		cwd: packageRoot,
		shell: process.platform === 'win32',
		stdio: 'inherit',
	})
	const tarball = join(packRoot, `${packageJson.name}-${packageJson.version}.tgz`)
	writeFileSync(join(installRoot, 'package.json'), JSON.stringify({
		name: 'cog-core-package-smoke',
		private: true,
		type: 'module',
	}, null, 2))

	execFileSync(pnpmCommand, [
		'add',
		'--prefer-offline',
		'--ignore-scripts',
		'--dir',
		installRoot,
		tarball,
	], {
		cwd: smokeRoot,
		shell: process.platform === 'win32',
		stdio: 'inherit',
	})

	const exportKeys = Object.keys(packageJson.exports)
		.filter((key) => key !== './package.json')
	const smokeScript = [
		`const exportKeys = ${JSON.stringify(exportKeys)};`,
		`const packageName = ${JSON.stringify(packageJson.name)};`,
		'for (const key of exportKeys) {',
		"  const specifier = key === '.' ? packageName : `${packageName}/${key.slice(2)}`;",
		'  await import(specifier);',
		'  console.log(`imported ${specifier}`);',
		'}',
	].join('\n')
	const smokeScriptPath = join(installRoot, 'smoke.mjs')
	writeFileSync(smokeScriptPath, smokeScript)
	execFileSync(process.execPath, [smokeScriptPath], {
		cwd: installRoot,
		stdio: 'inherit',
	})

	console.log(`Package smoke test passed for ${basename(tarball)} (${exportKeys.length} exports).`)
} finally {
	rmSync(smokeRoot, { recursive: true, force: true })
}
