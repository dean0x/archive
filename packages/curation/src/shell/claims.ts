import { randomBytes } from 'node:crypto';
import { err, ok } from '@internal/contract';
import type { SessionRange } from '../core/curator-io.js';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { MAX_SLOTS_PER_WINDOW, PARK_AFTER_FAILURES, SLOT_DAY_MS, SPAWN_WINDOW_MS, within } from '../core/schedule.js';
import { withTx } from './db.js';
import type { ReadTx, Row, Store, StoreDeadline, WriteTx } from './db.js';
import { damaged, int } from './rows.js';
import { addAttempt, guardedWrite, hasPendingPurge, readAttempt, readBudgets, readIdentity, takeBackAttempt } from './store.js';
import type { AttemptMode, WriteGuard } from './store.js';
import { claimIsLive } from '../core/claim-lease.js';
export { CLAIM_STALE_MS, claimIsLive } from '../core/claim-lease.js';

/** The worker calls `heartbeatClaim` at this interval. */
export const HEARTBEAT_INTERVAL_MS = 30_000;

const TOKEN = /^[A-Za-z0-9_-]{16,64}$/;

type WorkerGuard = Pick<WriteGuard, 'generation' | 'isCurrent'>;

function workerGuard({ generation, isCurrent }: WorkerGuard): WorkerGuard {
  return isCurrent === undefined ? { generation } : { generation, isCurrent };
}

export interface ClaimRequest extends WorkerGuard {
  readonly nowMs: number;
  readonly pid: number;
  /** Reserve one model-run slot in the same transaction. A drain-only worker passes false. */
  readonly reserveSlot: boolean;
  /** The injected random source. It returns a token of 16 to 64 characters from `A-Za-z0-9_-`. */
  readonly newToken: () => string;
}

export interface ClaimGrant {
  readonly token: string;
  readonly generation: number;
  /** The store revision at the claim. Claim bookkeeping never raises it. */
  readonly revision: number;
  readonly takenOver: boolean;
  readonly slotId: number | null;
}

/** What the owner of a claim presents to prove that it still holds the claim. */
export interface ClaimHandle extends WorkerGuard {
  readonly token: string;
}

export interface SpawnGate {
  readonly enabled: boolean;
  readonly generation: number;
  readonly revision: number;
  readonly pendingPurge: boolean;
  readonly stampMs: number;
}

export interface SpawnStampRequest extends WorkerGuard {
  readonly nowMs: number;
  /** The stamp that the hook read from the gate. */
  readonly expectedStampMs: number;
  /** A pending purge starts work outside the spawn window. */
  readonly bypassWindow: boolean;
}

export interface SpawnStampResult {
  readonly advanced: boolean;
  readonly stampMs: number;
}

/** The production random source: 24 random bytes as 32 URL-safe characters. */
export function randomToken(): string {
  return randomBytes(24).toString('base64url');
}

export function isToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN.test(value);
}

/** Call the injected random source and check the token that it returns. */
export function mintToken(newToken: () => string): ShellResult<string> {
  let token: unknown;
  try {
    token = newToken();
  } catch {
    return err('INTERNAL');
  }
  return isToken(token) ? ok(token) : err('BAD_INPUT');
}

function isLive(claim: Row, generation: number, nowMs: number): boolean | undefined {
  const claimGeneration = int(claim, 'generation');
  const heartbeatMs = int(claim, 'heartbeat_ms');
  if (claimGeneration === undefined || heartbeatMs === undefined) return undefined;
  return claimIsLive({ generation: claimGeneration, heartbeatMs }, generation, nowMs);
}

/** The slots that are not freed and are less than one window from now, without the named reservation. */
function countSlots(tx: ReadTx, nowMs: number, windowMs: number, ownReservation: number | null): number | undefined {
  return int(tx.get(`SELECT count(*) AS n FROM slots
    WHERE state != 'freed' AND id IS NOT ? AND abs(? - reserved_ms) < ?`, ownReservation, nowMs, windowMs) ?? {}, 'n');
}

