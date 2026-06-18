import { defineConfig } from 'vitest/config'

export default defineConfig({
	test: {
		environment: 'node',
		include: ['src/__tests__/**/*.test.ts'],
		coverage: {
			provider: 'v8',
			all: true,
			include: [
				'src/sandbox/**/*.ts',
				'src/validation/**/*.ts',
				'src/runtimeGuard/**/*.ts',
				'src/agents/codeAgent.ts',
				'src/agents/codeAgentVerification.ts',
			],
			exclude: ['src/**/*.d.ts'],
			reporter: ['text', 'json-summary', 'lcov'],
			reportsDirectory: './coverage',
			thresholds: {
				// Ratchet from the measured baseline. Raise these values as the
				// worker-handler and runtime-guard branch matrices expand.
				lines: 62,
				functions: 72,
				statements: 62,
				branches: 62,
			},
		},
	},
})
