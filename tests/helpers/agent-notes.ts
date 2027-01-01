// The notes of a project that another agent can get, and a start of a worker that is only recorded.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import type { SpawnFunction } from '../../packages/archive/src/capture/spawn.js';
import type { McpContext } from '../../packages/cli/src/commands/mcp.js';
import { encodeIndexFile } from '../../packages/curation/src/core/hook-files.js';
import { INSTALL_RECORD_NAME, encodeInstallRecord } from '../../packages/curation/src/core/install.js';
import { CONTEXT_FRAME } from '../../packages/curation/src/core/render.js';
import { RUNNER_RECORD_NAME, encodeRunnerRecord } from '../../packages/curation/src/core/runner-record.js';
import { writeGuarded } from '../../packages/curation/src/shell/guarded-file.js';
import { archive } from '../../packages/curation/src/shell/ports.js';
import { startServedNoteJob } from '../../packages/curation/src/shell/served-note-job.js';
import { itemId } from '../../packages/curation/test/fixtures/curation-store.js';
import { unwrap } from './archive-project.js';

const NOTE_LINE = 'Run the whole check before a commit.';
export const NOTE = `Way to work: ${NOTE_LINE}`;

/**
 * Give the project the record of its runner and the index file that curation writes. With `codex`, the only record is
 * the second one.
 */
export function withNotes({ root }: { readonly root: string }, runner: 'claude-code' | 'codex' = 'claude-code'): void {
  // Curation uses the built archive, so the reference comes from that module.
  const p = unwrap(archive.checkActiveProject(root));
  const file = { path: '/a/b', dev: '1', ino: '2' };
  unwrap(runner === 'codex'
    ? archive.writeAnchorSibling(p, RUNNER_RECORD_NAME, encodeRunnerRecord({ kind: 'fixed', agent: 'codex', ...file }))
    : archive.writeAnchorSibling(p, INSTALL_RECORD_NAME, encodeInstallRecord(file)));
  mkdirSync(join(root, NAMES.dataDir, NAMES.curationDir), { recursive: true, mode: 0o700 });
  const items = [{ id: itemId('note'), title: 'Title', body: 'Body', why: 'Reason' }];
  const bytes = encodeIndexFile({ project: p.projectId, generation: 1, revision: 1, text: `${CONTEXT_FRAME}lesson: ${NOTE_LINE}`, items });
  if (!bytes.ok) throw new Error(bytes.error.code);
  const written = writeGuarded(p, 'index.json', bytes.value, { archive });
  if (!written.ok) throw new Error(written.error.code);
}

/** A process that records each worker start instead of one. A start of the capture worker names its reason. */
export function workers() {
  const started: string[] = [];
  const environments: NodeJS.ProcessEnv[] = [];
  const spawn: SpawnFunction = (_command, args, options) => {
    started.push(args.includes(NAMES.captureWorkerCommand) ? `capture ${options.env?.[NAMES.startReasonEnv]}` : 'curation');
    environments.push({ ...options.env });
    return { on: () => undefined, unref: () => undefined } as unknown as ReturnType<SpawnFunction>;
  };
  // The note job of the server, with the same start of a process as the capture worker.
  const noteJob: NonNullable<McpContext['noteJob']> = (p, event, options) => startServedNoteJob(p, event, { ...options, spawn });
  return { started, environments, context: { spawn, entry: '/opt/archive/bin.js', noteJob } };
}
