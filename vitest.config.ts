import { defineConfig } from 'vitest/config';

// Use Vitest for Node tests and per-file setup without a browser or an adapter.
export default defineConfig({
  test: {
    pool: 'forks',
    isolate: true,
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 10_000,
    setupFiles: ['tests/setup/isolate-env.ts'],
    include: ['tests/**/*.test.ts', 'packages/*/test/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/test/perf/**'],
  },
});
