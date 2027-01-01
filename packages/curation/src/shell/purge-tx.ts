import { createHash } from 'node:crypto';
import { NAMES, err, ok, parseSessionId } from '@internal/contract';
import type { SessionId } from '@internal/contract';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { MAX_PENDING_ROWS, skillPathOf, sourceIdsText } from '../core/purge.js';
import { ITEM_STATES } from '../core/rules.js';
import { parseItemId } from '../core/schema.js';
import { deadlineIn, withTx } from './db.js';
import type { ReadTx, Store, StoreDeadline, WriteTx } from './db.js';
import type { ArchivePort, StagePort } from './ports.js';
import { damaged, flag, text } from './rows.js';
import { clearReviewClockIfEmpty, guardedWrite, purgeWrite, readIdentity, settleDebt, writeOp } from './store.js';
import type { StoreIdentity, WriteGuard } from './store.js';

/** What the purge and the debt steps need from their caller. */
export interface PurgeEnv {
  readonly archive: Pick<ArchivePort, 'guardPath'>;
  readonly stages: StagePort;
  readonly now: () => number;
  /** The time budget of one call. All the store steps of the call share it, and it runs down from the first step to the last. */
  readonly busyMs: number;
  /** The monotonic clock (milliseconds) of the time budget. The default is `performance.now`. */
  readonly clock?: () => number;
}

/** The deadline of one call: `busyMs` from now, on the clock of the call. */
export function callDeadline(env: Pick<PurgeEnv, 'busyMs' | 'clock'>): StoreDeadline {
  return deadlineIn(env.busyMs, env.clock);
}

/** True when the call has no time left. */
export function expired(deadline: StoreDeadline): boolean {
  return deadline.remainingMs() <= 0;
}

/** Run one step only while the call has time left. A spent call stops between two steps, never inside one. */
export function withinTime<T>(deadline: StoreDeadline, step: () => ShellResult<T>): ShellResult<T> {
  return expired(deadline) ? err('LOCK_BUSY') : step();
}

export interface PendingRow {
  readonly token: string;
  readonly sessionId: SessionId;
  readonly confirmed: boolean;
}

export interface PurgeReport {
  readonly items: number;
  readonly history: number;
  readonly graveyard: number;
  readonly notices: number;
}

export interface PurgeOptions {
  /**
   * The pending token that this purge completes. The transaction checks that the token still has its rows,
   * all with the successful outcome, and that they name exactly the purged sessions. It clears those rows
   * and the rows of any other token whose sessions are all purged.
   */
  readonly token?: string;
}

export function readPendingRows(tx: ReadTx): ShellResult<readonly PendingRow[]> {
  const rows = tx.all(`SELECT token, session_id, confirmed FROM pending_purges ORDER BY token, session_id LIMIT ?`,
    MAX_PENDING_ROWS + 1);
  if (rows.length > MAX_PENDING_ROWS) return curationErr('CURATION_LIMIT');
  const pending: PendingRow[] = [];
  for (const row of rows) {
    const token = text(row, 'token');
    const sessionId = parseSessionId(row.session_id);
    const confirmed = flag(row, 'confirmed');
    if (token === undefined || !sessionId.ok || confirmed === undefined) return damaged();
    pending.push(Object.freeze({ token, sessionId: sessionId.value, confirmed }));
  }
  return ok(Object.freeze(pending));
}

/** The rows of one token. An unknown token is `NOT_FOUND`; a row without the successful outcome is still blocked. */
function ownRows(tx: ReadTx, token: string): ShellResult<readonly PendingRow[]> {
  const rows = readPendingRows(tx);
  if (!rows.ok) return rows;
  const owned = rows.value.filter(row => row.token === token);
  if (owned.length === 0) return err('NOT_FOUND');
  return owned.every(row => row.confirmed) ? ok(owned) : curationErr('CURATION_PURGE_PENDING');
}

function column(tx: ReadTx, sql: string, ...params: readonly string[]): ShellResult<readonly string[]> {
  const values: string[] = [];
  for (const row of tx.all(sql, ...params)) {
    const value = Object.values(row)[0];
    if (typeof value !== 'string' && typeof value !== 'number') return damaged();
    values.push(String(value));
  }
  return ok(values);
}

