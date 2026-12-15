import { once } from 'node:events';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { ok } from '@internal/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeStore, createStore, deadlineIn, withTx } from '../src/shell/db.js';
import type { Store } from '../src/shell/db.js';
import type { ShellResult } from '../src/core/errors.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import { recordBusyTimeouts } from './fixtures/busy.js';

useHomeTrap();

afterEach(() => {
  vi.restoreAllMocks();
});

const HOLDER = new URL('./fixtures/reserved-holder.mjs', import.meta.url);
// The deadline is far longer than the hold, so a late timer of the holder still lets the first lock step succeed.
const DEADLINE_MS = 1_000;
// The first lock step waits for the lock holder, which lets go at this time.
const RESERVED_MS = 150;
// Only a hang limit. SQLite sums its planned sleeps and reads no clock, so a loaded runner waits longer.
const HANG_MS = 10_000;

function unwrapStore(result: ShellResult<Store>): Store {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

describe('the busy wait of one write transaction', () => {
  it('gives the commit only the time that the first lock step left', async () => {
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
      const calls = recordBusyTimeouts();
      const deadline = deadlineIn(DEADLINE_MS);
      // The deadline ends at or before this start time plus DEADLINE_MS.
      const started = performance.now();
      let locked = Number.NaN;
      const result = withTx(store, { mode: 'write', deadline }, tx => {
        locked = performance.now();
        tx.run(`INSERT INTO config (key, value) VALUES ('a', '1')`);
        return ok(undefined);
      });
      const elapsed = performance.now() - started;

      expect(result).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
      const steps = calls.filter(([sql]) => sql === 'BEGIN IMMEDIATE' || sql === 'COMMIT');
      expect(steps.map(([sql]) => sql)).toEqual(['BEGIN IMMEDIATE', 'COMMIT']);
      const [beginMs, commitMs] = steps.map(([, timeout]) => timeout);
      expect(beginMs).toBeGreaterThan(0);
      expect(beginMs).toBeLessThanOrEqual(DEADLINE_MS);
      // The commit sets its timeout after the first lock step ends, so only the time that is left counts.
      // The first step can end after the deadline: then no time is left, and the timeout is zero.
      expect(commitMs).toBeLessThanOrEqual(Math.max(0, DEADLINE_MS - (locked - started)));
      expect(elapsed).toBeLessThan(HANG_MS);
    } finally {
      reader.exec('ROLLBACK');
      reader.close();
      await holder.terminate();
      closeStore(store);
    }
  });
});
