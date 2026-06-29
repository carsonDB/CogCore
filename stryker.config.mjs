export default {
	plugins: ['@stryker-mutator/vitest-runner'],
	testRunner: 'vitest',
	mutate: [
		'src/sandbox/**/*.ts',
		'src/validation/**/*.ts',
		'src/runtimeGuard/**/*.ts',
		'src/agents/codeAgentVerification.ts',
		'!src/**/*.d.ts',
	],
	thresholds: {
		high: 90,
		low: 25,
		break: 25,
	},
	reporters: ['clear-text', 'progress', 'html'],
	coverageAnalysis: 'perTest',
}