/** The id of the slot that the claim of this token holds and no dispatch used. `null`: it holds none. */
function reservationOf(tx: ReadTx, token: string): ShellResult<number | null> {
  const reservation = tx.get(`SELECT id FROM slots WHERE token = ? AND state = 'reserved'`, token);
  if (reservation === undefined) return ok(null);
  const id = int(reservation, 'id');
  return id === undefined ? damaged() : ok(id);
}

function checkSlotWindows(tx: WriteTx, nowMs: number, ownReservation: number | null): ShellResult<void> {
  const recent = countSlots(tx, nowMs, SPAWN_WINDOW_MS, ownReservation);
  if (recent === undefined) return damaged();
  return recent >= MAX_SLOTS_PER_WINDOW ? curationErr('CURATION_SLOT_LIMIT') : ok(undefined);
}

// Keep recent dispatches even if the clock jumps ahead. A used slot can be the only record of a call.
const RETAIN_USED_SLOTS = 100;

/** Recheck the pace against the rows that this transaction holds, then reserve. */
function reserveModelSlot(tx: WriteTx, token: string, nowMs: number): ShellResult<number> {
  tx.run(`DELETE FROM slots WHERE ? - reserved_ms >= ? AND (state != 'used' OR id < (
    SELECT id FROM slots WHERE state = 'used' ORDER BY id DESC LIMIT 1 OFFSET ?
  ))`, nowMs, SLOT_DAY_MS, RETAIN_USED_SLOTS - 1);
  const windows = checkSlotWindows(tx, nowMs, null);
  if (!windows.ok) return windows;
  const row = tx.get(`INSERT INTO slots (reserved_ms, token, state) VALUES (?, ?, 'reserved') RETURNING id`, nowMs, token);
  const id = row === undefined ? undefined : int(row, 'id');
  return id === undefined ? damaged() : ok(id);
}

/**
 * Claim the store for one worker. In one writer transaction it checks the project, the enabled state and
 * the generation, refuses a live claim of another owner, takes over a claim whose heartbeat is 900 seconds
 * old, and reserves a model slot after it rechecks the pace of one run per 30 minutes.
 * A claim never raises the store revision. A slot reservation needs no pending purge.
 */
export function claimStore(store: Store, request: ClaimRequest, deadline: StoreDeadline): ShellResult<ClaimGrant> {
  const { nowMs, pid, reserveSlot } = request;
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isSafeInteger(pid) || pid < 1) return err('BAD_INPUT');
  const minted = mintToken(request.newToken);
  if (!minted.ok) return minted;
  const token = minted.value;
  const guard: WriteGuard = { ...workerGuard(request), noPendingPurge: reserveSlot };
  return guardedWrite<ClaimGrant>(store, { deadline, guard, revision: 'keep' }, (tx, identity) => {
    const held = tx.get('SELECT generation, heartbeat_ms FROM claims WHERE id = 1');
    if (held !== undefined) {
      const live = isLive(held, identity.generation, nowMs);
      if (live === undefined) return damaged();
      if (live) return curationErr('CURATION_CLAIM_HELD');
    }
    let slotId: number | null = null;
    if (reserveSlot) {
      const slot = reserveModelSlot(tx, token, nowMs);
      if (!slot.ok) return slot;
      slotId = slot.value;
    }
    tx.run(`INSERT OR REPLACE INTO claims (id, token, generation, pid, claimed_ms, heartbeat_ms, revision)
      VALUES (1, ?, ?, ?, ?, ?, ?)`, token, identity.generation, pid, nowMs, nowMs, identity.revision);
    return ok({ token, generation: identity.generation, revision: identity.revision, takenOver: held !== undefined, slotId });
  });
}

