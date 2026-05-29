import path from 'path'
import { defineConfig } from '../shared/node_modules/vitest/dist/config.js'

export default defineConfig({
	test: {
		environment: 'node',
		include: ['src/__tests__/**/*.test.ts'],
	},
	resolve: {
		alias: {
			'@shared': path.resolve(__dirname, '../shared'),
		},
	},
})
