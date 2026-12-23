import { err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import type { ShellResult } from '../core/errors.js';
import { parseCuratorModel } from '../core/model.js';
import type { CuratorModel } from '../core/model.js';
import { withTx } from './db.js';
import type { PurgeEnv } from './purge-tx.js';
import { withStore } from './purge.js';
import { guardedWrite, readIdentity } from './store.js';

const MODEL_CONFIG_NAME = 'curator_model';

type Access = Omit<PurgeEnv, 'now'>;

export function readCuratorModel(p: ProjectRef, access: Access): ShellResult<CuratorModel | undefined> {
  const read = withStore(p, access, (store, deadline) => withTx<CuratorModel | undefined>(store, { mode: 'read', deadline }, tx => {
    const row = tx.get('SELECT value FROM config WHERE key = ?', MODEL_CONFIG_NAME);
    if (row === undefined) return ok(undefined);
    const parsed = parseCuratorModel(row['value']);
    return parsed.ok ? parsed : err('UNTRUSTED_FILE');
  }), 'read');
  return !read.ok && read.error.code === 'NOT_FOUND' ? ok(undefined) : read;
}

export function setCuratorModel(p: ProjectRef, model: CuratorModel, access: Access): ShellResult<boolean> {
  const parsed = parseCuratorModel(model);
  if (!parsed.ok) return parsed;
  return withStore(p, access, (store, deadline) => {
    const identity = withTx(store, { mode: 'read', deadline }, tx => readIdentity(tx, store));
    if (!identity.ok) return identity;
    return guardedWrite(store, { deadline, guard: { generation: identity.value.generation, noPendingPurge: true } }, tx => {
      const { changes } = tx.run(`INSERT INTO config (key, value) VALUES (?, ?)
        ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE value <> excluded.value`, MODEL_CONFIG_NAME, parsed.value);
      return ok(changes > 0);
    });
  });
}
