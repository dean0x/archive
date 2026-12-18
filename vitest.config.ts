import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import curation from './packages/curation/package.json' with { type: 'json' };

// Use Vitest for Node tests and per-file setup without a browser or an adapter.
export default defineConfig({
  resolve: {
    // Use the source so curation shares the archive module with the rest of the test.
    alias: [{
      find: new RegExp(`^${curation.name.replaceAll('.', '\\.')}$`, 'u'),
      replacement: fileURLToPath(new URL('./packages/curation/src/index.ts', import.meta.url)),
    }],
  },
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
