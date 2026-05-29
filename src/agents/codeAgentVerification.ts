import type {
	SandboxWorkerExecWithBuildApiResult,
	SandboxWorkerExecutionErrorDetails,
} from '../../../shared/sandbox/sandboxTypes'

export type CodeAgentVerificationStage = 'preflight' | 'test'

export type CodeAgentVerificationDetails = {
	logs?: SandboxWorkerExecWithBuildApiResult['logs']
	error?: string
	errorReport?: SandboxWorkerExecutionErrorDetails
	warnings?: string[]
}

export type CodeAgentVerificationSummary = CodeAgentVerificationDetails & {
	stage: CodeAgentVerificationStage
	success: boolean
}

export type CodeAgentToolVerificationSummary = CodeAgentVerificationSummary & {
	enabled: boolean
}

export function normalizeCodeAgentVerificationDetails(result: unknown): CodeAgentVerificationDetails {
	if (!result || typeof result !== 'object') return {}
	const verification = result as CodeAgentVerificationDetails
	return {
		logs: Array.isArray(verification.logs) ? verification.logs : undefined,
		error: typeof verification.error === 'string' && verification.error.trim() ? verification.error : undefined,
		errorReport: verification.errorReport,
		warnings: Array.isArray(verification.warnings) && verification.warnings.length > 0 ? verification.warnings : undefined,
	}
}

export function buildCodeAgentVerificationSummary(args: {
	stage: CodeAgentVerificationStage
	success: boolean
	result?: unknown
}): CodeAgentVerificationSummary {
	return {
		stage: args.stage,
		success: args.success,
		...normalizeCodeAgentVerificationDetails(args.result),
	}
}

export function hasCodeAgentVerificationFailure(
	result: Pick<CodeAgentVerificationSummary, 'error' | 'errorReport'> | undefined,
): boolean {
	if (!result) return false
	if (typeof result.error === 'string' && result.error.trim().length > 0) return true
	return !!result.errorReport
}