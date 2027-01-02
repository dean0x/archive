import { defineConfig } from 'vitest/config';
import unitConfig from './vitest.config.js';

export default defineConfig({
  ...unitConfig,
  test: {
    ...unitConfig.test,
    include: [
      'packages/archive/test/deadline.test.ts',
      'packages/archive/test/engine-cut.test.ts',
      'packages/archive/test/key-table.test.ts',
      'packages/archive/test/mcp-frames.test.ts',
      'packages/archive/test/read-state.test.ts',
      'packages/archive/test/render.test.ts',
      'packages/cli/test/platform-command.test.ts',
      'packages/cli/test/stdin.test.ts',
      'packages/cli/test/windows-bin.test.ts',
      'packages/contract/test/errors.test.ts',
      'packages/contract/test/lifecycle.test.ts',
      'packages/contract/test/parse.test.ts',
      'packages/curation/test/reply-schema.test.ts',
      'packages/curation/test/report.test.ts',
    ],
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
});
