import { err, ok } from '@internal/contract';
import type { ProjectRef, Result, SessionHeader, SessionId } from '@internal/contract';
import { MAINTENANCE_HOLD_MS } from './deadline.js';
import type { Deadline } from './deadline.js';
import { rebuildIndex, runMaintenance } from './index/generation.js';
import type { MaintenanceHold } from './index/rebuild.js';
import { createIndexer } from './index/writer.js';
import { withLock } from './lock.js';
import { readConfig } from './store/config.js';
import { scanAllHeaders } from './store/headers.js';
import { removeSessionFiles } from './store/repair.js';
import { raiseRecordGeneration, readState, writeState } from './store/state.js';
import { appendTombstone } from './store/tombstones.js';
import { LOCK_WAIT_MS, timeLeft } from './store/writer.js';
import type { Indexer } from './store/writer.js';

const DAY_MS = 24 * 60 * 60 * 1_000;

/** One pass removes at most this many sessions. A larger backlog goes on in the next pass. */
export const MAX_EXPIRED_PER_PASS = 1_000;

export interface RetentionOptions {
  /** The wall clock, in milliseconds since the epoch. */
  readonly now?: () => number;
  /** The clock of the hold deadline. */
  readonly clock?: () => number;
  readonly indexer?: Indexer;
  readonly isCurrent?: () => boolean;
  /** Called before each step. A test changes the record at `selected`, outside the main lock. */
  readonly onStep?: (step: 'selected') => void;
}

/**
 * `disabled`: no limit is set. `skipped`: a pass ran in the last 24 hours. `done`: every expired session is gone.
 * `partial`: the hold deadline or the per-pass bound stopped the pass; the next pass goes on.
 */
export type ExpiryReport = {
  readonly outcome: 'disabled' | 'skipped' | 'done' | 'partial';
  readonly expired: number;
};

const NONE = (outcome: 'disabled' | 'skipped'): ExpiryReport => ({ outcome, expired: 0 });

function timeOf(text: string): number {
  return Date.parse(text);
}

/** The oldest first, so a bounded pass makes the same progress that a longer one would. */
function expiredBefore(headers: readonly SessionHeader[], cutoff: number): readonly SessionId[] {
  return headers
    .filter(header => timeOf(header.last_event_at) < cutoff)
    .toSorted((a, b) => timeOf(a.last_event_at) - timeOf(b.last_event_at))
    .map(header => header.session_id);
}

interface Pass {
  readonly p: ProjectRef;
  readonly cutoff: number;
  readonly stamp: string;
  readonly indexer: Indexer;
}

/**
 * A capture may have added events since the selection, so the headers are read again under the lock. A session that
 * is current now stays, and so does a session that is gone.
 */
function tombstoneExpired(pass: Pass, candidates: readonly SessionId[], deadline: Deadline): Result<{ readonly ids: SessionId[]; readonly stopped: boolean }> {
  const fresh = scanAllHeaders(pass.p);
  if (!fresh.ok) return fresh;
  const lastEvent = new Map<string, number>(fresh.value.map(header => [header.session_id, timeOf(header.last_event_at)]));
  const ids: SessionId[] = [];
  for (const id of candidates) {
    const last = lastEvent.get(id);
    if (last === undefined || last >= pass.cutoff) continue;
    const time = timeLeft(deadline);
    if (!time.ok) return time.error.code === 'LOCK_BUSY' ? ok({ ids, stopped: true }) : time;
    const added = appendTombstone(pass.p, { sessionId: id, reason: 'retention', deletedAt: pass.stamp });
    if (!added.ok) return added;
    ids.push(id);
  }
  return ok({ ids, stopped: false });
}

type Locked = { readonly expired: number; readonly complete: boolean; readonly rebuild: boolean };

/**
 * Contract 7.5 for a retention expiry, in one hold of the main lock: the tombstones and a flush, the session files,
 * then the index check: a session with rows in the current generation asks for a new generation, built after the hold.
 * The record generation goes up first.
 */
