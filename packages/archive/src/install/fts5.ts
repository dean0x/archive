import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { isAbsolute } from 'node:path';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';

const PROBE_TIMEOUT_MS = 10_000;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// The probe runs in the node binary that will run the hooks, so it tests that binary and not this process.
const PROBE_SOURCE = [
  "const { DatabaseSync } = require('node:sqlite');",
  "const db = new DatabaseSync(':memory:');",
  "db.exec('CREATE VIRTUAL TABLE probe USING fts5(body)');",
  'db.close();',
].join(' ');

/** Run a tiny FTS5 script in `node` (by argv, no shell, empty env, a time limit). Any failure is `FTS5_MISSING`. */
export function probeFts5(node: string = process.execPath): Result<void> {
  if (typeof node !== 'string' || !isAbsolute(node) || CONTROL.test(node)) return err('FTS5_MISSING');
  const run = spawnSync(node, ['--disable-warning=ExperimentalWarning', '-e', PROBE_SOURCE], {
    shell: false, stdio: 'ignore', timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL', cwd: tmpdir(), env: {},
  });
  return run.error === undefined && run.status === 0 && run.signal === null ? ok(undefined) : err('FTS5_MISSING');
}
