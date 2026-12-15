import { join } from 'node:path';
import { NAMES, err, ok, parseSessionId } from '@internal/contract';
import type { ProjectRef, SessionId } from '@internal/contract';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { MAX_PENDING_ROWS, skillPathOf, sourceIdsText } from '../core/purge.js';
import { parseItemId } from '../core/schema.js';
import { STORE_FILE, deadlineIn, withTx } from './db.js';
import type { ReadTx, Store, StoreDeadline, WriteTx } from './db.js';
import { inspectLeaf } from './fsguard.js';
import type { ArchivePort } from './ports.js';
import { damaged, flag, text } from './rows.js';
import { readIdentity } from './store.js';
import type { StoreIdentity } from './store.js';

/** A staged file is a private copy of text outside the database, such as a skill that is about to be published. */
export interface StageText {
  readonly itemId: string;
  readonly text: string;
}

/** The hook point for staged files. PR 1 has none: the default port reports an empty set. */
export interface StagePort {
  /** Remove every orphan stage file under the path guards. Ok only when no stage file remains. */
  cleanup(p: ProjectRef): ShellResult<void>;
  /** The text of each guarded stage file, with the item that it belongs to. */
  readText(p: ProjectRef): ShellResult<readonly StageText[]>;
}

export const noStages: StagePort = Object.freeze({
  cleanup: () => ok(undefined),
  readText: () => ok([]),
});

