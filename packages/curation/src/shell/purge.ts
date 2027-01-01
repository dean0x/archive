import { err, ok } from '@internal/contract';
import type { ForgetParticipant, ProjectRef, SessionId } from '@internal/contract';
import { curationErr, toContractResult } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { MAX_PENDING_ROWS, parseForgetSessions, planDeletions } from '../core/purge.js';
import { markSourceGone } from '../core/rules.js';
import type { RuleItem } from '../core/rules.js';
import { claimIsLive, isToken, mintToken, randomToken } from './claims.js';
import { closeStore, openStore, openStoreForReadCommand, openStoreReadOnly, withTx } from './db.js';
import type { Store, StoreDeadline, WriteTx } from './db.js';
import { refreshIndexFile, removeIndexFile } from './index-file.js';
import { matchCopies } from './match.js';
import type { MatchDeps } from './match.js';
import { archive, noStages } from './ports.js';
import type { ArchivePort, StagePort } from './ports.js';
import { callDeadline, expired, purgeSessions, readPendingRows, settlePurgeDebt, withinTime } from './purge-tx.js';
import type { PendingRow, PurgeEnv } from './purge-tx.js';
import { damaged, int } from './rows.js';
import { writeMarker } from './spawn-hint.js';
import { commitBuiltPlan, loadItems, purgeWrite, readClaim, readIdentity } from './store.js';
import type { ClaimInfo, CommitPlan, ItemWrite, OpRecord, StoredItem, WriteGuard } from './store.js';

/**
 * The port that waits for the model child of a live claim to end. The caller has already recorded the pending
 * purge in the store, so the worker that holds the claim sees it, stops its child, confirms the exit and releases
 * the claim. An implementation must send no signal to a process that the claim does not prove. It returns ok only
 * when the claim of `owner` is no longer live (`current` reads the claim now), and an error when it cannot
 * confirm that within its own bound.
 */
export interface ChildControl {
  stopOwned(owner: ClaimInfo, current: () => ShellResult<ClaimInfo | null>): ShellResult<void>;
}

/** The default port: with no way to stop a child, a live claim makes a forget refuse. */
export const failClosedChildren: ChildControl = Object.freeze({
  stopOwned: () => curationErr('CURATION_CLAIM_HELD'),
});

export type PurgeArchive = Pick<ArchivePort, 'guardPath' | 'listDeletions' | 'resolveCitation' | 'scanSecrets'>;

/** The archive reads that finishing a recorded forget needs: the path guard and the tombstone proof. */
export type FinishArchive = Pick<ArchivePort, 'guardPath' | 'resolveCitation'>;

export interface FinishDeps extends PurgeEnv {
  readonly archive: FinishArchive;
}

export interface PurgeDeps extends FinishDeps {
  readonly archive: PurgeArchive;
  readonly children: ChildControl;
  /** The injected random source of forget tokens. */
  readonly newToken: () => string;
}

export function sameOwner(a: ClaimInfo, b: ClaimInfo): boolean {
  return a.pid === b.pid && a.generation === b.generation && a.claimedMs === b.claimedMs;
}

/** The claim of a worker that still runs: the heartbeat is recent and the install generation is current. */
export function liveOwner(store: Store, nowMs: number, deadline: StoreDeadline): ShellResult<ClaimInfo | null> {
  return withTx(store, { mode: 'read', deadline }, tx => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    const claim = readClaim(tx);
    if (!claim.ok) return claim;
    return ok(claim.value !== null && claimIsLive(claim.value, identity.value.generation, nowMs) ? claim.value : null);
  });
}