function sessionsOfItem(tx: ReadTx, itemId: string): ShellResult<readonly string[]> {
  return column(tx, 'SELECT DISTINCT session_id FROM item_sources WHERE item_id = ? ORDER BY session_id', itemId);
}

/** The ids of every item that cites one of the sessions, together with the ids that the caller names. */
function matchingItemIds(tx: WriteTx, scope: readonly SessionId[], named: readonly string[]): ShellResult<readonly string[]> {
  const ids = new Set(named);
  for (const session of scope) {
    const found = column(tx, 'SELECT DISTINCT item_id FROM item_sources WHERE session_id = ?', session);
    if (!found.ok) return found;
    for (const id of found.value) ids.add(id);
  }
  return ok([...ids].sort());
}

/**
 * The reference that stands for a purged item in the rows that the purge keeps. An item id holds words of
 * the item title, so the kept rows hold `purged-` and the first 16 hex characters of its SHA-256 instead.
 * The same item always gets the same reference, so the kept rows of one purge still link.
 */
function purgedReference(itemId: string): string {
  return `purged-${createHash('sha256').update(itemId).digest('hex').slice(0, 16)}`;
}

/** Clear the key without changing the back-off time or its count. */
function clearFailureKey(tx: WriteTx, id: string): void {
  tx.run('UPDATE budgets SET failure_key = NULL WHERE id = 1 AND (failure_key = ? OR failure_key GLOB ?)', id, `${id}#*`);
}

/** True while an item row, a history version or a graveyard copy still has the id. */
function holdsCopy(tx: ReadTx, itemId: string): boolean {
  return tx.get(`SELECT 1 AS held WHERE EXISTS (SELECT 1 FROM items WHERE id = ?)
    OR EXISTS (SELECT 1 FROM history WHERE item_id = ?) OR EXISTS (SELECT 1 FROM graveyard WHERE item_id = ?)`,
  itemId, itemId, itemId) !== undefined;
}

/**
 * The one step that clears the rows that a purge would otherwise keep for an item with the raw id. It runs
 * for every item that the purge touched, by session or by name, after all copies are removed. An item that
 * still has a copy keeps its rows. Otherwise the operation rows of the item, old and new, keep the purged
 * reference, and its outbox rows, signal keys and promotion record go. The signals and source links of an
 * item go with its item row, by cascade.
 */
function clearKeptRows(tx: WriteTx, itemId: string, nowMs: number): void {
  if (holdsCopy(tx, itemId)) return;
  clearFailureKey(tx, itemId);
  tx.run(`UPDATE items SET replaces = NULL, look = CASE WHEN state = 'candidate' THEN 'wait' ELSE look END,
    revision = revision + 1, updated_ms = ? WHERE replaces = ?`, nowMs, itemId);
  tx.run('UPDATE graveyard SET replaces = NULL WHERE replaces = ?', itemId);
  tx.run('DELETE FROM attempts WHERE key = ? OR key GLOB ?', itemId, `${itemId}#*`);
  tx.run('UPDATE ops SET item_id = ? WHERE item_id = ?', purgedReference(itemId), itemId);
  for (const table of ['outbox', 'signal_keys', 'promotion_intents']) {
    tx.run(`DELETE FROM ${table} WHERE item_id = ?`, itemId);
  }
}

/**
 * Record one text-free purge operation for the item, then remove the item. The operation holds the purged
 * reference and not the item id. A promoted item keeps a notice: the reference, the skill path and the
 * source ids. The skill file is never touched. An item with only history or graveyard copies records its
 * operation too; a purge that removes nothing rolls back with it.
 */
function noteAndRemoveItem(tx: WriteTx, identity: StoreIdentity, itemId: string, nowMs: number): ShellResult<number> {
  const stored = tx.get('SELECT state FROM items WHERE id = ?', itemId);
  const fromState = stored === undefined ? undefined : ITEM_STATES.find(known => known === stored.state);
  if (stored !== undefined && fromState === undefined) return damaged();
  const reference = purgedReference(itemId);
  writeOp(tx, nowMs, identity.revision + 1, { op: 'purge', itemId: reference, fromState });
  if (stored === undefined) return ok(0);
  let notices = 0;
  if (stored.state === 'promoted') {
    const sessions = sessionsOfItem(tx, itemId);
    if (!sessions.ok) return sessions;
    const slug = text(tx.get('SELECT slug FROM promotion_intents WHERE item_id = ?', itemId) ?? {}, 'slug');
    tx.run(`INSERT INTO notices (kind, item_id, skill_path, source_ids, created_ms) VALUES ('promoted', ?, ?, ?, ?)`,
      reference, skillPathOf(NAMES.claudeDir, slug), sourceIdsText(sessions.value), nowMs);
    notices = 1;
  }
  tx.run('DELETE FROM items WHERE id = ?', itemId);
  return ok(notices);
}

