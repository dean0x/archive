import { once } from 'node:events';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { ok } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { closeStore, createStore, deadlineIn, withTx } from '../src/shell/db.js';
import type { Store } from '../src/shell/db.js';
import type { ShellResult } from '../src/core/errors.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';

useHomeTrap();

const HOLDER = new URL('./fixtures/reserved-holder.mjs', import.meta.url);
// The deadline is long enough that the planned SQLite sleep steps do not dominate the total.
const DEADLINE_MS = 200;
// The first lock step ends near the end of the deadline: the lock holder lets go at this time.
const RESERVED_MS = 150;
// A write transaction has two lock steps. The total must stay near one deadline, never near two.
const MAX_RATIO = 1.6;

function unwrapStore(result: ShellResult<Store>): Store {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

describe('the busy wait of one write transaction', () => {
  it('ends near its deadline when the first lock step waits and the commit then meets a reader', async () => {
    const project = createTestProject();
    const dbPath = join(project.curationDir, 'curation.db');
    const store = unwrapStore(createStore(project.project, { deadline: { remainingMs: () => 2_000 } }));
    // The reader keeps its SHARED lock to the end, so the commit never gets the EXCLUSIVE lock.
    const reader = new DatabaseSync(dbPath);
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) AS n FROM identity').get();
    const holder = new Worker(HOLDER, { workerData: { path: dbPath, holdMs: RESERVED_MS } });
    try {
      await once(holder, 'message');
      const started = performance.now();
      const result = withTx(store, { mode: 'write', deadline: deadlineIn(DEADLINE_MS) }, tx => {
        tx.run(`INSERT INTO config (key, value) VALUES ('a', '1')`);
        return ok(undefined);
      });
      const elapsed = performance.now() - started;

      expect(result).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
      expect(elapsed).toBeGreaterThanOrEqual(RESERVED_MS);
      expect(elapsed).toBeLessThan(MAX_RATIO * DEADLINE_MS);
    } finally {
      reader.exec('ROLLBACK');
      reader.close();
      await holder.terminate();
      closeStore(store);
    }
  });
});
