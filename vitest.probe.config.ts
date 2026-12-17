import { defineConfig } from 'vitest/config';
import unitConfig from './vitest.config.js';

// The opt-in probe of the real `claude` command. The normal suite does not include it. See the probe file.
export default defineConfig({
  ...unitConfig,
  test: {
    ...unitConfig.test,
    include: ['packages/*/test/probe/**/*.probe.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
});