/** The copies that one removal took out: how many, and the ids of the items that owned them. */
interface RemovedCopies {
  readonly removed: number;
  readonly itemIds: ReadonlySet<string>;
}

function removeCopies(
  tx: WriteTx, table: 'history' | 'graveyard', sources: 'history_sources' | 'graveyard_sources',
  sessions: readonly SessionId[], itemIds: readonly string[],
): ShellResult<RemovedCopies> {
  const ids = new Set<string>();
  const link = table === 'history' ? 'history_id' : 'graveyard_id';
  for (const session of sessions) {
    const found = column(tx, `SELECT DISTINCT ${link} FROM ${sources} WHERE session_id = ?`, session);
    if (!found.ok) return found;
    for (const id of found.value) ids.add(id);
  }
  for (const itemId of itemIds) {
    const found = column(tx, `SELECT id FROM ${table} WHERE item_id = ?`, itemId);
    if (!found.ok) return found;
    for (const id of found.value) ids.add(id);
  }
  // The copy owns its source links, so deleting it removes them too.
  let removed = 0;
  const owners = new Set<string>();
  for (const id of ids) {
    const row = tx.get(`SELECT item_id FROM ${table} WHERE id = ?`, Number(id));
    if (row === undefined) continue;
    const owner = text(row, 'item_id');
    if (owner === undefined) return damaged();
    owners.add(owner);
    removed += tx.run(`DELETE FROM ${table} WHERE id = ?`, Number(id)).changes;
  }
  return ok({ removed, itemIds: owners });
}

/** Clear a token and every other token whose sessions are all in the purged set: their goal is met. */
function clearPending(tx: WriteTx, token: string, purged: ReadonlySet<string>): ShellResult<void> {
  const rows = readPendingRows(tx);
  if (!rows.ok) return rows;
  const byToken = new Map<string, string[]>();
  for (const row of rows.value) byToken.set(row.token, [...(byToken.get(row.token) ?? []), row.sessionId]);
  tx.run('DELETE FROM pending_purges WHERE token = ?', token);
  for (const [other, sessions] of byToken) {
    if (other !== token && sessions.every(session => purged.has(session))) {
      tx.run('DELETE FROM pending_purges WHERE token = ?', other);
    }
  }
  return ok(undefined);
}

/**
 * The body of the delete transaction: every item that cites a session, every history version and graveyard
 * entry of those items or of those sessions, the outbox rows, signal records, session positions and parked
 * batches of the sessions. An item with no copy left, however the purge reached it, also loses its outbox rows,
 * signal keys and promotion record, and its operation rows keep a purged reference. Purge debt is set in the
 * same transaction. The caller holds the writer transaction.
 */