/** Run a claim step for the live owner. The guard checks the token in the same transaction. */
function asOwner<T>(
  store: Store, handle: ClaimHandle, deadline: StoreDeadline, run: (tx: WriteTx) => ShellResult<T>,
): ShellResult<T> {
  const guard: WriteGuard = { ...workerGuard(handle), claimToken: handle.token };
  return guardedWrite(store, { deadline, guard, revision: 'keep' }, tx => run(tx));
}

/** Refresh the heartbeat. The worker calls it every 30 seconds. A stale owner gets `CURATION_STALE`. */
export function heartbeatClaim(
  store: Store, handle: ClaimHandle & { readonly nowMs: number }, deadline: StoreDeadline,
): ShellResult<void> {
  return asOwner(store, handle, deadline, tx => {
    tx.run('UPDATE claims SET heartbeat_ms = ? WHERE id = 1', handle.nowMs);
    return ok(undefined);
  });
}

export function releaseClaim(store: Store, handle: ClaimHandle, deadline: StoreDeadline): ShellResult<void> {
  return asOwner(store, handle, deadline, tx => {
    tx.run('DELETE FROM claims WHERE id = 1');
    return ok(undefined);
  });
}

/**
 * Free the slot of this claim in the state `from`. The default frees a reserved slot that no model run used, so a slot
 * that is marked as used stays counted. `used` frees the slot of a model run that cost nothing.
 */
export function freeSlot(
  store: Store, handle: ClaimHandle, deadline: StoreDeadline, from: 'reserved' | 'used' = 'reserved',
): ShellResult<{ readonly freed: boolean }> {
  return asOwner(store, handle, deadline, tx => ok({
    freed: tx.run(`UPDATE slots SET state = 'freed' WHERE token = ? AND state = ?`, handle.token, from).changes > 0,
  }));
}

const MAX_WORK_KEYS = 40;

export interface AttemptWork {
  readonly mode: AttemptMode;
  readonly keys: readonly string[];
  readonly ranges?: readonly SessionRange[];
}

type AttemptCount = { readonly count: number; readonly ranges?: readonly SessionRange[] };

export interface TryCharge {
  readonly count: number;
  readonly previousSideRuns: number;
  readonly previousRanges?: readonly SessionRange[];
}

function countAttempts(tx: ReadTx, { mode, keys }: AttemptWork): ShellResult<AttemptCount> {
  if (keys.length < 1 || keys.length > MAX_WORK_KEYS || new Set(keys).size !== keys.length ||
      (mode === 'extract' && keys.length !== 1)) return err('BAD_INPUT');
  let max: AttemptCount = { count: 0 };
  for (const key of keys) {
    const found = readAttempt(tx, mode, key);
    if (!found.ok) return found;
    if (found.value !== null && found.value.count > max.count) max = found.value;
  }
  return ok(max);
}

export function triesSpent(store: Store, deadline: StoreDeadline, work: AttemptWork): ShellResult<AttemptCount | null> {
  return withTx(store, { mode: 'read', deadline }, tx => {
    const attempt = countAttempts(tx, work);
    return attempt.ok ? ok(attempt.value.count >= PARK_AFTER_FAILURES ? attempt.value : null) : attempt;
  });
}

/** Return a charge once. A used slot may still count in the daily report. */
export function refundTry(
  store: Store, handle: ClaimHandle, deadline: StoreDeadline,
  work: AttemptWork, nowMs: number, charge: TryCharge, free: boolean,
): ShellResult<void> {
  return asOwner(store, handle, deadline, tx => {
    const count = countAttempts(tx, work);
    if (!count.ok) return count;
    for (const key of work.keys) {
      const taken = takeBackAttempt(tx, work.mode, key, nowMs, charge.previousRanges);
      if (!taken.ok) return taken;
    }
    tx.run('UPDATE budgets SET side_runs = ? WHERE id = 1', charge.previousSideRuns);
    if (free) tx.run("UPDATE slots SET state = 'freed' WHERE token = ? AND state = 'used'", handle.token);
    return ok(undefined);
  });
}

export interface DispatchBudget {
  readonly nowMs: number;
  readonly storeRevision?: number;
  readonly consentId?: string;
}