function expireLocked(pass: Pass, candidates: readonly SessionId[], deadline: Deadline): Result<Locked> {
  if (candidates.length === 0) return ok({ expired: 0, complete: true, rebuild: false });
  const raised = raiseRecordGeneration(pass.p);
  if (!raised.ok) return raised;
  const tombstoned = tombstoneExpired(pass, candidates, deadline);
  if (!tombstoned.ok) return tombstoned;
  const { ids, stopped } = tombstoned.value;
  const removed = removeSessionFiles(pass.p, new Set<string>(ids));
  if (!removed.ok) return removed;
  if (removed.value.untrusted > 0) return err('UNTRUSTED_FILE');
  const rows = pass.indexer.removeSessions(pass.p, ids, deadline);
  if (!rows.ok) return rows;
  return ok({ expired: ids.length, complete: !stopped && rows.value.complete, rebuild: rows.value.rebuild === true });
}

function markPass(p: ProjectRef, stamp: string): Result<void> {
  const state = readState(p);
  return state.ok ? writeState(p, { ...state.value, last_expiry_at: stamp }) : state;
}

function runPass(p: ProjectRef, hold: MaintenanceHold, days: number, options: RetentionOptions): Result<ExpiryReport> {
  const now = (options.now ?? Date.now)();
  if (!Number.isFinite(now)) return err('BAD_INPUT');
  const state = readState(p);
  if (!state.ok) return state;
  const last = state.value.last_expiry_at;
  if (last !== null && now - timeOf(last) < DAY_MS) return ok(NONE('skipped'));

  const headers = scanAllHeaders(p);
  if (!headers.ok) return headers;
  const pass: Pass = { p, cutoff: now - days * DAY_MS, stamp: new Date(now).toISOString(), indexer: options.indexer ?? createIndexer() };
  const all = expiredBefore(headers.value, pass.cutoff);
  const candidates = all.slice(0, MAX_EXPIRED_PER_PASS);
  options.onStep?.('selected');

  const lockOptions = options.clock === undefined ? undefined : { clock: options.clock };
  const locked = withLock(p, LOCK_WAIT_MS, MAINTENANCE_HOLD_MS, deadline => {
    if (options.isCurrent?.() === false) return err('NOT_ACTIVE');
    const done = expireLocked(pass, candidates, deadline);
    if (!done.ok) return done;
    // A pass that did not reach every expired session leaves the day mark, so the next capture goes on.
    const finished = done.value.complete && all.length === candidates.length;
    if (!finished) return done;
    const marked = markPass(p, pass.stamp);
    return marked.ok ? done : marked;
  }, lockOptions);
  if (!locked.ok) return locked;
  // The main lock is free here: a new index generation is built outside it.
  if (locked.value.rebuild) {
    if (options.isCurrent?.() === false) return err('NOT_ACTIVE');
    const rebuilt = rebuildIndex(p, hold);
    if (!rebuilt.ok) return rebuilt;
  }
  const { expired, complete } = locked.value;
  return ok({ outcome: complete && all.length === candidates.length ? 'done' : 'partial', expired });
}

/**
 * The expiry pass of contract 10. With `retention_days` set to a number above 0 in `config.json`, it removes every
 * session whose `last_event_at` is older than that many days, the way `forget` does it (contract 7.5) with the reason
 * `retention`: a new index generation without its rows replaces the current one. It runs as a maintenance run, at most once a
 * day. A busy `maint.db` gives `LOCK_BUSY`, and the caller tries again after its next capture. If the new generation
 * fails after the hold, the day mark is set and the rows stay in the current generation: recall hides them, and the
 * next worker start builds the generation (contract 5.4).
 */
export function expireSessions(p: ProjectRef, options: RetentionOptions = {}): Result<ExpiryReport> {
  const config = readConfig(p);
  if (!config.ok) return config;
  const days = config.value.retention_days ?? 0;
  if (days === 0) return ok(NONE('disabled'));
  return runMaintenance(p, hold => runPass(p, hold, days, options), options.isCurrent);
}
