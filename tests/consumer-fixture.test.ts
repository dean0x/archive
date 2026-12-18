import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { spawnWithStdin } from './helpers/spawn.js';

it('loads the package entry points with SQLite disabled', () => {
  const consumer = fileURLToPath(new URL('./consumer-fixture/consumer.ts', import.meta.url));
  const result = spawnWithStdin(process.execPath, ['--no-experimental-sqlite', consumer], { input: '' });
  const diagnostics = result.kind === 'harness-error' ? result.error.message : result.stdout + result.stderr;
  expect(result.kind, diagnostics).toBe('clean');
});

it('compiles a NodeNext consumer of the archive and contract entry points', () => {
  const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url));
  const config = fileURLToPath(new URL('./consumer-fixture/tsconfig.json', import.meta.url));
  const result = spawnWithStdin(process.execPath, [tsc, '--project', config, '--pretty', 'false'], {
    input: '', killAfterMs: 30_000,
  });
  const diagnostics = result.kind === 'harness-error' ? result.error.message : result.stdout + result.stderr;
  expect(result.kind, diagnostics).toBe('clean');
}, 60_000);
