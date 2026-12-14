import { randomBytes } from 'node:crypto';
import { err, ok } from '@internal/contract';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { withTx } from './db.js';
import type { Row, Store, StoreDeadline, WriteTx } from './db.js';
import { damaged, int } from './rows.js';
import { guardedWrite, hasPendingPurge, readBudgets, readIdentity } from './store.js';
import type { ClaimInfo, WriteGuard } from './store.js';

/** The worker calls `heartbeatClaim` at this interval. */
export const HEARTBEAT_INTERVAL_MS = 30_000;
/** A claim whose last heartbeat is this old, or older, belongs to a dead owner. */
export const CLAIM_STALE_MS = 900_000;
/** The spawn window, and the interval between two model runs. */
export const SPAWN_WINDOW_MS = 1_800_000;
export const SLOT_DAY_MS = 86_400_000;
export const MAX_SLOTS_PER_DAY = 10;

const TOKEN = /^[A-Za-z0-9_-]{16,64}$/;

export interface ClaimRequest {
  readonly nowMs: number;
  readonly pid: number;
  /** The install generation that the caller read. */
  readonly generation: number;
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
export interface ClaimHandle {
  readonly token: string;
  readonly generation: number;
}

export interface SpawnGate {
  readonly enabled: boolean;
  readonly generation: number;
  readonly revision: number;
  readonly pendingPurge: boolean;
  readonly stampMs: number;
}

export interface SpawnStampRequest {
  readonly nowMs: number;
  readonly generation: number;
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

/**
 * Two times are close when they are less than a window apart in either direction. A time far in the
 * future shows a clock that moved back, so it never holds a limit shut for longer than one window.
 */
function within(nowMs: number, thenMs: number, windowMs: number): boolean {
  return Math.abs(nowMs - thenMs) < windowMs;
}

/** A claim of an older install generation was revoked, whatever its heartbeat says. */
export function claimIsLive(claim: Pick<ClaimInfo, 'generation' | 'heartbeatMs'>, generation: number, nowMs: number): boolean {
  return claim.generation === generation && within(nowMs, claim.heartbeatMs, CLAIM_STALE_MS);
}

function isLive(claim: Row, generation: number, nowMs: number): boolean | undefined {
  const claimGeneration = int(claim, 'generation');
  const heartbeatMs = int(claim, 'heartbeat_ms');
  if (claimGeneration === undefined || heartbeatMs === undefined) return undefined;
  return claimIsLive({ generation: claimGeneration, heartbeatMs }, generation, nowMs);
}

function countSlots(tx: WriteTx, nowMs: number, windowMs: number): number | undefined {
  const row = tx.get(`SELECT count(*) AS n FROM slots WHERE state != 'freed' AND abs(? - reserved_ms) < ?`, nowMs, windowMs);
  return row === undefined ? undefined : int(row, 'n');
}

/** Recheck both limits against the rows that this transaction holds, then reserve. */
function reserveModelSlot(tx: WriteTx, token: string, nowMs: number): ShellResult<number> {
  tx.run('DELETE FROM slots WHERE ? - reserved_ms >= ?', nowMs, SLOT_DAY_MS);
  const recent = countSlots(tx, nowMs, SPAWN_WINDOW_MS);
  const day = countSlots(tx, nowMs, SLOT_DAY_MS);
  if (recent === undefined || day === undefined) return damaged();
  if (recent >= 1 || day >= MAX_SLOTS_PER_DAY) return curationErr('CURATION_SLOT_LIMIT');
  const row = tx.get(`INSERT INTO slots (reserved_ms, token, state) VALUES (?, ?, 'reserved') RETURNING id`, nowMs, token);
  const id = row === undefined ? undefined : int(row, 'id');
  return id === undefined ? damaged() : ok(id);
}

/**
 * Claim the store for one worker. In one writer transaction it checks the project, the enabled state and
 * the generation, refuses a live claim of another owner, takes over a claim whose heartbeat is 900 seconds
 * old, and reserves a model slot after it rechecks the limits (one run per 30 minutes, ten per day).
 * A claim never raises the store revision. A slot reservation needs no pending purge.
 */
export function claimStore(store: Store, request: ClaimRequest, deadline: StoreDeadline): ShellResult<ClaimGrant> {
  const { nowMs, pid, generation, reserveSlot } = request;
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isSafeInteger(pid) || pid < 1) return err('BAD_INPUT');
  const minted = mintToken(request.newToken);
  if (!minted.ok) return minted;
  const token = minted.value;
  const guard: WriteGuard = { generation, noPendingPurge: reserveSlot };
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
  const guard: WriteGuard = { generation: handle.generation, claimToken: handle.token };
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

/** Free a reserved slot that no model run used. A slot that is marked as used stays counted. */
export function freeSlot(
  store: Store, handle: ClaimHandle, deadline: StoreDeadline,
): ShellResult<{ readonly freed: boolean }> {
  return asOwner(store, handle, deadline, tx => ok({
    freed: tx.run(`UPDATE slots SET state = 'freed' WHERE token = ? AND state = 'reserved'`, handle.token).changes > 0,
  }));
}

/** Mark the reserved slot as used, at the moment of the model dispatch. */
export function markSlotUsed(
  store: Store, handle: ClaimHandle, deadline: StoreDeadline,
): ShellResult<{ readonly used: boolean }> {
  return asOwner(store, handle, deadline, tx => ok({
    used: tx.run(`UPDATE slots SET state = 'used' WHERE token = ? AND state = 'reserved'`, handle.token).changes > 0,
  }));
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
  const guard: WriteGuard = { generation: request.generation };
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