export function purgeCopies(
  tx: WriteTx, identity: StoreIdentity, scope: { readonly sessions: readonly SessionId[]; readonly itemIds: readonly string[] },
  nowMs: number, options: PurgeOptions = {},
): ShellResult<PurgeReport> {
  if (options.token !== undefined) {
    const owned = ownRows(tx, options.token);
    if (!owned.ok) return owned;
    const named = [...scope.sessions].sort();
    if (owned.value.length !== named.length || owned.value.some((row, index) => row.sessionId !== named[index])) {
      return curationErr('CURATION_PURGE_PENDING');
    }
  }
  const ids = matchingItemIds(tx, scope.sessions, scope.itemIds);
  if (!ids.ok) return ids;
  let items = 0;
  let notices = 0;
  for (const id of ids.value) {
    const had = tx.get('SELECT 1 AS present FROM items WHERE id = ?', id) !== undefined;
    const noted = noteAndRemoveItem(tx, identity, id, nowMs);
    if (!noted.ok) return noted;
    notices += noted.value;
    items += had ? 1 : 0;
  }
  if (items > 0) clearReviewClockIfEmpty(tx);
  const history = removeCopies(tx, 'history', 'history_sources', scope.sessions, ids.value);
  if (!history.ok) return history;
  const graveyard = removeCopies(tx, 'graveyard', 'graveyard_sources', scope.sessions, ids.value);
  if (!graveyard.ok) return graveyard;
  // An item that a session purge reaches only through a copy has no item row, so it is not in `ids`.
  for (const id of new Set([...ids.value, ...history.value.itemIds, ...graveyard.value.itemIds])) clearKeptRows(tx, id, nowMs);
  for (const session of scope.sessions) {
    tx.run('DELETE FROM outbox WHERE session_id = ?', session);
    tx.run('DELETE FROM signal_keys WHERE session_id = ?', session);
    tx.run('DELETE FROM signals WHERE session_id = ?', session);
    tx.run('DELETE FROM attempts WHERE key = ? OR key GLOB ?', session, `${session}#*`);
    clearFailureKey(tx, session);
    tx.run('DELETE FROM session_scan WHERE session_id = ?', session);
    tx.run('DELETE FROM parked_batches WHERE session_id = ?', session);
  }
  if (options.token !== undefined) {
    const cleared = clearPending(tx, options.token, new Set(scope.sessions));
    if (!cleared.ok) return cleared;
  }
  tx.run('UPDATE identity SET debt = 1 WHERE id = 1');
  return ok(Object.freeze({ items, history: history.value.removed, graveyard: graveyard.value.removed, notices }));
}

/**
 * Purge the copies of forgotten sessions in one delete transaction, then settle the purge debt. A reader
 * that holds the store makes the transaction busy: it deletes nothing and returns `LOCK_BUSY`.
 * When the cleanup that follows fails, the data is gone and the result is `CURATION_PURGE_INCOMPLETE`.
 * Both steps use the deadline of the call. The caller checks that the call has time left before it starts.
 */
export function purgeSessions(
  store: Store, env: PurgeEnv, sessions: readonly SessionId[], options: PurgeOptions = {},
  deadline: StoreDeadline = callDeadline(env),
): ShellResult<PurgeReport> {
  const nowMs = env.now();
  const purged = purgeWrite(store, deadline, (tx, identity) =>
    purgeCopies(tx, identity, { sessions, itemIds: [] }, nowMs, options));
  if (!purged.ok) return purged;
  const settled = settlePurgeDebt(store, env, deadline);
  return settled.ok ? purged : settled;
}

/**
 * Explicit item purge: the item and all its copies. It runs through the guarded writer with the purge
 * allowance, so it runs when the identity is disabled. The generation that the guard checks is the one
 * that the call reads first: a reinstall between the read and the write makes the purge stale, and the
 * caller retries. The read, the write and the settle share the deadline of the call. A call with no time
 * left before the read or the write returns `LOCK_BUSY` and removes nothing.
 */
export function purgeItems(
  store: Store, env: PurgeEnv, itemIds: readonly unknown[], deadline: StoreDeadline = callDeadline(env),
): ShellResult<PurgeReport> {
  const named: string[] = [];
  for (const value of itemIds) {
    const parsed = parseItemId(value);
    if (!parsed.ok) return parsed;
    named.push(parsed.value);
  }
  if (named.length === 0) return err('BAD_INPUT');
  const nowMs = env.now();
  const current = withinTime(deadline, () => withTx(store, { mode: 'read', deadline }, tx => readIdentity(tx, store)));
  if (!current.ok) return current;
  const guard: WriteGuard = { generation: current.value.generation, allowDisabled: true };
  const purged = withinTime(deadline, () => guardedWrite(store, { deadline, guard }, (tx, identity) => {
    const report = purgeCopies(tx, identity, { sessions: [], itemIds: named }, nowMs);
    if (!report.ok) return report;
    const { items, history, graveyard } = report.value;
    return items + history + graveyard === 0 ? err('NOT_FOUND') : report;
  }));
  if (!purged.ok) return purged;
  const settled = settlePurgeDebt(store, env, deadline);
  return settled.ok ? purged : settled;
}


/**
 * Settle purge debt with the stage port and the time of the call. The writers of the store run the
 * same step with the ports that the store keeps, so any caller that meets debt can repeat it.
 */
export function settlePurgeDebt(
  store: Store, env: PurgeEnv, deadline: StoreDeadline = callDeadline(env),
): ShellResult<{ readonly settled: boolean }> {
  return settleDebt(store, deadline, env);
}
