import { err, ok } from '@internal/contract';
import type { ProjectRef, SessionId } from '@internal/contract';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { MAX_PENDING_ROWS, parseForgetSessions } from '../core/purge.js';
import { claimIsLive, isToken, mintToken } from './claims.js';
import { deadlineIn, withTx } from './db.js';
import type { Store, StoreDeadline } from './db.js';
import type { ArchivePort } from './ports.js';
import { purgeSessions, purgeWrite, readPendingRows, settlePurgeDebt } from './purge-tx.js';
import type { PurgeEnv } from './purge-tx.js';
import { readClaim, readIdentity } from './store.js';
import type { ClaimInfo } from './store.js';

/**
 * The port that stops a model child. The real one arrives with the worker. An implementation must check
 * that the claim owns the process before it sends any signal, and must confirm the exit before it returns ok.
 * It returns an error when it cannot stop the child or cannot confirm the exit.
 */
export interface ChildControl {
  stopOwned(owner: ClaimInfo): ShellResult<void>;
}

/** The default port: with no way to stop a child, a live claim makes a forget refuse. */
export const failClosedChildren: ChildControl = Object.freeze({
  stopOwned: () => curationErr('CURATION_CLAIM_HELD'),
});

export type PurgeArchive = Pick<ArchivePort, 'guardPath' | 'listDeletions' | 'resolveCitation'>;

export interface PurgeDeps extends PurgeEnv {
  readonly archive: PurgeArchive;
  readonly children: ChildControl;
  /** The injected random source of forget tokens. */
  readonly newToken: () => string;
}

function sameOwner(a: ClaimInfo, b: ClaimInfo): boolean {
  return a.pid === b.pid && a.generation === b.generation && a.claimedMs === b.claimedMs;
}

/** The claim of a worker that still runs: the heartbeat is recent and the install generation is current. */
function liveOwner(store: Store, nowMs: number, deadline: StoreDeadline): ShellResult<ClaimInfo | null> {
  return withTx(store, { mode: 'read', deadline }, tx => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    const claim = readClaim(tx);
    if (!claim.ok) return claim;
    return ok(claim.value !== null && claimIsLive(claim.value, identity.value.generation, nowMs) ? claim.value : null);
  });
}

/**
 * Step one of a forget, before the archive forget. It stops the child of a live claim and confirms the exit,
 * then records one pending row per session under a new token, in one writer transaction that raises the
 * store revision. Loader reads, promotion and new model dispatch refuse from then on, and a commit that
 * began before this call is stale. If the child cannot be stopped, or another worker claims the store while
 * it stops, the call fails and writes nothing: no row is left that could block for ever.
 */
export function prepareForget(store: Store, deps: PurgeDeps, sessionIds: unknown): ShellResult<{ readonly token: string }> {
  const sessions = parseForgetSessions(sessionIds);
  if (!sessions.ok) return sessions;
  const minted = mintToken(deps.newToken);
  if (!minted.ok) return minted;
  const token = minted.value;
  // A writer that meets purge debt retries the journal check and the stage cleanup first.
  settlePurgeDebt(store, deps);
  const nowMs = deps.now();
  const deadline = deadlineIn(deps.busyMs);
  const owner = liveOwner(store, nowMs, deadline);
  if (!owner.ok) return owner;
  if (owner.value !== null) {
    const stopped = deps.children.stopOwned(owner.value);
    if (!stopped.ok) return stopped;
  }
  return purgeWrite(store, deadline, (tx, identity) => {
    const claim = readClaim(tx);
    if (!claim.ok) return claim;
    const live = claim.value !== null && claimIsLive(claim.value, identity.generation, nowMs) ? claim.value : null;
    if (live !== null && (owner.value === null || !sameOwner(live, owner.value))) return curationErr('CURATION_CLAIM_HELD');
    const rows = readPendingRows(tx);
    if (!rows.ok) return rows;
    if (rows.value.length + sessions.value.length > MAX_PENDING_ROWS) return curationErr('CURATION_LIMIT');
    if (rows.value.some(row => row.token === token)) return err('INTERNAL');
    for (const session of sessions.value) {
      tx.run('INSERT INTO pending_purges (token, session_id, created_ms, confirmed) VALUES (?, ?, ?, 0)', token, session, nowMs);
    }
    return ok({ token });
  });
}

