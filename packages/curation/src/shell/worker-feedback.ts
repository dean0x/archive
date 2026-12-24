import { err } from '@internal/contract';
import type { FeedbackInput, ProjectRef, Result } from '@internal/contract';
import type { ShellResult } from '../core/errors.js';
import type { Store, StoreDeadline } from './db.js';
import type { ArchivePort } from './ports.js';
import { commitPlan, readOutbox } from './store.js';
import type { OutboxRow, WriteGuard } from './store.js';

// The feedback of a worker run (AC-9): at most 20 outbox rows, each one awaited. A row leaves the outbox only after
// the archive acknowledged it, and a crash between the two repeats one row at most (the archive has no idempotency key).

export type FeedbackArchive = Pick<ArchivePort, 'appendFeedback'>;

/**
 * - `done`: every queued row was sent, or no row was queued.
 * - `kept`: the archive was busy or its file was untrusted. The row stays, with no failure and no attempt counted.
 * - `inactive`: the archive project changed or was purged. The row stays and the run ends.
 * - `refused`: another code. The row stays with one more attempt. `code` names it.
 * - `stale`: the claim was lost or the store changed identity. Nothing more is sent.
 * - `aborted`: the watchdog or a stop request ended the wait.
 */
export type FeedbackStop = 'done' | 'kept' | 'inactive' | 'refused' | 'stale' | 'aborted';

export interface FeedbackReport {
  readonly stop: FeedbackStop;
  readonly sent: number;
  readonly code?: string;
}

export interface FeedbackRun {
  readonly store: Store;
  readonly p: ProjectRef;
  readonly archive: FeedbackArchive;
  readonly guard: WriteGuard;
  readonly nowMs: number;
  readonly deadline: () => StoreDeadline;
  /** Waits for a promise unless the run is ended. It gives `undefined` when the run ended first. */
  readonly until: <T>(work: Promise<T>) => Promise<T | undefined>;
}

const KEPT_CODES: ReadonlySet<string> = new Set(['LOCK_BUSY', 'UNTRUSTED_FILE']);

function inputOf(row: OutboxRow): FeedbackInput {
  return { kind: row.kind, item_id: row.itemId, session_id: row.sessionId, citation: row.citation, note: row.note };
}

async function append(archive: FeedbackArchive, p: ProjectRef, row: OutboxRow, consent?: () => boolean): Promise<Result<{ readonly id: string }>> {
  try {
    return await archive.appendFeedback(p, inputOf(row), consent);
  } catch {
    return err('INTERNAL');
  }
}

function stopOn(code: string): FeedbackStop {
  if (KEPT_CODES.has(code)) return 'kept';
  return code === 'NOT_ACTIVE' ? 'inactive' : 'refused';
}

/** Send the oldest queued rows one by one and remove each row after its success. */
export async function deliverFeedback(run: FeedbackRun): Promise<ShellResult<FeedbackReport>> {
  const rows = readOutbox(run.store, run.deadline());
  if (!rows.ok) return rows;
  const { guard } = run;
  const consent = guard.consentId === undefined ? undefined : guard.isCurrent;
  let sent = 0;
  for (const row of rows.value) {
    if (consent?.() === false) return { ok: true, value: { stop: 'stale', sent } };
    const result = await run.until(append(run.archive, run.p, row, consent));
    if (result === undefined) return { ok: true, value: { stop: 'aborted', sent } };
    if (!result.ok) {
      const { code } = result.error;
      const stop = stopOn(code);
      if (stop === 'refused') commitPlan(run.store, { nowMs: run.nowMs, guard, outbox: { attempted: [row.id] } }, run.deadline());
      return { ok: true, value: { stop, sent, code } };
    }
    const removed = commitPlan(run.store, { nowMs: run.nowMs, guard, outbox: { acknowledge: [row.id] } }, run.deadline());
    if (!removed.ok) return { ok: true, value: { stop: 'stale', sent, code: removed.error.code } };
    sent += 1;
  }
  return { ok: true, value: { stop: 'done', sent } };
}
