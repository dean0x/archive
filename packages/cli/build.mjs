import { chmod, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const packageDir = fileURLToPath(new URL('.', import.meta.url));
const dist = new URL('./dist/', import.meta.url);
await rm(dist, { recursive: true, force: true });

// research: esbuild gives Node ESM splitting and named entries with no runtime dependency.
const result = await build({
  absWorkingDir: packageDir,
  entryPoints: {
    bin: 'src/bin.ts',
    'worker-entry': '../archive/src/redact/worker-entry.ts',
    'match-worker': '../archive/src/match-worker.ts',
    'curation-match-worker': '../curation/src/shell/curation-match-worker.ts',
  },
  // Keep all chunks beside the worker entries so the runner and the match run can use an absolute file URL.
  outdir: 'dist',
  chunkNames: '[name]-[hash]',
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  // Resolve workspace source, not the published library bundle.
  conditions: ['@internal/source', 'types'],
});
if (result.warnings.length > 0) process.exitCode = 1;
await chmod(new URL('./bin.js', dist), 0o755);