/** The tombstone proof: every session resolves as deleted. A missing proof keeps the block. */
function confirmTombstones(archive: PurgeArchive, p: ProjectRef, sessions: readonly SessionId[]): ShellResult<void> {
  for (const session of sessions) {
    const resolved = archive.resolveCitation(p, `${session}#1`);
    if (!resolved.ok) return resolved.error.code === 'NOT_FOUND' ? curationErr('CURATION_PURGE_PENDING') : resolved;
    if (!('deleted' in resolved.value) || resolved.value.deleted !== true) return curationErr('CURATION_PURGE_PENDING');
  }
  return ok(undefined);
}

function isOutcome(value: unknown): value is { readonly ok: boolean } {
  return typeof value === 'object' && value !== null && 'ok' in value && typeof value.ok === 'boolean';
}

/** Record the successful outcome on the rows of the token. The rows tell which sessions the token names. */
function recordOutcome(store: Store, deps: PurgeDeps, token: string): ShellResult<readonly SessionId[]> {
  return purgeWrite(store, deadlineIn(deps.busyMs), tx => {
    const rows = readPendingRows(tx);
    if (!rows.ok) return rows;
    const owned = rows.value.filter(row => row.token === token);
    if (owned.length === 0) return err('NOT_FOUND');
    tx.run('UPDATE pending_purges SET confirmed = 1 WHERE token = ? AND confirmed = 0', token);
    return ok(owned.map(row => row.sessionId));
  });
}

/**
 * Finish a token whose successful outcome is recorded: check the tombstone of each session, then purge the
 * sessions and clear the rows in one delete transaction. The call keeps the block and the data when a
 * tombstone is missing (`CURATION_PURGE_PENDING`), when the archive is busy or refuses (its own code, for
 * example `LOCK_BUSY`), and when the store is busy (`LOCK_BUSY`).
 */
export function finishToken(store: Store, deps: PurgeDeps, token: string, sessions: readonly SessionId[]): ShellResult<void> {
  const confirmed = confirmTombstones(deps.archive, store.project, sessions);
  if (!confirmed.ok) return confirmed;
  const purged = purgeSessions(store, deps, sessions, { token });
  return purged.ok ? ok(undefined) : purged;
}

/**
 * Step three of a forget, after the archive forget. Only a successful outcome and a confirmed tombstone
 * for every session of the token authorize the purge. An unsuccessful outcome, a missing tombstone, a
 * wrong token or an interrupted run keeps the rows blocked and the data. A token completes once.
 * Codes: `LOCK_BUSY` blocked, retry; `CURATION_PURGE_PENDING` blocked, tombstone missing; `NOT_FOUND`
 * unknown token; `CURATION_PURGE_INCOMPLETE` data purged, cleanup open; `BAD_INPUT` refused.
 */
export function completeForget(store: Store, deps: PurgeDeps, token: unknown, outcome: unknown): ShellResult<void> {
  if (!isToken(token) || !isOutcome(outcome)) return err('BAD_INPUT');
  settlePurgeDebt(store, deps);
  if (!outcome.ok) {
    const known = withTx(store, { mode: 'read', deadline: deadlineIn(deps.busyMs) }, tx => {
      const rows = readPendingRows(tx);
      return rows.ok ? ok(rows.value.some(row => row.token === token)) : rows;
    });
    if (!known.ok) return known;
    return known.value ? ok(undefined) : err('NOT_FOUND');
  }
  const sessions = recordOutcome(store, deps, token);
  if (!sessions.ok) return sessions;
  return finishToken(store, deps, token, sessions.value);
}
