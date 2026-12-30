import { err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import type { ShellResult } from '../core/errors.js';
import { parseCuratorModel } from '../core/model.js';
import type { CuratorModel } from '../core/model.js';
import type { RunnerAgent } from '../core/runner-record.js';
import { withTx } from './db.js';
import type { PurgeEnv } from './purge-tx.js';
import { withStore } from './purge.js';
import { readRunnerState } from './runner-choice.js';
import type { ReadArchive } from './runner-choice.js';
import { guardedWrite, readIdentity } from './store.js';

type Access = Omit<PurgeEnv, 'now'>;

/**
 * A saved model name belongs to one runner. Claude Code keeps the released key, which an older version reads, and
 * each other runner has a key with its name.
 */
const modelKey = (agent: RunnerAgent): string => (agent === 'claude-code' ? 'curator_model' : `curator_model_${agent}`);

export function readCuratorModel(
  p: ProjectRef, access: Access, agent: RunnerAgent = 'claude-code',
): ShellResult<CuratorModel | undefined> {
  const read = withStore(p, access, (store, deadline) => withTx<CuratorModel | undefined>(store, { mode: 'read', deadline }, tx => {
    const row = tx.get('SELECT value FROM config WHERE key = ?', modelKey(agent));
    if (row === undefined) return ok(undefined);
    const parsed = parseCuratorModel(row['value']);
    return parsed.ok ? parsed : err('UNTRUSTED_FILE');
  }), 'read');
  return !read.ok && read.error.code === 'NOT_FOUND' ? ok(undefined) : read;
}

/** Save the name for the fixed runner, or for Claude Code when the project has no fixed runner. */
export function setCuratorModel(
  p: ProjectRef, model: CuratorModel, access: Access & { readonly archive: ReadArchive },
): ShellResult<boolean> {
  const parsed = parseCuratorModel(model);
  if (!parsed.ok) return parsed;
  return withStore(p, access, (store, deadline) => {
    const identity = withTx(store, { mode: 'read', deadline }, tx => readIdentity(tx, store));
    if (!identity.ok) return identity;
    return guardedWrite(store, { deadline, guard: { generation: identity.value.generation, noPendingPurge: true } }, tx => {
      // Read under the writer transaction, in which `init` changes the records.
      const state = readRunnerState(p, access.archive);
      if (!state.ok) return state;
      const agent = state.value.kind === 'fixed' ? state.value.agent : 'claude-code';
      const { changes } = tx.run(`INSERT INTO config (key, value) VALUES (?, ?)
        ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE value <> excluded.value`, modelKey(agent), parsed.value);
      return ok(changes > 0);
    });
  });
}