/** Count a try and charge the slot in one writer transaction. */
export function markSlotUsed(
  store: Store, handle: ClaimHandle, deadline: StoreDeadline, { nowMs, storeRevision, consentId }: DispatchBudget,
  work: AttemptWork,
): ShellResult<{ readonly used: false } | ({ readonly used: true } & TryCharge)> {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return err('BAD_INPUT');
  const guard: WriteGuard = {
    ...workerGuard(handle), claimToken: handle.token, noPendingPurge: true,
    ...(storeRevision === undefined ? {} : { storeRevision }),
    ...(consentId === undefined ? {} : { consentId }),
  };
  return guardedWrite<{ readonly used: false } | ({ readonly used: true } & TryCharge)>(store, { deadline, guard, revision: 'keep' }, tx => {
    const id = reservationOf(tx, handle.token);
    if (!id.ok) return id;
    if (id.value === null) return ok({ used: false });
    const windows = checkSlotWindows(tx, nowMs, id.value);
    if (!windows.ok) return windows;
    const count = countAttempts(tx, work);
    if (!count.ok) return count;
    if (count.value.count >= PARK_AFTER_FAILURES) return curationErr('CURATION_TRIES_SPENT');
    const budgets = readBudgets(tx);
    if (!budgets.ok) return budgets;
    const used = tx.run(`UPDATE slots SET state = 'used', reserved_ms = ? WHERE token = ? AND state = 'reserved'`,
      nowMs, handle.token).changes === 1;
    if (!used) return ok({ used: false });
    for (const key of work.keys) {
      const added = addAttempt(tx, work.mode, key, nowMs, work.ranges);
      if (!added.ok) return added;
    }
    const previousSideRuns = budgets.value.sideRuns;
    tx.run('UPDATE budgets SET side_runs = ? WHERE id = 1', work.mode === 'extract' ? 0 : Math.min(previousSideRuns + 1, 2));
    const { ranges: previousRanges } = count.value;
    return ok({ used: true, count: count.value.count + 1, previousSideRuns,
      ...(previousRanges === undefined ? {} : { previousRanges }) });
  });
}

/** The narrow read of a hook that decides whether to spawn. It loads no item. */
export function readSpawnGate(store: Store, deadline: StoreDeadline): ShellResult<SpawnGate> {
  return withTx(store, { mode: 'read', deadline }, tx => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    const budgets = readBudgets(tx);
    if (!budgets.ok) return budgets;
    const { enabled, generation, revision } = identity.value;
    return ok(Object.freeze({
      enabled, generation, revision, pendingPurge: hasPendingPurge(tx), stampMs: budgets.value.spawnStampMs,
    }));
  });
}

/**
 * The transactional compare-and-set of the spawn stamp. Of several hooks that read the same stamp, one
 * advances it and starts the worker. The 30-minute window applies unless a pending purge bypasses it.
 * A stamp of zero means that no worker ever started. The stamp never raises the store revision.
 */
export function advanceSpawnStamp(
  store: Store, request: SpawnStampRequest, deadline: StoreDeadline,
): ShellResult<SpawnStampResult> {
  const guard = workerGuard(request);
  return guardedWrite<SpawnStampResult>(store, { deadline, guard, revision: 'keep' }, tx => {
    const budgets = readBudgets(tx);
    if (!budgets.ok) return budgets;
    const stamp = budgets.value.spawnStampMs;
    const closed = !request.bypassWindow && stamp !== 0 && within(request.nowMs, stamp, SPAWN_WINDOW_MS);
    if (stamp !== request.expectedStampMs || closed) return ok({ advanced: false, stampMs: stamp });
    const changed = tx.run('UPDATE budgets SET spawn_stamp_ms = ? WHERE id = 1 AND spawn_stamp_ms = ?',
      request.nowMs, request.expectedStampMs).changes;
    return ok({ advanced: changed === 1, stampMs: changed === 1 ? request.nowMs : stamp });
  });
}
