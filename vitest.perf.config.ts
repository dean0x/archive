import { defineConfig } from 'vitest/config';
import unitConfig from './vitest.config.js';

export default defineConfig({
  ...unitConfig,
  test: {
    ...unitConfig.test,
    include: ['packages/*/test/perf/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
});
