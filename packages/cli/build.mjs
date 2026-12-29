import { chmod, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const packageDir = fileURLToPath(new URL('.', import.meta.url));
const { name, version } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
if (typeof version !== 'string' || version.length === 0) throw new Error('package.json has no version');
if (typeof name !== 'string' || name.length === 0) throw new Error('package.json has no name');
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
  // `archive --version` prints the version of this package.
  define: {
    __CLI_VERSION__: JSON.stringify(version),
    __CURATION_READER__: JSON.stringify(`Curation in ${name} ${version}`),
    __CURATION_PACKAGE__: JSON.stringify(name),
  },
});
if (result.warnings.length > 0) process.exitCode = 1;
await chmod(new URL('./bin.js', dist), 0o755);