/** What the purge and the debt steps need from their caller. */
export interface PurgeEnv {
  readonly archive: Pick<ArchivePort, 'guardPath'>;
  readonly stages: StagePort;
  readonly now: () => number;
  /** The longest busy wait of one store transaction. */
  readonly busyMs: number;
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

const JOURNAL_PATH = join(NAMES.dataDir, NAMES.curationDir, `${STORE_FILE}${NAMES.journalSuffix}`);

/**
 * A purge transaction. It checks the project identity only: an authorized purge runs while the identity
 * is disabled or at another generation. The revision rises with the first change.
 */
export function purgeWrite<T>(
  store: Store, deadline: StoreDeadline, run: (tx: WriteTx, identity: StoreIdentity) => ShellResult<T>,
): ShellResult<T> {
  return withTx(store, { mode: 'write', deadline }, tx => {
    const identity = readIdentity(tx, store);
    return identity.ok ? run(tx, identity.value) : identity;
  });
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
 * Record one text-free purge operation for the item, then remove the item. A promoted item keeps a notice:
 * the skill path and the source ids. The skill file is never touched. An item with only history or graveyard
 * copies records its operation too; a purge that removes nothing rolls back with it.
 */
function noteAndRemoveItem(tx: WriteTx, identity: StoreIdentity, itemId: string, nowMs: number): ShellResult<number> {
  const stored = tx.get('SELECT state FROM items WHERE id = ?', itemId);
  tx.run(`INSERT INTO ops (at_ms, op, item_id, from_state, to_state, revision) VALUES (?, 'purge', ?, ?, NULL, ?)`,
    nowMs, itemId, stored === undefined ? null : text(stored, 'state') ?? null, identity.revision + 1);
  if (stored === undefined) return ok(0);
  let notices = 0;
  if (stored.state === 'promoted') {
    const sessions = sessionsOfItem(tx, itemId);
    if (!sessions.ok) return sessions;
    const slug = text(tx.get('SELECT slug FROM promotion_intents WHERE item_id = ?', itemId) ?? {}, 'slug');
    tx.run(`INSERT INTO notices (kind, item_id, skill_path, source_ids, created_ms) VALUES ('promoted', ?, ?, ?, ?)`,
      itemId, skillPathOf(slug), sourceIdsText(sessions.value), nowMs);
    notices = 1;
  }
  tx.run('DELETE FROM promotion_intents WHERE item_id = ?', itemId);
  tx.run('DELETE FROM items WHERE id = ?', itemId);
  return ok(notices);
}

function removeCopies(
  tx: WriteTx, table: 'history' | 'graveyard', sources: 'history_sources' | 'graveyard_sources',
  sessions: readonly SessionId[], itemIds: readonly string[],
): ShellResult<number> {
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
  for (const id of ids) removed += tx.run(`DELETE FROM ${table} WHERE id = ?`, Number(id)).changes;
  return ok(removed);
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
 * batches of the sessions. Purge debt is set in the same transaction. The caller holds the writer transaction.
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
    tx.run('DELETE FROM outbox WHERE item_id = ?', id);
    tx.run('DELETE FROM signal_keys WHERE item_id = ?', id);
  }
  const history = removeCopies(tx, 'history', 'history_sources', scope.sessions, ids.value);
  if (!history.ok) return history;
  const graveyard = removeCopies(tx, 'graveyard', 'graveyard_sources', scope.sessions, ids.value);
  if (!graveyard.ok) return graveyard;
  for (const session of scope.sessions) {
    tx.run('DELETE FROM outbox WHERE session_id = ?', session);
    tx.run('DELETE FROM signal_keys WHERE session_id = ?', session);
    tx.run('DELETE FROM signals WHERE session_id = ?', session);
    tx.run('DELETE FROM session_scan WHERE session_id = ?', session);
    tx.run('DELETE FROM parked_batches WHERE session_id = ?', session);
  }
  if (options.token !== undefined) {
    const cleared = clearPending(tx, options.token, new Set(scope.sessions));
    if (!cleared.ok) return cleared;
  }
  tx.run('UPDATE identity SET debt = 1 WHERE id = 1');
  return ok(Object.freeze({ items, history: history.value, graveyard: graveyard.value, notices }));
}

/**
 * Purge the copies of forgotten sessions in one delete transaction, then settle the purge debt. A reader
 * that holds the store makes the transaction busy: it deletes nothing and returns `LOCK_BUSY`.
 * When the cleanup that follows fails, the data is gone and the result is `CURATION_PURGE_INCOMPLETE`.
 */
export function purgeSessions(
  store: Store, env: PurgeEnv, sessions: readonly SessionId[], options: PurgeOptions = {},
): ShellResult<PurgeReport> {
  const nowMs = env.now();
  const purged = purgeWrite(store, deadlineIn(env.busyMs), (tx, identity) =>
    purgeCopies(tx, identity, { sessions, itemIds: [] }, nowMs, options));
  if (!purged.ok) return purged;
  const settled = settlePurgeDebt(store, env);
  return settled.ok ? purged : settled;
}

/** Explicit item purge: the item and all its copies. It runs when the identity is disabled. */
export function purgeItems(store: Store, env: PurgeEnv, itemIds: readonly unknown[]): ShellResult<PurgeReport> {
  const named: string[] = [];
  for (const value of itemIds) {
    const parsed = parseItemId(value);
    if (!parsed.ok) return parsed;
    named.push(parsed.value);
  }
  if (named.length === 0) return err('BAD_INPUT');
  const nowMs = env.now();
  const purged = purgeWrite(store, deadlineIn(env.busyMs), (tx, identity) => {
    const report = purgeCopies(tx, identity, { sessions: [], itemIds: named }, nowMs);
    if (!report.ok) return report;
    const { items, history, graveyard } = report.value;
    return items + history + graveyard === 0 ? err('NOT_FOUND') : report;
  });
  if (!purged.ok) return purged;
  const settled = settlePurgeDebt(store, env);
  return settled.ok ? purged : settled;
}

function journalGone(store: Store, env: PurgeEnv): ShellResult<boolean> {
  const guarded = env.archive.guardPath(store.project, JOURNAL_PATH, 'write');
  if (!guarded.ok) return guarded;
  const leaf = inspectLeaf(join(store.project.root, JOURNAL_PATH), 'file');
  return leaf.ok ? ok(leaf.value === undefined) : leaf;
}

/**
 * Clear purge debt after the commit, once no `-journal` file remains next to the database and the guarded
 * stage cleanup succeeded. Until then the debt stays and the status is `purge incomplete`. Any caller that
 * meets debt can call it again: it is safe to repeat.
 */
export function settlePurgeDebt(store: Store, env: PurgeEnv): ShellResult<{ readonly settled: boolean }> {
  const deadline = deadlineIn(env.busyMs);
  const state = withTx(store, { mode: 'read', deadline }, tx => readIdentity(tx, store));
  if (!state.ok) return state;
  if (!state.value.purgeDebt) return ok({ settled: false });
  const gone = journalGone(store, env);
  if (!gone.ok || !gone.value) return curationErr('CURATION_PURGE_INCOMPLETE');
  if (!env.stages.cleanup(store.project).ok) return curationErr('CURATION_PURGE_INCOMPLETE');
  const cleared = purgeWrite(store, deadline, tx => {
    tx.run('UPDATE identity SET debt = 0 WHERE id = 1');
    return ok(undefined);
  });
  return cleared.ok ? ok({ settled: true }) : cleared;
}
