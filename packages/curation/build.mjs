import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const packageDir = fileURLToPath(new URL('.', import.meta.url));
await rm(new URL('./dist/', import.meta.url), { recursive: true, force: true });

const result = await build({
  absWorkingDir: packageDir,
  entryPoints: {
    index: 'src/index.ts',
    'curation-match-worker': 'src/shell/curation-match-worker.ts',
    'match-worker': '../archive/src/match-worker.ts',
    'worker-entry': '../archive/src/redact/worker-entry.ts',
  },
  // The match and redaction runners resolve their worker entries beside the chunks.
  outdir: 'dist',
  chunkNames: '[name]-[hash]',
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  conditions: ['@internal/source', 'types'],
  banner: { js: '/*! curation-library-bundle */' },
});
if (result.warnings.length > 0) process.exitCode = 1;
