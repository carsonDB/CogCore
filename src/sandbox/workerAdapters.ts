import type { SandboxAgentModule } from './sandbox.worker'
import { installSandboxWorkerWithLoader } from './sandbox.worker'
import type { SandboxEntryPoint } from './core'
import { registerApiSpecLoader, type ApiSpecLoader } from '../runtimeGuard'

export function installSingleEntrySandboxWorker(entryPoint: SandboxEntryPoint, loadModule: () => Promise<SandboxAgentModule>, loadApiSpec?: ApiSpecLoader): void {
	if (loadApiSpec) registerApiSpecLoader(entryPoint, loadApiSpec)
	installSandboxWorkerWithLoader(async (requestedEntryPoint: string) => {
		if (requestedEntryPoint !== entryPoint) throw new Error(`Unknown entryPoint: ${requestedEntryPoint}`)
		return await loadModule()
	})
}