/**
 * Step one of a forget, before the archive forget. It records one pending row per session under a new token, in one
 * writer transaction that raises the store revision. Loader reads, promotion and new model dispatch refuse from then
 * on, and a commit that began before this call is stale. The worker of a live claim sees the rows, stops its child
 * and releases the claim; the call waits, outside any store write and within the bound of the child control, until
 * the child is gone. Then it removes the index file of the hook path before it reports success. If the child cannot
 * be stopped, or another worker claims the store while it stops, or the index file stays, the call fails and
 * withdraws its rows, so that no row can block for ever. The store steps share one deadline, which starts with the
 * call. When it is spent before the write, the call stops with `LOCK_BUSY` and writes nothing, and the caller
 * retries. The wait for the child has its own bound and takes nothing from that deadline.
 */
export function prepareForget(
  store: Store, deps: PurgeDeps, sessionIds: unknown, deadline: StoreDeadline = callDeadline(deps),
): ShellResult<{ readonly token: string }> {
  const sessions = parseForgetSessions(sessionIds);
  if (!sessions.ok) return sessions;
  const minted = mintToken(deps.newToken);
  if (!minted.ok) return minted;
  const token = minted.value;
  if (expired(deadline)) return err('LOCK_BUSY');
  // A writer that meets purge debt retries the journal check and the stage cleanup first.
  settlePurgeDebt(store, deps, deadline);
  const nowMs = deps.now();
  const owner = withinTime(deadline, () => liveOwner(store, nowMs, deadline));
  if (!owner.ok) return owner;
  if (expired(deadline)) return err('LOCK_BUSY');
  const recorded = purgeWrite(store, deadline, (tx, identity) => {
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
  if (!recorded.ok) return recorded;
  const stopped = owner.value === null ? ok(undefined) : awaitWorkerExit(store, deps, owner.value);
  if (!stopped.ok) {
    withdrawRows(store, deps, token);
    return stopped;
  }
  return hideIndexOfForgotten(store, deps, token);
}

/** Remove the rows of one token from a prepare that failed. Nothing is forgotten yet, so no block may stay. */
function withdrawRows(store: Store, deps: PurgeDeps, token: string): void {
  purgeWrite(store, callDeadline(deps), tx => {
    tx.run('DELETE FROM pending_purges WHERE token = ?', token);
    return ok(undefined);
  });
}

/**
 * Wait for the child of the claim that was live when the rows were recorded. The rows keep every new claim out, so
 * a live claim of another owner after the wait is a worker that this call did not stop, and it fails the call. Each
 * read of the claim has a fresh deadline of its own, and no read keeps a store write open.
 */
function awaitWorkerExit(store: Store, deps: PurgeDeps, owner: ClaimInfo): ShellResult<void> {
  const current = (): ShellResult<ClaimInfo | null> => liveOwner(store, deps.now(), callDeadline(deps));
  const stopped = deps.children.stopOwned(owner, current);
  if (!stopped.ok) return stopped;
  const left = current();
  if (!left.ok) return left;
  return left.value !== null && !sameOwner(left.value, owner) ? curationErr('CURATION_CLAIM_HELD') : ok(undefined);
}

/**
 * Close the hook path after the pending rows are committed: no hook may load an index that holds the text of the
 * sessions that the archive is about to forget. The index file goes, and a writer that starts later sees the
 * pending rows and writes none. A file that cannot be removed fails the call, and the archive forget does not run.
 * Nothing is forgotten yet in that case, so the rows of this token are withdrawn, and the failed call leaves no
 * block that nothing can clear. The marker only shortens the window in which a hook starts no worker: a marker
 * that cannot be written costs a delay and fails nothing.
 */
function hideIndexOfForgotten(store: Store, deps: PurgeDeps, token: string): ShellResult<{ readonly token: string }> {
  const removed = removeIndexFile(store.project, deps.archive);
  if (!removed.ok) {
    withdrawRows(store, deps, token);
    return removed;
  }
  writeMarker(store.project, deps);
  return ok({ token });
}

/**
 * The tombstone proof: every session resolves as deleted. A missing proof keeps the block. A spent deadline
 * stops the proof before the next archive call with `LOCK_BUSY`.
 */
function confirmTombstones(
  archive: Pick<FinishArchive, 'resolveCitation'>, p: ProjectRef, sessions: readonly SessionId[], deadline: StoreDeadline,
): ShellResult<void> {
  for (const session of sessions) {
    if (expired(deadline)) return err('LOCK_BUSY');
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
function recordOutcome(store: Store, deadline: StoreDeadline, token: string): ShellResult<readonly SessionId[]> {
  return withinTime(deadline, () => purgeWrite(store, deadline, tx => {
    const rows = readPendingRows(tx);
    if (!rows.ok) return rows;
    const owned = rows.value.filter(row => row.token === token);
    if (owned.length === 0) return err('NOT_FOUND');
    tx.run('UPDATE pending_purges SET confirmed = 1 WHERE token = ? AND confirmed = 0', token);
    return ok(owned.map(row => row.sessionId));
  }));
}

/**
 * Finish a token whose successful outcome is recorded: check the tombstone of each session, then purge the
 * sessions and clear the rows in one delete transaction. The call keeps the block and the data when a
 * tombstone is missing (`CURATION_PURGE_PENDING`), when the archive is busy or refuses (its own code, for
 * example `LOCK_BUSY`), when the store is busy (`LOCK_BUSY`) and when the deadline of the call is spent
 * before the next archive call or before the purge (`LOCK_BUSY`).
 */
export function finishToken(
  store: Store, deps: FinishDeps, token: string, sessions: readonly SessionId[],
  deadline: StoreDeadline = callDeadline(deps),
): ShellResult<void> {
  const confirmed = confirmTombstones(deps.archive, store.project, sessions, deadline);
  if (!confirmed.ok) return confirmed;
  const purged = withinTime(deadline, () => purgeSessions(store, deps, sessions, { token }, deadline));
  return purged.ok ? ok(undefined) : purged;
}

/**
 * Step three of a forget, after the archive forget. Only a successful outcome and a confirmed tombstone
 * for every session of the token authorize the purge. An unsuccessful outcome, a missing tombstone, a
 * wrong token or an interrupted run keeps the rows blocked and the data. A token completes once.
 * Codes: `LOCK_BUSY` blocked, retry; `CURATION_PURGE_PENDING` blocked, tombstone missing; `NOT_FOUND`
 * unknown token; `CURATION_PURGE_INCOMPLETE` data purged, cleanup open; `BAD_INPUT` refused. All the store
 * steps share one deadline, which starts with the call. A spent deadline stops the call between two steps
 * with `LOCK_BUSY`: it keeps the block and the data, and a later call finishes the token.
 */
export function completeForget(
  store: Store, deps: PurgeDeps, token: unknown, outcome: unknown, deadline: StoreDeadline = callDeadline(deps),
): ShellResult<void> {
  if (!isToken(token) || !isOutcome(outcome)) return err('BAD_INPUT');
  if (expired(deadline)) return err('LOCK_BUSY');
  // A writer that meets purge debt retries the cleanup first. Open debt stays in the store and in the status.
  settlePurgeDebt(store, deps, deadline);
  if (!outcome.ok) {
    const known = withinTime(deadline, () => withTx(store, { mode: 'read', deadline }, tx => {
      const rows = readPendingRows(tx);
      return rows.ok ? ok(rows.value.some(row => row.token === token)) : rows;
    }));
    if (!known.ok) return known;
    return known.value ? ok(undefined) : err('NOT_FOUND');
  }
  const sessions = recordOutcome(store, deadline, token);
  if (!sessions.ok) return sessions;
  const finished = finishToken(store, deps, token, sessions.value, deadline);
  // The data is gone once the purge ran, also when its cleanup is open. The hook files follow the store: the marker
  // goes and the index returns when no other forget is pending. A failed refresh leaves the index file absent, which
  // is the safe state, and the next refresh restores it. It must not turn a purge that ran into a failure.
  if (finished.ok || finished.error.code === 'CURATION_PURGE_INCOMPLETE') refreshIndexFile(store, deps, deadline);
  return finished;
}

// ---- the deletion drain ----

/** One run reads at most this many pages of the archive deletion log. */
export const MAX_DRAIN_PAGES = 20;
const DRAIN_PAGE_LIMIT = 100;
const MAX_RESUMED_TOKENS = 20;
const DELETIONS_CURSOR = 'deletions';

export interface DrainReport {
  /**
   * True when the run reached an empty page. A worker calls the model only after a complete drain. It is
   * false when the run stopped at its page limit or when its deadline was spent.
   */
  readonly complete: boolean;
  /** The calls of `listDeletions`, the empty page included. */
  readonly pages: number;
  /** Sessions whose copies were purged: forget tombstones and recorded forgets that finished. */
  readonly purgedSessions: number;
  /** Items that a retention tombstone changed: a source marked gone or a candidate expired. */
  readonly markedItems: number;
  /** True while pending rows remain. They block loader reads, promotion and model dispatch. */
  readonly pending: boolean;
  /** True while purge debt remains: the status is `purge incomplete`. */
  readonly purgeDebt: boolean;
}

interface DrainState {
  readonly enabled: boolean;
  readonly generation: number;
  readonly purgeDebt: boolean;
  readonly cursor: number;
  readonly pending: readonly PendingRow[];
}

function readDrainState(store: Store, deadline: StoreDeadline): ShellResult<DrainState> {
  return withTx(store, { mode: 'read', deadline }, tx => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    const pending = readPendingRows(tx);
    if (!pending.ok) return pending;
    const row = tx.get('SELECT position FROM cursors WHERE name = ?', DELETIONS_CURSOR);
    const cursor = row === undefined ? 0 : int(row, 'position');
    if (cursor === undefined) return damaged();
    const { enabled, generation, purgeDebt } = identity.value;
    return ok({ enabled, generation, purgeDebt, cursor, pending: pending.value });
  });
}

/** Tokens whose successful outcome is recorded on every row: they only wait for a tombstone or a free store. */
function recordedTokens(pending: readonly PendingRow[]): ReadonlyMap<string, readonly SessionId[]> {
  const byToken = new Map<string, PendingRow[]>();
  for (const row of pending) byToken.set(row.token, [...(byToken.get(row.token) ?? []), row]);
  const recorded = new Map<string, readonly SessionId[]>();
  for (const [token, rows] of byToken) {
    if (rows.every(row => row.confirmed)) recorded.set(token, rows.map(row => row.sessionId));
  }
  return recorded;
}

/**
 * Finish the forgets whose successful outcome was recorded but whose purge did not run: the archive was
 * busy, the tombstone was late or the store was busy. A token without a recorded outcome is never touched.
 * A busy store or archive, or a spent deadline, stops the run with `LOCK_BUSY`. Any other refusal keeps that
 * token blocked and lets the run go on. All the tokens share the deadline.
 */
export function resumeRecorded(
  store: Store, deps: FinishDeps, pending: readonly PendingRow[], deadline: StoreDeadline = callDeadline(deps),
): ShellResult<number> {
  let purged = 0;
  for (const [token, sessions] of [...recordedTokens(pending)].slice(0, MAX_RESUMED_TOKENS)) {
    const finished = finishToken(store, deps, token, sessions, deadline);
    if (finished.ok) purged += sessions.length;
    else if (finished.error.code === 'LOCK_BUSY') return finished;
    else if (finished.error.code === 'CURATION_PURGE_INCOMPLETE') purged += sessions.length;
  }
  return ok(purged);
}

function retentionPlan(
  tx: WriteTx, sessions: readonly SessionId[], cursor: number, nowMs: number, guard: WriteGuard,
): ShellResult<CommitPlan> {
  const changed = new Map<string, { readonly before: StoredItem; readonly after: RuleItem }>();
  for (const session of sessions) {
    const loaded = loadItems(tx, 'i.id IN (SELECT item_id FROM item_sources WHERE session_id = ?)', [session]);
    if (!loaded.ok) return loaded;
    for (const item of loaded.value) {
      const marked = markSourceGone(changed.get(item.id)?.after ?? item, session);
      if (!marked.ok) return marked;
      changed.set(item.id, { before: item, after: marked.value });
    }
  }
  const items: ItemWrite[] = [];
  const ops: OpRecord[] = [];
  for (const { before, after } of changed.values()) {
    const sourcesChanged = after.sources.some((source, index) => source.gone !== before.sources[index]?.gone);
    if (!sourcesChanged && after.state === before.state) continue;
    items.push({ kind: 'put', item: after });
    if (after.state !== before.state) ops.push({ op: 'source-gone', itemId: before.id, fromState: before.state, toState: after.state });
  }
  return ok({
    nowMs, guard, items, ops, expiredSessions: sessions, cursors: { named: [{ name: DELETIONS_CURSOR, position: cursor }] },
  });
}

/**
 * Drain the archive deletion log before any budget check. First it finishes the recorded forgets that wait.
 * Then it reads at most 20 pages from the stored cursor until an empty page. A forget tombstone that no
 * pending token owns purges its sessions. A retention tombstone marks sources gone, keeps active items active
 * and expires a candidate whose sources are all gone; it never records a contradiction. In the same transaction
 * it drops the position, parked ranges and signal keys of the session, which the archive never captures again.
 * Each page moves the cursor in the transaction of its effects. A busy archive or store returns `LOCK_BUSY`,
 * which is never a batch failure. Run it again to continue.
 *
 * All the store steps of one run share one deadline, which starts with the call. The run checks it before
 * each page and before each recorded forget. A spent deadline between pages ends the run with a report that
 * has `complete: false`; the cursor holds every finished page, so the next run continues from it. A spent
 * deadline before a recorded forget returns `LOCK_BUSY`, as a busy store does.
 */
export function drainDeletions(
  store: Store, deps: PurgeDeps, deadline: StoreDeadline = callDeadline(deps),
): ShellResult<DrainReport> {
  // A writer that meets purge debt retries the cleanup first. Open debt shows in the report as `purgeDebt`.
  settlePurgeDebt(store, deps, deadline);
  const first = readDrainState(store, deadline);
  if (!first.ok) return first;
  const resumed = resumeRecorded(store, deps, first.value.pending, deadline);
  if (!resumed.ok) return resumed;
  let purgedSessions = resumed.value;
  let markedItems = 0;
  let pages = 0;
  let complete = false;
  let state = first.value;
  if (!state.enabled) return err('NOT_ACTIVE');
  for (let page = 0; page < MAX_DRAIN_PAGES && !complete && !expired(deadline); page += 1) {
    const refreshed = readDrainState(store, deadline);
    if (!refreshed.ok) return refreshed;
    state = refreshed.value;
    const listed = deps.archive.listDeletions(store.project, { afterCursor: state.cursor, limit: DRAIN_PAGE_LIMIT });
    if (!listed.ok) return listed;
    pages += 1;
    const { deletions, cursor } = listed.value;
    if (deletions.length === 0) {
      complete = true;
      continue;
    }
    if (cursor <= state.cursor) return err('IO_ERROR');
    const plan = planDeletions(deletions, new Set(state.pending.map(row => row.sessionId)));
    if (!plan.ok) return plan;
    if (plan.value.forget.length > 0) {
      const purged = purgeSessions(store, deps, plan.value.forget, {}, deadline);
      // An open cleanup keeps the debt. The data is gone, so the drain goes on.
      if (!purged.ok && purged.error.code !== 'CURATION_PURGE_INCOMPLETE') return purged;
      purgedSessions += plan.value.forget.length;
    }
    const nowMs = deps.now();
    const guard: WriteGuard = { generation: state.generation };
    let changes = 0;
    const committed = commitBuiltPlan(store, { deadline, guard }, tx => {
      const built = retentionPlan(tx, plan.value.retention, cursor, nowMs, guard);
      changes = built.ok ? (built.value.items?.length ?? 0) : 0;
      return built;
    });
    if (!committed.ok) return committed;
    markedItems += changes;
  }
  const last = readDrainState(store, deadline);
  if (!last.ok) return last;
  return ok(Object.freeze({
    complete, pages, purgedSessions, markedItems, pending: last.value.pending.length > 0, purgeDebt: last.value.purgeDebt,
  }));
}

// ---- the forget participant ----

/** The default time budget of one call: the same 2 seconds that the archive waits for its main lock. */
export const DEFAULT_BUSY_MS = 2_000;

export interface ForgetOptions {
  /** The archive reads. The default is the bound public export. */
  readonly archive?: PurgeArchive;
  /** The default fails closed when a live claim exists. */
  readonly children?: ChildControl;
  readonly stages?: StagePort;
  readonly newToken?: () => string;
  readonly now?: () => number;
  /** The time budget of one call. The open of the store and every store step of the call share it. */
  readonly busyMs?: number;
  /** The monotonic clock (milliseconds) of the time budget. The default is `performance.now`. */
  readonly clock?: () => number;
  /** A test seam: the regex worker file. */
  readonly workerUrl?: URL;
}

/**
 * Open the store for one call and close it after. A read call opens a read-only connection, which creates
 * and changes no file. An absent store is `NOT_FOUND`. The open and the call share one deadline, which
 * starts here; the call gets it as its second argument.
 */
export function withStore<T>(
  p: ProjectRef, access: Omit<PurgeEnv, 'now'> & { readonly now?: () => number },
  run: (store: Store, deadline: StoreDeadline) => ShellResult<T>, mode: 'read' | 'write' | 'command' = 'write',
): ShellResult<T> {
  const open = { read: openStoreReadOnly, write: openStore, command: openStoreForReadCommand }[mode];
  const deadline = callDeadline(access);
  const opened = open(p, { deadline, archive: access.archive, stages: access.stages, ...(access.now === undefined ? {} : { now: access.now }) });
  if (!opened.ok) return opened;
  try {
    return run(opened.value, deadline);
  } finally {
    closeStore(opened.value);
  }
}

/**
 * The forget participant of the contract, bound to the store and to an archive. Each call opens the store,
 * runs one step and closes it. A failure carries an archive code: `LOCK_BUSY` and `CONCURRENT_CHANGE` keep
 * the block and ask for a retry, `NOT_FOUND` names an unknown token or an absent store, `BAD_INPUT` and
 * `LIMIT_TOO_LARGE` refuse the input, and `IO_ERROR` after `complete` means that the data is gone but the
 * purge debt is open. Match reports a project without a store as clean.
 */
export function createForgetParticipant(options: ForgetOptions = {}): ForgetParticipant {
  const deps: PurgeDeps = {
    archive: options.archive ?? archive,
    children: options.children ?? failClosedChildren,
    stages: options.stages ?? noStages,
    newToken: options.newToken ?? randomToken,
    now: options.now ?? Date.now,
    busyMs: options.busyMs ?? DEFAULT_BUSY_MS,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  };
  const matchDeps: MatchDeps = {
    archive: deps.archive, stages: deps.stages, ...(options.workerUrl === undefined ? {} : { workerUrl: options.workerUrl }),
  };
  const participant: ForgetParticipant = {
    prepare: (p, sessionIds) =>
      toContractResult(withStore(p, deps, (store, deadline) => prepareForget(store, deps, sessionIds, deadline))),
    complete: (p, token, outcome) =>
      toContractResult(withStore(p, deps, (store, deadline) => completeForget(store, deps, token, outcome, deadline))),
    match: (p, regex, deadlineMs) => matchCopies(p, regex, deadlineMs, matchDeps),
  };
  return Object.freeze(participant);
}
