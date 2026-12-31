import { defineConfig } from 'vitest/config';
import unitConfig from './vitest.config.js';

export default defineConfig({
  ...unitConfig,
  test: {
    ...unitConfig.test,
    include: ['tests/mixed-versions.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
});
