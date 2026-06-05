import type { SandboxAgentModule } from './sandbox.worker.js'
import { installSandboxWorkerWithLoader } from './sandbox.worker.js'
import type { SandboxEntryPoint } from './core.js'
import { registerApiSpecLoader, type ApiSpecLoader } from '../runtimeGuard/index.js'

export function installSingleEntrySandboxWorker(entryPoint: SandboxEntryPoint, loadModule: () => Promise<SandboxAgentModule>, loadApiSpec?: ApiSpecLoader): void {
	if (loadApiSpec) registerApiSpecLoader(entryPoint, loadApiSpec)
	installSandboxWorkerWithLoader(async (requestedEntryPoint: string) => {
		if (requestedEntryPoint !== entryPoint) throw new Error(`Unknown entryPoint: ${requestedEntryPoint}`)
		return await loadModule()
	})
}
