import { storePath } from '@internal/archive';
import type { Consent } from '@internal/archive';
import { join } from 'node:path';
import { ERROR_CODES, NAMES, err, ok, parseSessionId } from '@internal/contract';
import type { Citation, ProjectId, SessionId } from '@internal/contract';
import type { SessionRange } from '../core/curator-io.js';
import { CURATION_ERROR_CODES, ambiguousItem, curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import type { ItemCitation, Listing, ParkedView, StateCount } from '../core/report.js';
import {
  ITEM_LOOKS, ITEM_STATES, MAX_ACTIVE, MAX_GRAVEYARD_ROWS, MAX_HISTORY_VERSIONS, MAX_OPS_ROWS, MAX_OUTBOX_ROWS, MAX_SIGNAL_KEYS,
  MAX_SOURCE_SESSIONS, REVIEW_OP_PREFIX, applyLook, applyUserAction, approveCandidate, checkTransition, freeActivePlace, withinCaps,
} from '../core/rules.js';
import type { Approval, ItemCounts, ItemLook, ItemSource, ItemState, LookVerdict, ReplacementCheck, RuleItem } from '../core/rules.js';
import { MAX_CHECK_ITEMS, MAX_EVENT_READS, crossedReviewThreshold } from '../core/schedule.js';
import { ITEM_CODE_LENGTH, ITEM_TYPES, MAX_DELTA_CITATIONS, isItemCode, itemCountsByType, parseItemId } from '../core/schema.js';
import type { ItemFields, ItemId, ItemRef, ItemType } from '../core/schema.js';
import type { PendingText } from '../core/session-entries.js';
import { MAX_ATTEMPT_RANGES_JSON } from './db-schema.js';
import { STORE_FILE, withTx } from './db.js';
import { inspectLeaf } from './fsguard.js';
import { clearKeptRows } from './kept-rows.js';
import { damaged, flag, int, optionalInt, optionalText, text } from './rows.js';
import type { Param, ReadTx, Row, Store, StoreDeadline, StorePorts, WriteTx } from './db.js';

/** The identity row of a store. `revision` rises once for each changing write transaction. */
export interface StoreIdentity {
  readonly project: ProjectId;
  readonly enabled: boolean;
  readonly generation: number;
  readonly revision: number;
  readonly purgeDebt: boolean;
}

/** A stored item: the core rule item plus the stored values that the rules and the commands also read. */
export interface StoredItem extends RuleItem {
  readonly look: ItemLook;
  readonly replaces: ItemId | null;
  readonly revision: number;
  readonly updatedAtMs: number;
  readonly lastUsedAtMs: number | null;
  readonly contradictionSessions: readonly SessionId[];
}

export interface HeaderScan {
  readonly position: number;
  readonly upper: number | null;
}

export interface SessionPosition {
  readonly sessionId: SessionId;
  readonly scanSeq: number;
  readonly deliverSeq: number;
  readonly userEvents: number;
  readonly updatedAtMs: number;
  readonly chars: number;
  readonly oldestMs: number | null;
}

export interface StoreBudgets {
  readonly spawnStampMs: number;
  readonly failureCount: number;
  readonly failureKey: string | null;
  readonly backoffUntilMs: number;
  readonly maintenanceMs: number | null;
  readonly lastReviewMs: number | null;
  readonly reviewDue: boolean;
  readonly sideRuns: number;
  readonly reviewClockMs: number | null;
  readonly reviewNew: number;
}

/** What a reader sees of the live claim. The owner token never leaves the claim functions. */
export interface ClaimInfo {
  readonly generation: number;
  readonly pid: number;
  readonly claimedMs: number;
  readonly heartbeatMs: number;
}

export interface StoreSnapshot {
  readonly identity: StoreIdentity;
  readonly pendingPurge: boolean;
  readonly counts: ItemCounts;
  readonly items: readonly StoredItem[];
  readonly cursors: ReadonlyMap<string, number>;
  readonly header: HeaderScan;
  readonly sessions: readonly SessionPosition[];
  readonly budgets: StoreBudgets;
  readonly claim: ClaimInfo | null;
}

export interface SnapshotOptions {
  readonly deadline: StoreDeadline;
  /** The item states to load. The default is the states that hold work: candidate, active and deprecated. */
  readonly states?: readonly ItemState[];
  /**
   * The sessions whose scan and delivery positions the snapshot carries, at most `MAX_SNAPSHOT_SESSIONS`.
   * The default is none. A session without a stored position is left out. The store keeps one position row
   * for each live session, so the snapshot reads these rows by key and never the whole table.
   */
  readonly sessions?: readonly SessionId[];
}

/** The current fields of one active item. It carries no history. */
export interface IndexItem {
  readonly id: ItemId;
  readonly type: ItemType;
  readonly title: string;
  readonly line: string;
  readonly body: string;
  readonly why: string;
  readonly pinned: boolean;
  readonly lastUsedAtMs: number | null;
  readonly activeSinceMs: number | null;
}

/** A snapshot never truncates: a store or a request beyond these bounds is refused with a limit code. */
export const MAX_SNAPSHOT_ITEMS = 500;
export const MAX_SNAPSHOT_SESSIONS = 5_000;
export const MAX_SNAPSHOT_CURSORS = 64;

const DEFAULT_STATES: readonly ItemState[] = Object.freeze(['candidate', 'active', 'deprecated'] as const);

function sessionOf(value: unknown): SessionId | undefined {
  const parsed = parseSessionId(value);
  return parsed.ok ? parsed.value : undefined;
}

/** Read the identity row. A store of another project is refused here, in every transaction that uses it. */
export function readIdentity(tx: ReadTx, store: Store): ShellResult<StoreIdentity> {
  const row = tx.get('SELECT * FROM identity WHERE id = 1');
  if (row === undefined || row.project !== store.project.projectId) return damaged();
  const enabled = flag(row, 'enabled');
  const purgeDebt = flag(row, 'debt');
  const generation = int(row, 'generation');
  const revision = int(row, 'store_revision' in row ? 'store_revision' : 'revision');
  if (enabled === undefined || purgeDebt === undefined || generation === undefined || revision === undefined) {
    return damaged();
  }
  return ok(Object.freeze({ project: store.project.projectId, enabled, generation, revision, purgeDebt }));
}

export function hasPendingPurge(tx: ReadTx): boolean {
  return tx.get('SELECT 1 AS pending FROM pending_purges LIMIT 1') !== undefined;
}

export function readCounts(tx: ReadTx): ShellResult<ItemCounts> {
  const active = itemCountsByType();
  let candidates = 0;
  for (const row of tx.all(`SELECT type, state, count(*) AS n FROM items
    WHERE state IN ('active', 'candidate') GROUP BY type, state`)) {
    const type = ITEM_TYPES.find(known => known === row.type);
    const n = int(row, 'n');
    if (n === undefined || type === undefined) return damaged();
    if (row.state === 'candidate') candidates += n;
    else active[type] += n;
  }
  return ok(Object.freeze({ active: Object.freeze(active), candidates }));
}

function replacementOf(row: Row): ItemId | null | undefined {
  if (!('replaces' in row) || row.replaces === null) return null;
  const parsed = parseItemId(row.replaces);
  return parsed.ok ? parsed.value : undefined;
}

function parseItem(row: Row, sources: readonly ItemSource[], contradictions: readonly SessionId[]): StoredItem | undefined {
  const id = parseItemId(row.id);
  const type = ITEM_TYPES.find(known => known === row.type);
  const state = ITEM_STATES.find(known => known === row.state);
  const title = text(row, 'title');
  const line = text(row, 'line');
  const body = text(row, 'body');
  const why = text(row, 'why');
  const pinned = flag(row, 'pinned');
  const revision = int(row, 'revision');
  const createdAtMs = int(row, 'created_ms');
  const activeSinceMs = optionalInt(row, 'active_since_ms');
  const lastUsedAtMs = optionalInt(row, 'last_used_ms');
  const updatedAtMs = int(row, 'updated_ms');
  const look = ITEM_LOOKS.find(value => value === ('look' in row ? row.look : 'none'));
  const replaces = replacementOf(row);
  if (look === undefined || replaces === undefined || !id.ok || type === undefined || state === undefined || title === undefined || line === undefined ||
    body === undefined || why === undefined || pinned === undefined || revision === undefined ||
    createdAtMs === undefined || activeSinceMs === undefined || lastUsedAtMs === undefined || updatedAtMs === undefined) {
    return undefined;
  }
  return Object.freeze({
    id: id.value, state, fields: Object.freeze({ type, title, line, body, why }), pinned, createdAtMs, activeSinceMs,
    sources: Object.freeze(sources), revision, updatedAtMs, lastUsedAtMs,
    look, replaces, contradictionSessions: Object.freeze(contradictions),
  });
}

function groupSources(rows: readonly Row[]): ShellResult<ReadonlyMap<string, readonly ItemSource[]>> {
  const groups = new Map<string, ItemSource[]>();
  for (const row of rows) {
    const item = text(row, 'item_id');
    const sessionId = sessionOf(row.session_id);
    const gone = flag(row, 'gone');
    if (item === undefined || sessionId === undefined || gone === undefined) return damaged();
    groups.set(item, [...(groups.get(item) ?? []), Object.freeze({ sessionId, gone })]);
  }
  return ok(groups);
}

function groupSessions(rows: readonly Row[]): ShellResult<ReadonlyMap<string, readonly SessionId[]>> {
  const groups = new Map<string, SessionId[]>();
  for (const row of rows) {
    const item = text(row, 'item_id');
    const sessionId = sessionOf(row.session_id);
    if (item === undefined || sessionId === undefined) return damaged();
    groups.set(item, [...(groups.get(item) ?? []), sessionId]);
  }
  return ok(groups);
}

/**
 * Load items that match a condition on the alias `i`. The condition is fixed text with value markers,
 * so no value is ever placed in the SQL. The result is bounded: more rows than the bound refuse the read.
 */
export function loadItems(tx: ReadTx, condition: string, params: readonly Param[]): ShellResult<readonly StoredItem[]> {
  const rows = tx.all(`SELECT i.* FROM items i WHERE ${condition} ORDER BY i.id LIMIT ?`, ...params, MAX_SNAPSHOT_ITEMS + 1);
  if (rows.length > MAX_SNAPSHOT_ITEMS) return curationErr('CURATION_LIMIT');
  const sources = groupSources(tx.all(`SELECT s.item_id, s.session_id, max(s.gone) AS gone
    FROM item_sources s JOIN items i ON i.id = s.item_id WHERE ${condition}
    GROUP BY s.item_id, s.session_id ORDER BY s.item_id, s.session_id`, ...params));
  if (!sources.ok) return sources;
  const contradictions = groupSessions(tx.all(`SELECT g.item_id, g.session_id
    FROM signals g JOIN items i ON i.id = g.item_id WHERE g.kind = 'contradicted' AND ${condition}
    ORDER BY g.item_id, g.session_id`, ...params));
  if (!contradictions.ok) return contradictions;
  const items: StoredItem[] = [];
  for (const row of rows) {
    const key = text(row, 'id') ?? '';
    const item = parseItem(row, sources.value.get(key) ?? [], contradictions.value.get(key) ?? []);
    if (item === undefined) return damaged();
    items.push(item);
  }
  return ok(Object.freeze(items));
}

function readCursors(tx: ReadTx): ShellResult<ReadonlyMap<string, number>> {
  const rows = tx.all(`SELECT name, position FROM cursors ORDER BY name LIMIT ${MAX_SNAPSHOT_CURSORS + 1}`);
  if (rows.length > MAX_SNAPSHOT_CURSORS) return curationErr('CURATION_LIMIT');
  const cursors = new Map<string, number>();
  for (const row of rows) {
    const name = text(row, 'name');
    const position = int(row, 'position');
    if (name === undefined || position === undefined) return damaged();
    cursors.set(name, position);
  }
  return ok(cursors);
}

function readHeader(tx: ReadTx): ShellResult<HeaderScan> {
  const row = tx.get('SELECT position, upper FROM header_scan WHERE id = 1');
  const position = row === undefined ? undefined : int(row, 'position');
  const upper = row === undefined ? undefined : optionalInt(row, 'upper');
  return position === undefined || upper === undefined ? damaged() : ok(Object.freeze({ position, upper }));
}

/** The position rows of the named sessions, by key and in session order. A session with no row is left out. */
function readSessions(tx: ReadTx, named: readonly SessionId[]): ShellResult<readonly SessionPosition[]> {
  if (named.length > MAX_SNAPSHOT_SESSIONS) return curationErr('CURATION_LIMIT');
  const rows: Row[] = [];
  for (const id of [...new Set(named)].sort()) {
    const row = tx.get(`SELECT * FROM session_scan
      WHERE session_id = ?`, id);
    if (row !== undefined) rows.push(row);
  }
  const sessions: SessionPosition[] = [];
  for (const row of rows) {
    const sessionId = sessionOf(row.session_id);
    const scanSeq = int(row, 'scan_seq');
    const deliverSeq = int(row, 'deliver_seq');
    const userEvents = int(row, 'user_events');
    const updatedAtMs = int(row, 'updated_ms');
    const chars = 'chars' in row ? int(row, 'chars') : 0;
    const oldestMs = 'oldest_ms' in row ? optionalInt(row, 'oldest_ms') : null;
    if (chars === undefined || oldestMs === undefined || sessionId === undefined || scanSeq === undefined || deliverSeq === undefined || userEvents === undefined ||
      updatedAtMs === undefined) {
      return damaged();
    }
    sessions.push(Object.freeze({ sessionId, scanSeq, deliverSeq, userEvents, updatedAtMs, chars, oldestMs }));
  }
  return ok(Object.freeze(sessions));
}

export function readBudgets(tx: ReadTx): ShellResult<StoreBudgets> {
  const row = tx.get(`SELECT * FROM budgets WHERE id = 1`);
  if (row === undefined) return damaged();
  const spawnStampMs = int(row, 'spawn_stamp_ms');
  const failureCount = int(row, 'failure_count');
  const failureKey = optionalText(row, 'failure_key');
  const backoffUntilMs = int(row, 'backoff_until_ms');
  const maintenanceMs = optionalInt(row, 'maintenance_ms');
  const lastReviewMs = optionalInt(row, 'last_review_ms');
  const reviewDue = flag(row, 'review_due');
  const sideRuns = 'side_runs' in row ? int(row, 'side_runs') : 0;
  const reviewClockMs = 'review_clock_ms' in row ? optionalInt(row, 'review_clock_ms') : lastReviewMs;
  const reviewNew = 'review_new' in row ? int(row, 'review_new') : 0;
  if (sideRuns === undefined || reviewClockMs === undefined || reviewNew === undefined || spawnStampMs === undefined || failureCount === undefined || failureKey === undefined ||
    backoffUntilMs === undefined || maintenanceMs === undefined || lastReviewMs === undefined || reviewDue === undefined) {
    return damaged();
  }
  return ok(Object.freeze({
    spawnStampMs, failureCount, failureKey, backoffUntilMs, maintenanceMs, lastReviewMs, reviewDue, sideRuns, reviewClockMs, reviewNew,
  }));
}

const ATTEMPT_MODES = ['extract', 'check', 'review'] as const;
export type AttemptMode = typeof ATTEMPT_MODES[number];
const MAX_ATTEMPT_KEY = 128;

/** The user positions let a spent extract pass only the part of each range that still waits. */
export type ChargedRange = Pick<SessionRange, 'sessionId' | 'fromSeq' | 'toSeq'> & { readonly userSeqs: readonly number[] };

interface Attempt {
  readonly count: number;
  readonly updatedMs: number;
  readonly ranges?: readonly ChargedRange[];
}

function validAttemptKey(mode: AttemptMode, key: string): boolean {
  return ATTEMPT_MODES.includes(mode) && key.length > 0 && key.length <= MAX_ATTEMPT_KEY && !key.includes('\0');
}

function isNonnegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function attemptUserSeqs(value: unknown, fromSeq: number, toSeq: number): readonly number[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_ATTEMPT_RANGES_JSON / 2) return undefined;
  const seqs: number[] = [];
  let previous = fromSeq - 1;
  for (const seq of value as readonly unknown[]) {
    if (!isNonnegativeInt(seq) || seq <= previous || seq > toSeq) return undefined;
    previous = seq;
    seqs.push(seq);
  }
  return seqs;
}

function attemptRanges(value: unknown): readonly ChargedRange[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_EVENT_READS) return undefined;
  const ranges: ChargedRange[] = [];
  const seen = new Set<SessionId>();
  for (const range of value as readonly unknown[]) {
    if (typeof range !== 'object' || range === null || Object.keys(range).length !== 4 ||
      !('sessionId' in range && 'fromSeq' in range && 'toSeq' in range && 'userSeqs' in range)) return undefined;
    const { sessionId, fromSeq, toSeq } = range;
    const id = parseSessionId(sessionId);
    if (!id.ok || seen.has(id.value) || !isNonnegativeInt(fromSeq) || !isNonnegativeInt(toSeq) || fromSeq > toSeq) return undefined;
    const userSeqs = attemptUserSeqs(range.userSeqs, fromSeq, toSeq);
    if (userSeqs === undefined) return undefined;
    seen.add(id.value);
    ranges.push({ sessionId: id.value, fromSeq, toSeq, userSeqs });
  }
  return ranges;
}

function readAttemptRanges(json: string): readonly ChargedRange[] | undefined {
  if (json.length > MAX_ATTEMPT_RANGES_JSON) return undefined;
  try {
    return attemptRanges(JSON.parse(json));
  } catch {
    return undefined;
  }
}

function writeAttemptRanges(mode: AttemptMode, ranges: readonly ChargedRange[] | undefined): ShellResult<string | null> {
  if (mode !== 'extract') return ranges === undefined ? ok(null) : err('BAD_INPUT');
  const valid = attemptRanges(ranges);
  if (valid === undefined) return err('BAD_INPUT');
  const json = JSON.stringify(valid);
  return json.length <= MAX_ATTEMPT_RANGES_JSON ? ok(json) : err('BAD_INPUT');
}

export function readAttempt(tx: ReadTx, mode: AttemptMode, key: string): ShellResult<Attempt | null> {
  if (!validAttemptKey(mode, key)) return err('BAD_INPUT');
  const row = tx.get('SELECT count, updated_ms, ranges FROM attempts WHERE mode = ? AND key = ?', mode, key);
  if (row === undefined) return ok(null);
  const count = int(row, 'count');
  const updatedMs = int(row, 'updated_ms');
  if (count === undefined || count < 1 || updatedMs === undefined) return damaged();
  if (mode !== 'extract') return row.ranges === null ? ok(Object.freeze({ count, updatedMs })) : damaged();
  const ranges = typeof row.ranges === 'string' ? readAttemptRanges(row.ranges) : undefined;
  return ranges === undefined ? damaged() : ok(Object.freeze({ count, updatedMs, ranges }));
}

export function addAttempt(
  tx: WriteTx, mode: AttemptMode, key: string, nowMs: number, ranges?: readonly ChargedRange[],
): ShellResult<void> {
  if (!validAttemptKey(mode, key) || !Number.isSafeInteger(nowMs) || nowMs < 0) return err('BAD_INPUT');
  const json = writeAttemptRanges(mode, ranges);
  if (!json.ok) return json;
  tx.run(`INSERT INTO attempts (mode, key, count, updated_ms, ranges) VALUES (?, ?, 1, ?, ?)
    ON CONFLICT (mode, key) DO UPDATE SET count = attempts.count + 1, updated_ms = excluded.updated_ms,
      ranges = excluded.ranges`, mode, key, nowMs, json.value);
  return ok(undefined);
}

export function takeBackAttempt(
  tx: WriteTx, mode: AttemptMode, key: string, nowMs: number, previousRanges?: readonly ChargedRange[],
): ShellResult<void> {
  if (!validAttemptKey(mode, key) || !Number.isSafeInteger(nowMs) || nowMs < 0) return err('BAD_INPUT');
  if (tx.run('DELETE FROM attempts WHERE mode = ? AND key = ? AND count = 1', mode, key).changes !== 0) return ok(undefined);
  const json = writeAttemptRanges(mode, previousRanges);
  if (!json.ok) return json;
  tx.run('UPDATE attempts SET count = count - 1, updated_ms = ?, ranges = ? WHERE mode = ? AND key = ?',
    nowMs, json.value, mode, key);
  return ok(undefined);
}

export function deleteAttempt(tx: WriteTx, mode: AttemptMode, key: string): ShellResult<void> {
  if (!validAttemptKey(mode, key)) return err('BAD_INPUT');
  tx.run('DELETE FROM attempts WHERE mode = ? AND key = ?', mode, key);
  return ok(undefined);
}

export function readClaim(tx: ReadTx): ShellResult<ClaimInfo | null> {
  const row = tx.get('SELECT generation, pid, claimed_ms, heartbeat_ms FROM claims WHERE id = 1');
  if (row === undefined) return ok(null);
  const generation = int(row, 'generation');
  const pid = int(row, 'pid');
  const claimedMs = int(row, 'claimed_ms');
  const heartbeatMs = int(row, 'heartbeat_ms');
  if (generation === undefined || pid === undefined || claimedMs === undefined || heartbeatMs === undefined) {
    return damaged();
  }
  return ok(Object.freeze({ generation, pid, claimedMs, heartbeatMs }));
}

function placeholders(values: readonly unknown[]): string {
  return values.map(() => '?').join(', ');
}

/**
 * Read the state that the rules need in one deferred read transaction. The result is immutable.
 * A store of another project is refused. A disabled identity is readable: the caller decides.
 */
export function readSnapshot(store: Store, options: SnapshotOptions): ShellResult<StoreSnapshot> {
  const states = options.states ?? DEFAULT_STATES;
  return withTx(store, { mode: 'read', deadline: options.deadline }, tx => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    const counts = readCounts(tx);
    if (!counts.ok) return counts;
    const items = states.length === 0 ? ok<readonly StoredItem[]>(Object.freeze([])) : loadItems(tx, `i.state IN (${placeholders(states)})`, states);
    if (!items.ok) return items;
    const cursors = readCursors(tx);
    if (!cursors.ok) return cursors;
    const header = readHeader(tx);
    if (!header.ok) return header;
    const sessions = readSessions(tx, options.sessions ?? []);
    if (!sessions.ok) return sessions;
    const budgets = readBudgets(tx);
    if (!budgets.ok) return budgets;
    const claim = readClaim(tx);
    if (!claim.ok) return claim;
    return ok(Object.freeze({
      identity: identity.value, pendingPurge: hasPendingPurge(tx), counts: counts.value,
      items: items.value, cursors: cursors.value, header: header.value, sessions: sessions.value, budgets: budgets.value,
      claim: claim.value,
    }));
  });
}

function parseIndexItem(row: Row): IndexItem | undefined {
  const id = parseItemId(row.id);
  const type = ITEM_TYPES.find(known => known === row.type);
  const title = text(row, 'title');
  const line = text(row, 'line');
  const body = text(row, 'body');
  const why = text(row, 'why');
  const pinned = flag(row, 'pinned');
  const lastUsedAtMs = optionalInt(row, 'last_used_ms');
  const activeSinceMs = optionalInt(row, 'active_since_ms');
  if (!id.ok || type === undefined || title === undefined || line === undefined || body === undefined || why === undefined ||
    pinned === undefined || lastUsedAtMs === undefined || activeSinceMs === undefined) {
    return undefined;
  }
  return Object.freeze({ id: id.value, type, title, line, body, why, pinned, lastUsedAtMs, activeSinceMs });
}

/** The active items, ranked, with the fields of the notes index. The caller holds the read transaction. */
export function readActiveItems(tx: ReadTx): ShellResult<readonly IndexItem[]> {
  const items: IndexItem[] = [];
  for (const row of tx.all(`SELECT id, type, title, line, body, why, pinned, last_used_ms, active_since_ms FROM items
    WHERE state = 'active'
    ORDER BY CASE type WHEN ? THEN 0 WHEN ? THEN 1 WHEN ? THEN 2 WHEN ? THEN 3 END,
      pinned DESC, coalesce(last_used_ms, active_since_ms, created_ms) DESC, id LIMIT ?`, ...ITEM_TYPES, MAX_ACTIVE)) {
    const item = parseIndexItem(row);
    if (item === undefined) return damaged();
    items.push(item);
  }
  return ok(Object.freeze(items));
}

/**
 * The narrow read of an index: active items only, ranked, with the fields of one index line.
 * It requires the identity of this project, an enabled store and no pending purge, in the same read
 * transaction as the query. Any refusal returns no item.
 */
export function readActiveIndex(store: Store, deadline: StoreDeadline): ShellResult<readonly IndexItem[]> {
  return withTx(store, { mode: 'read', deadline }, tx => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    if (!identity.value.enabled) return err('NOT_ACTIVE');
    if (hasPendingPurge(tx)) return curationErr('CURATION_PURGE_PENDING');
    return readActiveItems(tx);
  });
}

/** Conditions that a write or a dispatch check must meet. The generation is always required. */
export interface WriteGuard {
  /** The install generation that the caller read. A later generation makes the work stale. */
  readonly generation: number;
  /** A worker passes its claim token. The claim must be live for the current generation. */
  readonly claimToken?: string;
  /** A managed worker must still hold the consent it read at startup. */
  readonly consentId?: string;
  /** A worker checks its mode or consent again inside the transaction. */
  readonly isCurrent?: () => boolean;
  /** The store revision that the batch was packed at. Any other revision makes the work stale. */
  readonly storeRevision?: number;
  /** Refuse while a purge is pending. A worker sets it before dispatch and at commit. */
  readonly noPendingPurge?: boolean;
  /** Only an authorized purge path sets it. All other writes need an enabled identity. */
  readonly allowDisabled?: boolean;
}

export type ItemPut = {
  readonly kind: 'put';
  readonly item: RuleItem;
  readonly look?: ItemLook;
  readonly replaces?: ItemId | null;
  /** The live source links that a patch carries into a new note. */
  readonly copySourcesFrom?: ItemId;
  /** The citations that link this item to its source sessions. Each one must name a session of the item. */
  readonly evidence?: readonly Citation[];
};
export type ItemBury = { readonly kind: 'bury'; readonly itemId: ItemId; readonly reason: string };
export type ItemWrite = ItemPut | ItemBury;

export interface SignalWrite {
  readonly itemId: ItemId;
  readonly sessionId: SessionId;
  readonly kind: 'applied' | 'contradicted';
  readonly citation: string | null;
  readonly note: string;
}

/** An operation record holds identifiers and metadata only. It has no field for text or citations. */
export interface OpRecord {
  readonly op: string;
  readonly itemId?: ItemId;
  readonly fromState?: ItemState;
  readonly toState?: ItemState;
}

export interface SessionMove {
  readonly sessionId: SessionId;
  readonly scanSeq: number;
  readonly deliverSeq: number;
  readonly userEvents: number;
  readonly chars?: number;
  readonly oldestMs?: number | null;
}

export interface CursorMoves {
  readonly named?: readonly { readonly name: string; readonly position: number }[];
  readonly header?: { readonly position: number; readonly upper?: number | null };
  readonly sessions?: readonly SessionMove[];
}

export interface BudgetPatch {
  readonly failureCount?: number;
  readonly failureKey?: string | null;
  readonly backoffUntilMs?: number;
  readonly maintenanceMs?: number | null;
  readonly lastReviewMs?: number | null;
  readonly reviewDue?: boolean;
  readonly sideRuns?: number;
  readonly reviewClockMs?: number | null;
  readonly reviewNew?: number;
}

export interface ParkedBatch {
  readonly sessionId: SessionId;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly code: string;
}

export interface CommitPlan {
  readonly nowMs: number;
  readonly guard: WriteGuard;
  readonly items?: readonly ItemWrite[];
  readonly signals?: readonly SignalWrite[];
  readonly ops?: readonly OpRecord[];
  readonly cursors?: CursorMoves;
  readonly budget?: BudgetPatch;
  readonly parked?: readonly ParkedBatch[];
  /**
   * Sessions that the archive removed by retention. Their positions, parked ranges and signal keys go in the
   * transaction of the plan, after the cursor moves. A removed session never returns, so no batch repeats.
   * At most 200.
   */
  readonly expiredSessions?: readonly SessionId[];
  /** Why the lessons wait after this try, or `null` to remove that reason. Absent: it stays. */
  readonly runnerWait?: string | null;
  /** Outbox rows that the caller sent (`acknowledge`) or tried to send (`attempted`). At most 20 of each. */
  readonly outbox?: { readonly acknowledge?: readonly number[]; readonly attempted?: readonly number[] };
}

export interface CommitReceipt {
  /** The store revision after the commit. It equals the revision before when the plan changed nothing. */
  readonly revision: number;
  readonly changed: boolean;
}

export type UserMutation = 'pin' | 'unpin' | 'retire' | 'accept' | 'restore' | 'promote';

export interface UserMutationRequest {
  readonly mutation: UserMutation;
  readonly itemId: ItemId;
  readonly nowMs: number;
  readonly generation: number;
  /** When set, an item at any other revision is stale. A promotion sets it to the revision that it published. */
  readonly expectedRevision?: number;
  readonly replacementAge?: ReplacementAge;
}

type UserMutationTarget = Omit<UserMutationRequest, 'itemId'> & {
  readonly itemId: ItemRef;
  readonly expectedItemId?: ItemId;
};

export interface ReplacementAge {
  readonly revision: number;
  readonly older: boolean;
}

export interface MutationOutcome {

  readonly item: RuleItem;
  readonly changed: boolean;
  readonly revision: number;
}

export interface OutboxRow {
  readonly id: number;
  readonly kind: 'item_applied' | 'item_contradicted';
  readonly itemId: ItemId;
  readonly sessionId: SessionId;
  readonly citation: string | null;
  readonly note: string;
  readonly createdMs: number;
  readonly attempts: number;
}

export interface ReviewState {
  readonly lastReviewMs: number | null;
  readonly reviewDue: boolean;
}

export interface ReviewUpdate {
  readonly generation: number;
  readonly nowMs: number;
  readonly lastReviewMs?: number | null;
  readonly reviewDue?: boolean;
}

const MAX_PLAN_ITEMS = 500;
const MAX_PLAN_SIGNALS = 200;
const MAX_PLAN_OPS = 200;
/** A scan can pass each session of one list, so a plan moves as many positions as a list holds. */
const MAX_PLAN_SESSIONS = 1_000;
const MAX_PLAN_EXPIRED = 200;
const MAX_PLAN_PARKED = 20;
/** A run sends at most 20 outbox rows, so a plan names at most 20 rows to acknowledge and 20 to count. */
const MAX_OUTBOX_BATCH = 20;
const OP_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const CURSOR_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const FEEDBACK_KIND = { applied: 'item_applied', contradicted: 'item_contradicted' } as const;

const CONSENT_KEY = 'archive_consent_id';

function savedConsent(tx: ReadTx): unknown {
  return tx.get('SELECT value FROM config WHERE key = ?', CONSENT_KEY)?.value;
}

const stale = () => curationErr('CURATION_STALE');
const schema = () => curationErr('CURATION_SCHEMA');

function totalChanges(tx: ReadTx): number {
  return Number(tx.get('SELECT total_changes() AS n')?.n);
}

function checkGuard(tx: ReadTx, store: Store, guard: WriteGuard): ShellResult<StoreIdentity> {
  const identity = readIdentity(tx, store);
  if (!identity.ok) return identity;
  const state = identity.value;
  if (!state.enabled && guard.allowDisabled !== true) return err('NOT_ACTIVE');
  if (state.generation !== guard.generation) return stale();
  if (guard.claimToken !== undefined) {
    const claim = tx.get('SELECT token, generation FROM claims WHERE id = 1');
    if (claim?.token !== guard.claimToken || claim.generation !== state.generation) return stale();
  }
  if (guard.noPendingPurge === true && hasPendingPurge(tx)) return curationErr('CURATION_PURGE_PENDING');
  if (guard.storeRevision !== undefined && state.revision !== guard.storeRevision) return stale();
  if (guard.consentId !== undefined && savedConsent(tx) !== guard.consentId) return stale();
  if (guard.isCurrent?.() === false) return stale();
  return identity;
}

/** Remove pending notes from an earlier yes in the same transaction that records the new yes. */
export function syncFeedbackConsent(store: Store, consent: Consent, deadline: StoreDeadline): ShellResult<void> {
  return withTx(store, { mode: 'write', deadline }, tx => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    if (consent.id === null || !consent.isCurrent()) return stale();
    if (savedConsent(tx) === consent.id) return ok(undefined);
    tx.run('DELETE FROM outbox');
    tx.run('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      CONSENT_KEY, consent.id);
    return ok(undefined);
  });
}

/**
 * Check a guard in a deferred read transaction. A worker calls it before a model dispatch. The commit
 * runs the same checks, so a result that is stale at dispatch time or at commit time is refused alike.
 */
export function verifyGuard(store: Store, guard: WriteGuard, deadline: StoreDeadline): ShellResult<StoreIdentity> {
  return withTx(store, { mode: 'read', deadline }, tx => checkGuard(tx, store, guard));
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

function journalGone(store: Store, ports: StorePorts): ShellResult<boolean> {
  const guarded = ports.archive.guardPath(store.project, JOURNAL_PATH, 'write');
  if (!guarded.ok) return guarded;
  const leaf = inspectLeaf(storePath(store.project, JOURNAL_PATH), 'file');
  return leaf.ok ? ok(leaf.value === undefined) : leaf;
}

/**
 * Clear purge debt after the commit, once no `-journal` file remains next to the database and the guarded
 * stage cleanup succeeded. Until then the debt stays and the status is `purge incomplete`. Any caller that
 * meets debt can call it again: it is safe to repeat. The ports default to the ones that the store keeps.
 */
export function settleDebt(
  store: Store, deadline: StoreDeadline, ports: StorePorts = store,
): ShellResult<{ readonly settled: boolean }> {
  const state = withTx(store, { mode: 'read', deadline }, tx => readIdentity(tx, store));
  if (!state.ok) return state;
  if (!state.value.purgeDebt) return ok({ settled: false });
  const gone = journalGone(store, ports);
  if (!gone.ok || !gone.value) return curationErr('CURATION_PURGE_INCOMPLETE');
  if (!ports.stages.cleanup(store.project).ok) return curationErr('CURATION_PURGE_INCOMPLETE');
  const cleared = purgeWrite(store, deadline, tx => {
    tx.run('UPDATE identity SET debt = 0 WHERE id = 1');
    return ok(undefined);
  });
  return cleared.ok ? ok({ settled: true }) : cleared;
}

export interface GuardedWriteOptions {
  readonly deadline: StoreDeadline;
  readonly guard: WriteGuard;
  /** `keep` is for claim and spawn bookkeeping only. Every other write raises the store revision. */
  readonly revision?: 'raise' | 'keep';
}

/**
 * The writer lock. `BEGIN IMMEDIATE` makes one writer at a time: forget, uninstall, promotion recovery and
 * every item mutation wait for each other here. The guard (project, enabled state, generation, claim,
 * purge and revision) is checked inside the same transaction, before `run`. A long operation, such as
 * promotion, runs its short guarded steps through this function and keeps no other lock.
 */
export function guardedWrite<T>(
  store: Store, options: GuardedWriteOptions, run: (tx: WriteTx, identity: StoreIdentity) => ShellResult<T>,
): ShellResult<T> {
  // A writer that meets purge debt retries the journal check and the stage cleanup before it proceeds.
  // A failed settle keeps the debt and the writer goes on. The settle runs before BEGIN, never inside it.
  if (store.mode === 'write') settleDebt(store, options.deadline);
  return withTx(store, { mode: 'write', deadline: options.deadline, revision: options.revision ?? 'raise' }, tx => {
    const checked = checkGuard(tx, store, options.guard);
    return checked.ok ? run(tx, checked.value) : checked;
  });
}

function validatePlan(plan: CommitPlan): ShellResult<void> {
  if (!Number.isSafeInteger(plan.nowMs) || plan.nowMs < 0) return schema();
  const bounds: readonly (readonly [number | undefined, number])[] = [
    [plan.items?.length, MAX_PLAN_ITEMS], [plan.signals?.length, MAX_PLAN_SIGNALS], [plan.ops?.length, MAX_PLAN_OPS],
    [plan.cursors?.sessions?.length, MAX_PLAN_SESSIONS], [plan.expiredSessions?.length, MAX_PLAN_EXPIRED],
    [plan.cursors?.named?.length, MAX_SNAPSHOT_CURSORS],
    [plan.parked?.length, MAX_PLAN_PARKED], [plan.outbox?.acknowledge?.length, MAX_OUTBOX_BATCH],
    [plan.outbox?.attempted?.length, MAX_OUTBOX_BATCH],
  ];
  if (bounds.some(([size, bound]) => size !== undefined && size > bound)) return curationErr('CURATION_LIMIT');
  if ((plan.ops ?? []).some(({ op }) => !OP_NAME.test(op))) return schema();
  if ((plan.cursors?.named ?? []).some(({ name }) => !CURSOR_NAME.test(name))) return schema();
  return ok(undefined);
}

function saveHistory(tx: WriteTx, id: ItemId, nowMs: number): ShellResult<void> {
  const saved = tx.get(`INSERT INTO history (item_id, version, type, title, line, body, why, saved_ms)
    SELECT id, (SELECT coalesce(max(version), 0) + 1 FROM history WHERE item_id = ?), type, title, line, body, why, ?
    FROM items WHERE id = ? RETURNING id`, id, nowMs, id);
  const historyId = saved === undefined ? undefined : int(saved, 'id');
  if (historyId === undefined) return damaged();
  tx.run(`INSERT INTO history_sources (history_id, session_id, seq, gone)
    SELECT ?, session_id, seq, gone FROM item_sources WHERE item_id = ?`, historyId, id);
  tx.run(`DELETE FROM history WHERE item_id = ?
    AND id NOT IN (SELECT id FROM history WHERE item_id = ? ORDER BY version DESC LIMIT ?)`, id, id, MAX_HISTORY_VERSIONS);
  return ok(undefined);
}

/** Add the evidence links and set each source flag. Every source session of the item keeps at least one link. */
function linkSources(tx: WriteTx, item: RuleItem, evidence: readonly Citation[]): ShellResult<boolean> {
  let changed = false;
  for (const { sessionId, seq } of evidence) {
    const added = tx.run('INSERT OR IGNORE INTO item_sources (item_id, session_id, seq, gone) VALUES (?, ?, ?, 0)',
      item.id, sessionId, seq).changes;
    changed = changed || added > 0;
  }
  for (const { sessionId, gone } of item.sources) {
    const flagged = gone ? 1 : 0;
    const updated = tx.run('UPDATE item_sources SET gone = ? WHERE item_id = ? AND session_id = ? AND gone != ?',
      flagged, item.id, sessionId, flagged).changes;
    changed = changed || updated > 0;
    if (tx.get('SELECT 1 AS linked FROM item_sources WHERE item_id = ? AND session_id = ? LIMIT 1',
      item.id, sessionId) === undefined) {
      return schema();
    }
  }
  const total = int(tx.get('SELECT count(DISTINCT session_id) AS n FROM item_sources WHERE item_id = ?', item.id) ?? {}, 'n');
  if (total === undefined) return damaged();
  return total > MAX_SOURCE_SESSIONS ? curationErr('CURATION_LIMIT') : ok(changed);
}

function insertItem(tx: WriteTx, item: RuleItem, look: ItemLook, replaces: ItemId | null, nowMs: number): void {
  const { type, title, line, body, why } = item.fields;
  tx.run(`INSERT INTO items (id, type, state, title, line, body, why, pinned, revision, created_ms, active_since_ms,
    updated_ms, look, replaces) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
  item.id, type, item.state, title, line, body, why, item.pinned ? 1 : 0, item.createdAtMs, item.activeSinceMs, nowMs, look, replaces);
}

function putItem(tx: WriteTx, write: ItemPut, nowMs: number): ShellResult<boolean> {
  const { item, copySourcesFrom } = write;
  const look = write.look ?? item.look;
  const replaces = write.replaces === undefined ? item.replaces : write.replaces;
  const evidence = write.evidence ?? [];
  if (item.sources.length > MAX_SOURCE_SESSIONS || evidence.length > MAX_DELTA_CITATIONS) {
    return curationErr('CURATION_LIMIT');
  }
  const sessions = new Set(item.sources.map(source => source.sessionId));
  if (evidence.some(({ sessionId }) => !sessions.has(sessionId))) return schema();
  const stored = tx.get('SELECT type, state, title, line, body, why, pinned, active_since_ms, look, replaces FROM items WHERE id = ?', item.id);
  if (stored === undefined) {
    if (copySourcesFrom !== undefined && (item.state !== 'candidate' || copySourcesFrom !== replaces ||
      tx.get("SELECT 1 AS found FROM items WHERE id = ? AND state = 'active'", copySourcesFrom) === undefined)) return schema();
    insertItem(tx, item, look ?? 'none', replaces ?? null, nowMs);
    if (copySourcesFrom !== undefined) {
      tx.run(`INSERT INTO item_sources (item_id, session_id, seq, gone)
        SELECT ?, session_id, seq, gone FROM item_sources WHERE item_id = ?`, item.id, copySourcesFrom);
    }
    const linked = linkSources(tx, item, evidence);
    return linked.ok ? ok(item.state === 'active') : linked;
  }
  if (copySourcesFrom !== undefined) return schema();
  const from = ITEM_STATES.find(state => state === stored.state);
  if (from === undefined) return damaged();
  if (from !== item.state) {
    const allowed = checkTransition(from, item.state);
    if (!allowed.ok) return allowed;
  }
  const { type, title, line, body, why } = item.fields;
  const fieldsChanged = stored.type !== type || stored.title !== title || stored.line !== line ||
    stored.body !== body || stored.why !== why;
  if (fieldsChanged) {
    const saved = saveHistory(tx, item.id, nowMs);
    if (!saved.ok) return saved;
  }
  const linked = linkSources(tx, item, evidence);
  if (!linked.ok) return linked;
  const itemChanged = fieldsChanged || from !== item.state || (stored.pinned === 1) !== item.pinned ||
    stored.active_since_ms !== item.activeSinceMs || (look !== undefined && look !== stored.look) ||
    (replaces !== undefined && replaces !== stored.replaces);
  if (itemChanged || linked.value) {
    tx.run(`UPDATE items SET type = ?, state = ?, title = ?, line = ?, body = ?, why = ?, pinned = ?,
      active_since_ms = ?, revision = revision + 1, updated_ms = ?, look = coalesce(?, look),
      replaces = CASE WHEN ? THEN ? ELSE replaces END,
      review_member = CASE WHEN ? THEN 0 ELSE review_member END WHERE id = ?`,
    type, item.state, title, line, body, why, item.pinned ? 1 : 0, item.activeSinceMs, nowMs, look ?? null,
    replaces === undefined ? 0 : 1, replaces ?? null, item.state !== 'active' || item.pinned ? 1 : 0, item.id);
  }
  return ok(from !== 'active' && item.state === 'active');
}

function buryItem(tx: WriteTx, write: ItemBury, nowMs: number): ShellResult<void> {
  const stored = tx.get('SELECT state, pinned FROM items WHERE id = ?', write.itemId);
  if (stored === undefined) return err('NOT_FOUND');
  if (stored.state === 'promoted') return curationErr('CURATION_TRANSITION');
  if (stored.pinned === 1) return curationErr('CURATION_PINNED');
  const buried = tx.get(`INSERT INTO graveyard (item_id, type, title, line, body, why, reason, removed_ms, replaces)
    SELECT id, type, title, line, body, why, ?, ?, replaces FROM items WHERE id = ? RETURNING id`, write.reason, nowMs, write.itemId);
  const graveId = buried === undefined ? undefined : int(buried, 'id');
  if (graveId === undefined) return damaged();
  tx.run(`INSERT INTO graveyard_sources (graveyard_id, session_id, seq, gone)
    SELECT ?, session_id, seq, gone FROM item_sources WHERE item_id = ?`, graveId, write.itemId);
  tx.run('DELETE FROM items WHERE id = ?', write.itemId);
  return ok(undefined);
}

/** Keep the newest graves. Drop history and clear kept rows for notes with no live or grave copy. */
function pruneGraveyard(tx: WriteTx, nowMs: number): ShellResult<void> {
  const dropped = tx.all(`DELETE FROM graveyard WHERE id IN (
    SELECT id FROM graveyard ORDER BY removed_ms DESC, id DESC LIMIT ? OFFSET ?
  ) RETURNING item_id`, MAX_PLAN_ITEMS + 1, MAX_GRAVEYARD_ROWS);
  if (dropped.length > MAX_PLAN_ITEMS) return curationErr('CURATION_LIMIT');
  const ids = new Set<ItemId>();
  for (const row of dropped) {
    const id = parseItemId(row.item_id);
    if (!id.ok) return damaged();
    ids.add(id.value);
  }
  for (const id of ids) {
    tx.run(`DELETE FROM history WHERE item_id = ? AND NOT EXISTS (SELECT 1 FROM items WHERE id = ?)
      AND NOT EXISTS (SELECT 1 FROM graveyard WHERE item_id = ?)`, id, id, id);
    clearKeptRows(tx, id, nowMs);
  }
  return ok(undefined);
}

export function clearReviewClockIfEmpty(tx: WriteTx): void {
  tx.run(`UPDATE budgets SET review_clock_ms = NULL, review_new = 0, review_due = 0 WHERE id = 1
    AND (review_clock_ms IS NOT NULL OR review_new > 0 OR review_due = 1)
    AND NOT EXISTS (SELECT 1 FROM items WHERE state = 'active')`);
}

function applyItems(tx: WriteTx, plan: CommitPlan): ShellResult<void> {
  const writes = plan.items ?? [];
  if (writes.length === 0) return ok(undefined);
  const before = readCounts(tx);
  if (!before.ok) return before;
  let newActive = 0;
  for (const write of writes) {
    const done = write.kind === 'put' ? putItem(tx, write, plan.nowMs) : buryItem(tx, write, plan.nowMs);
    if (!done.ok) return done;
    if (done.value === true) newActive += 1;
  }
  tx.run(`UPDATE items SET replaces = NULL, look = 'wait', revision = revision + 1, updated_ms = ?
    WHERE state = 'candidate' AND replaces IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM items AS old WHERE old.id = items.replaces AND old.state = 'active')`, plan.nowMs);
  // Check the caps against the rows in this transaction.
  const counts = readCounts(tx);
  if (!counts.ok) return counts;
  if (!withinCaps(counts.value)) return curationErr('CURATION_LIMIT');
  if (ITEM_TYPES.some(type => counts.value.active[type] > 0)) {
    const crossed = crossedReviewThreshold(before.value, counts.value);
    tx.run(`UPDATE budgets SET review_clock_ms = coalesce(review_clock_ms, ?), review_new = review_new + ?,
      review_due = max(review_due, ?) WHERE id = 1 AND (review_clock_ms IS NULL OR ? > 0 OR ? = 1)`,
    plan.nowMs, newActive, crossed ? 1 : 0, newActive, crossed ? 1 : 0);
  } else {
    clearReviewClockIfEmpty(tx);
  }
  return ok(undefined);
}

function applyFeedback(tx: WriteTx, plan: CommitPlan): ShellResult<void> {
  const signals = plan.signals ?? [];
  for (const id of plan.outbox?.acknowledge ?? []) tx.run('DELETE FROM outbox WHERE id = ?', id);
  for (const id of plan.outbox?.attempted ?? []) tx.run('UPDATE outbox SET attempts = attempts + 1 WHERE id = ?', id);
  for (const signal of signals) {
    const kind = FEEDBACK_KIND[signal.kind];
    // The durable key stays after the outbox row is acknowledged, so one signal never queues twice.
    const fresh = tx.run('INSERT OR IGNORE INTO signal_keys (item_id, session_id, kind, created_ms) VALUES (?, ?, ?, ?)',
      signal.itemId, signal.sessionId, kind, plan.nowMs).changes;
    if (fresh === 0) continue;
    tx.run('INSERT OR REPLACE INTO signals (item_id, session_id, kind, at_ms) VALUES (?, ?, ?, ?)',
      signal.itemId, signal.sessionId, signal.kind, plan.nowMs);
    if (signal.kind === 'applied') {
      tx.run('UPDATE items SET last_used_ms = max(coalesce(last_used_ms, 0), ?) WHERE id = ?', plan.nowMs, signal.itemId);
    }
    tx.run(`INSERT INTO outbox (kind, item_id, session_id, citation, note, created_ms) VALUES (?, ?, ?, ?, ?, ?)`,
      kind, signal.itemId, signal.sessionId, signal.citation, signal.note, plan.nowMs);
  }
  if (signals.length === 0) return ok(undefined);
  // Keep the newest keys. The keys of this plan are the newest, and a plan holds far fewer signals than the cap.
  // The key has no row id, so rows of the same time go by key order. A scalar `max` keeps the limit from going negative.
  tx.run(`DELETE FROM signal_keys WHERE (item_id, session_id, kind) IN (
    SELECT item_id, session_id, kind FROM signal_keys ORDER BY created_ms, item_id, session_id, kind
    LIMIT max(0, (SELECT count(*) FROM signal_keys) - ?))`, MAX_SIGNAL_KEYS);
  const queued = int(tx.get('SELECT count(*) AS n FROM outbox') ?? {}, 'n');
  if (queued === undefined) return damaged();
  return queued > MAX_OUTBOX_ROWS ? curationErr('CURATION_OUTBOX_FULL') : ok(undefined);
}

function applyCursors(tx: WriteTx, plan: CommitPlan): ShellResult<void> {
  const { named = [], header, sessions = [] } = plan.cursors ?? {};
  for (const { name, position } of named) {
    const row = tx.get('SELECT position FROM cursors WHERE name = ?', name);
    const stored = row === undefined ? null : int(row, 'position');
    if (stored === undefined) return damaged();
    if (stored !== null && position < stored) return curationErr('CURATION_CURSOR');
    if (stored !== position) {
      tx.run('INSERT INTO cursors (name, position) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET position = excluded.position',
        name, position);
    }
  }
  if (header !== undefined) {
    const stored = readHeader(tx);
    if (!stored.ok) return stored;
    const upper = header.upper === undefined ? stored.value.upper : header.upper;
    if (header.position < stored.value.position ||
      (upper !== null && stored.value.upper !== null && upper < stored.value.upper)) {
      return curationErr('CURATION_CURSOR');
    }
    if (header.position !== stored.value.position || upper !== stored.value.upper) {
      tx.run('UPDATE header_scan SET position = ?, upper = ? WHERE id = 1', header.position, upper);
    }
  }
  for (const move of sessions) {
    const row = tx.get('SELECT scan_seq, deliver_seq, user_events, chars, oldest_ms FROM session_scan WHERE session_id = ?', move.sessionId);
    const scanSeq = row === undefined ? null : int(row, 'scan_seq');
    const deliverSeq = row === undefined ? null : int(row, 'deliver_seq');
    const userEvents = row === undefined ? null : int(row, 'user_events');
    if (scanSeq === undefined || deliverSeq === undefined || userEvents === undefined) return damaged();
    if ((scanSeq !== null && move.scanSeq < scanSeq) || (deliverSeq !== null && move.deliverSeq < deliverSeq)) {
      return curationErr('CURATION_CURSOR');
    }
    const storedChars = row === undefined ? 0 : int(row, 'chars');
    const storedOldest = row === undefined ? null : optionalInt(row, 'oldest_ms');
    if (storedChars === undefined || storedOldest === undefined) return damaged();
    const chars = move.chars ?? storedChars;
    const oldestMs = move.oldestMs === undefined ? storedOldest : move.oldestMs;
    if (scanSeq === move.scanSeq && deliverSeq === move.deliverSeq && userEvents === move.userEvents &&
      chars === storedChars && oldestMs === storedOldest) continue;
    tx.run(`INSERT INTO session_scan (session_id, scan_seq, deliver_seq, user_events, updated_ms, chars, oldest_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (session_id) DO UPDATE SET scan_seq = excluded.scan_seq,
      deliver_seq = excluded.deliver_seq, user_events = excluded.user_events, updated_ms = excluded.updated_ms,
      chars = excluded.chars, oldest_ms = excluded.oldest_ms`,
    move.sessionId, move.scanSeq, move.deliverSeq, move.userEvents, plan.nowMs, chars, oldestMs);
  }
  return ok(undefined);
}

const RUNNER_WAIT_KEY = 'curator_runner_wait';

/** Keep the code of the last try that failed because of the environment of the runner, or remove it. */
export function setRunnerWait(tx: WriteTx, code: string | null): void {
  if (code !== null) tx.run('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)', RUNNER_WAIT_KEY, code);
  else tx.run('DELETE FROM config WHERE key = ?', RUNNER_WAIT_KEY);
}

/** The kept code, or null when there is none. A value that is not a known code counts as none. */
export function readRunnerWait(tx: ReadTx): string | null {
  const value = tx.get('SELECT value FROM config WHERE key = ?', RUNNER_WAIT_KEY)?.['value'];
  const known: readonly string[] = [...ERROR_CODES, ...CURATION_ERROR_CODES];
  return typeof value === 'string' && known.includes(value) ? value : null;
}

function applyExpired(tx: WriteTx, plan: CommitPlan): void {
  const sessions = plan.expiredSessions ?? [];
  if (sessions.length === 0) return;
  // The statement text is fixed apart from its value markers. One scan of each table serves every session.
  for (const table of ['session_scan', 'parked_batches', 'signal_keys']) {
    tx.run(`DELETE FROM ${table} WHERE session_id IN (${placeholders(sessions)})`, ...sessions);
  }
}

function applyBudget(tx: WriteTx, plan: CommitPlan): void {
  const patch = plan.budget;
  if (patch !== undefined) {
    // Each column keeps its value unless the patch names it. The statement is fixed text with value markers.
    const has = (value: unknown) => (value === undefined ? 0 : 1);
    tx.run(`UPDATE budgets SET
      failure_count = CASE WHEN ? THEN ? ELSE failure_count END,
      failure_key = CASE WHEN ? THEN ? ELSE failure_key END,
      backoff_until_ms = CASE WHEN ? THEN ? ELSE backoff_until_ms END,
      maintenance_ms = CASE WHEN ? THEN ? ELSE maintenance_ms END,
      last_review_ms = CASE WHEN ? THEN ? ELSE last_review_ms END,
      review_due = CASE WHEN ? THEN ? ELSE review_due END,
      side_runs = CASE WHEN ? THEN ? ELSE side_runs END,
      review_clock_ms = CASE WHEN ? THEN ? ELSE review_clock_ms END,
      review_new = CASE WHEN ? THEN ? ELSE review_new END WHERE id = 1`,
    has(patch.failureCount), patch.failureCount ?? null, has(patch.failureKey), patch.failureKey ?? null,
    has(patch.backoffUntilMs), patch.backoffUntilMs ?? null, has(patch.maintenanceMs), patch.maintenanceMs ?? null,
    has(patch.lastReviewMs), patch.lastReviewMs ?? null, has(patch.reviewDue), patch.reviewDue === true ? 1 : 0,
    has(patch.sideRuns), patch.sideRuns ?? null, has(patch.reviewClockMs), patch.reviewClockMs ?? null,
    has(patch.reviewNew), patch.reviewNew ?? null);
  }
  for (const { sessionId, fromSeq, toSeq, code } of plan.parked ?? []) {
    tx.run('INSERT INTO parked_batches (session_id, from_seq, to_seq, code, parked_ms) VALUES (?, ?, ?, ?, ?)',
      sessionId, fromSeq, toSeq, code, plan.nowMs);
  }
}

/** The one writer of operation rows. A row holds identifiers and states only, never text. */
export function writeOp(
  tx: WriteTx, nowMs: number, revision: number,
  record: {
    readonly op: string;
    readonly itemId?: string | undefined;
    readonly fromState?: string | undefined;
    readonly toState?: string | undefined;
  },
): void {
  const { op, itemId, fromState, toState } = record;
  tx.run('INSERT INTO ops (at_ms, op, item_id, from_state, to_state, revision) VALUES (?, ?, ?, ?, ?, ?)',
    nowMs, op, itemId ?? null, fromState ?? null, toState ?? null, revision);
  // Keep the newest rows. The offset row is the newest row that goes; a table within the cap has no such row.
  tx.run('DELETE FROM ops WHERE id <= (SELECT id FROM ops ORDER BY id DESC LIMIT 1 OFFSET ?)', MAX_OPS_ROWS);
}

function applyOps(tx: WriteTx, plan: CommitPlan, revision: number): void {
  for (const record of plan.ops ?? []) writeOp(tx, plan.nowMs, revision, record);
}

/** The body of the planner. The caller holds the writer transaction and has passed the guard. */
function applyPlan(tx: WriteTx, identity: StoreIdentity, plan: CommitPlan): ShellResult<CommitReceipt> {
  const before = totalChanges(tx);
  for (const step of [applyItems, applyFeedback, applyCursors]) {
    const done = step(tx, plan);
    if (!done.ok) return done;
  }
  applyExpired(tx, plan);
  applyBudget(tx, plan);
  if (plan.runnerWait !== undefined) setRunnerWait(tx, plan.runnerWait);
  applyOps(tx, plan, identity.revision + 1);
  if (plan.items?.some(write => write.kind === 'bury')) {
    const pruned = pruneGraveyard(tx, plan.nowMs);
    if (!pruned.ok) return pruned;
  }
  const changed = totalChanges(tx) > before;
  return ok({ revision: changed ? identity.revision + 1 : identity.revision, changed });
}

/**
 * The one commit planner. It applies a validated plan in one writer transaction, all or nothing: item
 * writes with source links, history and graveyard, signals and outbox rows, cursor moves, budgets, parked
 * batches and text-free operation records. The guard is checked first. A stale guard returns a stale
 * code (`CURATION_STALE` or `CURATION_PURGE_PENDING`), which the worker never counts as a batch failure.
 */
export function commitPlan(store: Store, plan: CommitPlan, deadline: StoreDeadline): ShellResult<CommitReceipt> {
  const valid = validatePlan(plan);
  if (!valid.ok) return valid;
  return guardedWrite(store, { deadline, guard: plan.guard }, (tx, identity) => applyPlan(tx, identity, plan));
}

/**
 * The planner for work that must read the rows that it changes. `build` runs inside the writer transaction,
 * after the guard, so its reads and the plan that it returns see the same rows. The plan applies as one.
 * The guard of the options is the guard of the plan.
 */
export function commitBuiltPlan(
  store: Store, options: GuardedWriteOptions, build: (tx: WriteTx) => ShellResult<CommitPlan>,
): ShellResult<CommitReceipt> {
  return guardedWrite(store, options, (tx, identity) => {
    const plan = build(tx);
    if (!plan.ok) return plan;
    const valid = validatePlan(plan.value);
    return valid.ok ? applyPlan(tx, identity, plan.value) : valid;
  });
}

function replacementCheck(
  tx: ReadTx, identity: StoreIdentity, item: StoredItem, age?: ReplacementAge,
): ShellResult<ReplacementCheck> {
  if (age !== undefined && age.revision !== identity.revision) return stale();
  if (item.replaces === null) return ok({ original: null, older: undefined });
  const loaded = loadItems(tx, 'i.id = ?', [item.replaces]);
  if (!loaded.ok) return loaded;
  return ok({ original: loaded.value[0] ?? null, older: age?.older });
}

function approvalWrites({ item, deprecated, reason }: Approval): readonly ItemWrite[] {
  if (reason !== undefined) return [{ kind: 'bury', itemId: item.id, reason }];
  const next = { kind: 'put', item } as const;
  return [...(deprecated ?? []).map(previous => ({ kind: 'put', item: previous } as const)), next];
}

export interface LookChange {
  readonly itemId: ItemId;
  readonly verdict: LookVerdict;
  readonly replacementAge?: ReplacementAge;
}

interface LookStamp {
  readonly nowMs: number;
  readonly guard: WriteGuard;
}

export interface LookCommit extends LookStamp, LookChange {}

interface LookBatchCommit extends LookStamp {
  readonly changes: readonly LookChange[];
  /** A successful model reply clears the paid try of each note it saw. */
  readonly answered?: true;
}

function applyLookIn(
  tx: WriteTx, identity: StoreIdentity, stamp: LookStamp, { itemId, verdict, replacementAge }: LookChange,
): ShellResult<CommitReceipt> {
  const loaded = loadItems(tx, 'i.id = ?', [itemId]);
  if (!loaded.ok) return loaded;
  const [item] = loaded.value;
  if (item === undefined) return err('NOT_FOUND');
  const counts = readCounts(tx);
  if (!counts.ok) return counts;
  const replacement = replacementCheck(tx, identity, item, replacementAge);
  if (!replacement.ok) return replacement;
  const result = applyLook(item, verdict, counts.value, stamp.nowMs, replacement.value);
  if (!result.ok) return result;
  return applyPlan(tx, identity, { ...stamp, items: approvalWrites(result.value),
    ops: [{ op: `look-${verdict.kind}`, itemId, fromState: item.state, toState: result.value.item.state }] });
}

/** Commit all verdicts with the exact notes and counts in one guarded transaction. */
export function commitLook(store: Store, request: LookCommit | LookBatchCommit, deadline: StoreDeadline): ShellResult<CommitReceipt> {
  const { guard, nowMs } = request;
  const changes = 'changes' in request ? request.changes : [request];
  if (changes.length > MAX_CHECK_ITEMS || new Set(changes.map(({ itemId }) => itemId)).size !== changes.length) return schema();
  return guardedWrite(store, { deadline, guard }, (tx, identity) => {
    const before = totalChanges(tx);
    for (const change of changes) {
      const applied = applyLookIn(tx, identity, { nowMs, guard }, change);
      if (!applied.ok) return applied;
      if ('answered' in request) {
        const cleared = deleteAttempt(tx, 'check', change.itemId);
        if (!cleared.ok) return cleared;
      }
    }
    if ('answered' in request) {
      const reset = applyPlan(tx, identity, { nowMs, guard, runnerWait: null,
        budget: { failureCount: 0, failureKey: null, backoffUntilMs: 0 } });
      if (!reset.ok) return reset;
    }
    const changed = totalChanges(tx) > before;
    return ok({ revision: changed ? identity.revision + 1 : identity.revision, changed });
  });
}

function acceptIn(
  tx: ReadTx, identity: StoreIdentity, item: StoredItem, counts: ItemCounts, request: UserMutationRequest,
): ShellResult<Approval> {
  const replacement = replacementCheck(tx, identity, item, request.replacementAge);
  return replacement.ok ? approveCandidate(item, counts, request.nowMs, replacement.value) : replacement;
}

function plainMutation(
  tx: ReadTx, item: StoredItem, counts: ItemCounts, request: UserMutationRequest,
): ShellResult<Approval> {
  if (request.mutation === 'restore' && (item.state === 'deprecated' || item.state === 'retired')) {
    return restoreChain(tx, item, counts, request.nowMs);
  }
  const changed = changeFor(tx, item, request, counts);
  return changed.ok ? ok({ item: changed.value }) : changed;
}

/** The rule fields of a stored item, without the stored extras. */
function ruleItemOf(item: RuleItem): RuleItem {
  const { id, state, fields, pinned, createdAtMs, activeSinceMs, sources, look, replaces } = item;
  return { id, state, fields, pinned, createdAtMs, activeSinceMs, sources,
    ...(look === undefined ? {} : { look }), ...(replaces === undefined ? {} : { replaces }) };
}

function fieldsOf(row: Row): ShellResult<ItemFields> {
  const type = ITEM_TYPES.find(known => known === row.type);
  const title = text(row, 'title');
  const line = text(row, 'line');
  const body = text(row, 'body');
  const why = text(row, 'why');
  if (type === undefined || title === undefined || line === undefined || body === undefined || why === undefined) {
    return damaged();
  }
  return ok(Object.freeze({ type, title, line, body, why }));
}

function sameFields(a: ItemFields, b: ItemFields): boolean {
  return a.type === b.type && a.title === b.title && a.line === b.line && a.body === b.body && a.why === b.why;
}

/** The fields that the last change of an item replaced: its newest history version. */
function lastHistoryFields(tx: ReadTx, itemId: ItemId): ShellResult<ItemFields | undefined> {
  const row = tx.get('SELECT type, title, line, body, why FROM history WHERE item_id = ? ORDER BY version DESC LIMIT 1', itemId);
  return row === undefined ? ok(undefined) : fieldsOf(row);
}

/**
 * Restore the last history version of an active item or candidate. The current text goes into history.
 * An item without history cannot restore its text.
 */
function restoreLive(tx: ReadTx, item: StoredItem): ShellResult<RuleItem> {
  if (item.state !== 'candidate' && item.state !== 'active') return curationErr('CURATION_TRANSITION');
  const fields = lastHistoryFields(tx, item.id);
  if (!fields.ok) return fields;
  if (fields.value === undefined) return curationErr('CURATION_TRANSITION');
  const restored = { ...item, fields: fields.value };
  if (item.state === 'active') return ok({ ...restored, look: 'kept' });
  return ok({ ...restored, look: item.look === 'none' ? 'none' : 'ready' });
}

function changeFor(tx: ReadTx, item: StoredItem, request: UserMutationRequest, counts: ItemCounts): ShellResult<RuleItem> {
  const { mutation, nowMs } = request;
  if (mutation === 'pin' || mutation === 'unpin') {
    if (item.state === 'retired' || item.state === 'promoted') return curationErr('CURATION_TRANSITION');
    const pinned = mutation === 'pin';
    const look = pinned && item.state !== 'candidate' ? 'kept' : item.look;
    return ok({ ...item, pinned, look });
  }
  return mutation === 'restore' ? restoreLive(tx, item) : applyUserAction(item, mutation, counts, nowMs);
}

const MAX_REPLACEMENT_CHAIN = 100;

/** Traverse the live items and their newest buried copies in both directions. */
function restoreChain(tx: ReadTx, item: RuleItem, counts: ItemCounts, nowMs: number): ShellResult<Approval> {
  const chain = tx.all(`WITH RECURSIVE nodes(id, replaces) AS (
    SELECT id, replaces FROM items
    UNION ALL
    SELECT g.item_id, g.replaces FROM graveyard AS g
      WHERE NOT EXISTS (SELECT 1 FROM items WHERE id = g.item_id)
      AND g.id = (SELECT id FROM graveyard WHERE item_id = g.item_id ORDER BY removed_ms DESC, id DESC LIMIT 1)
  ), links(a, b) AS (
    SELECT child.id, parent.id FROM nodes AS child JOIN nodes AS parent ON parent.id = child.replaces
    UNION ALL
    SELECT parent.id, child.id FROM nodes AS child JOIN nodes AS parent ON parent.id = child.replaces
  ), chain(id) AS (
    SELECT ? UNION SELECT b FROM links JOIN chain ON a = chain.id LIMIT ?
  ) SELECT id FROM chain`, item.id, MAX_REPLACEMENT_CHAIN + 1);
  if (chain.length > MAX_REPLACEMENT_CHAIN) return curationErr('CURATION_LIMIT');
  const ids: ItemId[] = [];
  for (const row of chain) {
    const id = parseItemId(row.id);
    if (!id.ok) return damaged();
    ids.push(id.value);
  }
  const active = loadItems(tx, `i.state = 'active' AND i.id IN (${placeholders(ids)})`, ids);
  if (!active.ok) return active;
  let room = counts;
  for (const other of active.value) {
    const freed = freeActivePlace(room, other);
    if (!freed.ok) return freed;
    room = freed.value;
  }
  const restored = applyUserAction(item, 'restore', room, nowMs);
  return restored.ok ? ok({ item: restored.value,
    deprecated: active.value.map(other => ({ ...other, state: 'deprecated' as const })) }) : restored;
}

/** A graveyard copy with its source links. */
export interface Buried {
  readonly id: ItemId;
  readonly replaces: ItemId | null;
  readonly graveId: number;
  readonly fields: ItemFields;
  readonly sources: readonly ItemSource[];
  readonly citations: readonly (Citation & { readonly gone: boolean })[];
  readonly reason: string;
  readonly removedAtMs: number;
}

function readGrave(tx: ReadTx, row: Row): ShellResult<Buried> {
  const id = parseItemId(row.item_id);
  const graveId = int(row, 'id');
  const removedAtMs = int(row, 'removed_ms');
  const reason = text(row, 'reason');
  const fields = fieldsOf(row);
  const replaces = replacementOf(row);
  if (!id.ok || graveId === undefined || removedAtMs === undefined || reason === undefined || replaces === undefined) return damaged();
  if (!fields.ok) return fields;
  const links = tx.all('SELECT session_id, seq, gone FROM graveyard_sources WHERE graveyard_id = ? ORDER BY session_id, seq LIMIT ?',
    graveId, MAX_DELTA_CITATIONS + 1);
  if (links.length > MAX_DELTA_CITATIONS) return curationErr('CURATION_LIMIT');
  const bySession = new Map<SessionId, boolean>();
  const citations: Array<Citation & { readonly gone: boolean }> = [];
  for (const link of links) {
    const sessionId = sessionOf(link.session_id);
    const seq = int(link, 'seq');
    const gone = flag(link, 'gone');
    if (sessionId === undefined || seq === undefined || gone === undefined) return damaged();
    bySession.set(sessionId, (bySession.get(sessionId) ?? false) || gone);
    citations.push({ sessionId, seq, gone });
  }
  const sources = [...bySession].map(([sessionId, gone]) => ({ sessionId, gone }));
  return ok({ id: id.value, graveId, fields: fields.value, sources, citations, replaces, removedAtMs, reason });
}

export function readGraves(tx: ReadTx): ShellResult<readonly Buried[]> {
  const rows = tx.all('SELECT * FROM graveyard ORDER BY removed_ms DESC, id DESC LIMIT ?', MAX_GRAVEYARD_ROWS + 1);
  if (rows.length > MAX_GRAVEYARD_ROWS) return curationErr('CURATION_LIMIT');
  const graves: Buried[] = [];
  for (const row of rows) {
    const grave = readGrave(tx, row);
    if (!grave.ok) return grave;
    graves.push(grave.value);
  }
  return ok(graves);
}

export function newestGrave(tx: ReadTx, itemId: ItemId): ShellResult<Buried | undefined> {
  const row = tx.get('SELECT * FROM graveyard WHERE item_id = ? ORDER BY removed_ms DESC, id DESC LIMIT 1', itemId);
  return row === undefined ? ok(undefined) : readGrave(tx, row);
}

/**
 * A restore of an item that has no live row: it comes back from its newest graveyard copy as an active, unpinned
 * item with its source links, under the same caps as any activation. The copy is removed in the same transaction.
 * An id with no graveyard copy is unknown.
 */
function restoreBuried(
  tx: WriteTx, identity: StoreIdentity, request: UserMutationRequest, counts: ItemCounts,
): ShellResult<MutationOutcome> {
  const grave = newestGrave(tx, request.itemId);
  if (!grave.ok) return grave;
  if (grave.value === undefined) return err('NOT_FOUND');
  const { graveId, fields, sources, citations, replaces } = grave.value;
  const evidence = citations.map(({ sessionId, seq }) => ({ sessionId, seq }));
  const buried: RuleItem = {
    id: request.itemId, state: 'retired', fields, pinned: false, createdAtMs: request.nowMs, activeSinceMs: null, sources, replaces,
  };
  const restored = restoreChain(tx, buried, counts, request.nowMs);
  if (!restored.ok) return restored;
  const planned = applyPlan(tx, identity, {
    nowMs: request.nowMs, guard: { generation: request.generation },
    items: [...approvalWrites(restored.value).slice(0, -1), { kind: 'put', item: restored.value.item, evidence }],
    ops: [{ op: request.mutation, itemId: request.itemId, toState: restored.value.item.state }],
  });
  if (!planned.ok) return planned;
  tx.run('DELETE FROM graveyard WHERE id = ?', graveId);
  return ok({ item: restored.value.item, changed: true, revision: planned.value.revision });
}

/** A code must identify one note across live rows and graves. A live row takes precedence over its grave. */
export function resolveItemRef(tx: ReadTx, ref: ItemRef, allowGraves = false): ShellResult<ItemId> {
  if (!isItemCode(ref)) return ok(ref);
  const limit = MAX_SNAPSHOT_ITEMS + MAX_GRAVEYARD_ROWS;
  const rows = tx.all(`SELECT id, line, 0 AS buried FROM items WHERE substr(id, ?) = ?
    UNION ALL
    SELECT g.item_id, g.line, 1 FROM graveyard AS g
    WHERE substr(g.item_id, ?) = ? AND NOT EXISTS (SELECT 1 FROM items WHERE id = g.item_id)
    AND g.id = (SELECT id FROM graveyard WHERE item_id = g.item_id ORDER BY removed_ms DESC, id DESC LIMIT 1)
    ORDER BY 1 LIMIT ?`, -ITEM_CODE_LENGTH, ref, -ITEM_CODE_LENGTH, ref, limit + 1);
  if (rows.length > limit) return curationErr('CURATION_LIMIT');
  const matches: { readonly id: ItemId; readonly line: string; readonly buried: boolean }[] = [];
  for (const row of rows) {
    const id = parseItemId(row.id);
    const line = text(row, 'line');
    const buried = flag(row, 'buried');
    if (!id.ok || line === undefined || buried === undefined) return damaged();
    matches.push({ id: id.value, line, buried });
  }
  if (matches.length > 1) return ambiguousItem(matches.map(({ id, line }) => ({ id, line })));
  const [first] = matches;
  return first === undefined || (first.buried && !allowGraves) ? err('NOT_FOUND') : ok(first.id);
}

/** Recheck the exact note used for work outside the current writer transaction. */
export function confirmItemRef(tx: ReadTx, ref: ItemRef, id: ItemId): ShellResult<void> {
  const resolved = resolveItemRef(tx, ref);
  if (!resolved.ok) return resolved;
  return resolved.value === id ? ok(undefined) : stale();
}

/**
 * The body of a user mutation. The caller holds the writer transaction and has passed the guard. The item is
 * read here, so a mutation never acts on a stale copy. One text-free operation records the change.
 * A pin that already holds, or an unpin of an unpinned item, changes nothing and records nothing.
 */
export function userMutationIn(
  tx: WriteTx, identity: StoreIdentity, target: UserMutationTarget,
): ShellResult<MutationOutcome> {
  const id = resolveItemRef(tx, target.itemId, target.mutation === 'restore');
  if (!id.ok) return id;
  if (target.expectedItemId !== undefined && id.value !== target.expectedItemId) return stale();
  const request: UserMutationRequest = { ...target, itemId: id.value };
  const loaded = loadItems(tx, 'i.id = ?', [request.itemId]);
  if (!loaded.ok) return loaded;
  const current = loaded.value[0];
  const counts = readCounts(tx);
  if (!counts.ok) return counts;
  if (current === undefined) {
    return request.mutation === 'restore' ? restoreBuried(tx, identity, request, counts.value) : err('NOT_FOUND');
  }
  if (request.expectedRevision !== undefined && current.revision !== request.expectedRevision) return stale();
  const changed = request.mutation === 'accept'
    ? acceptIn(tx, identity, current, counts.value, request)
    : plainMutation(tx, current, counts.value, request);
  if (!changed.ok) return changed;
  const next = ruleItemOf(changed.value.item);
  if (next.state === current.state && next.pinned === current.pinned && next.look === current.look &&
    next.replaces === current.replaces && sameFields(next.fields, current.fields)) {
    return ok({ item: next, changed: false, revision: identity.revision });
  }
  const planned = applyPlan(tx, identity, {
    nowMs: request.nowMs, guard: { generation: request.generation }, items: approvalWrites({ ...changed.value, item: next }),
    ops: [{ op: request.mutation, itemId: current.id, fromState: current.state, toState: next.state }],
  });
  return planned.ok ? ok({ item: next, changed: true, revision: planned.value.revision }) : planned;
}

/**
 * A user mutation through the same planner, in its own writer transaction. A promotion is not one of these:
 * it needs the skill folder that only the promotion steps create, so this entry refuses it.
 */
export function applyUserMutation(
  store: Store, request: UserMutationTarget, deadline: StoreDeadline,
): ShellResult<MutationOutcome> {
  if (request.mutation === 'promote') return err('BAD_INPUT');
  const guard: WriteGuard = { generation: request.generation };
  return guardedWrite<MutationOutcome>(store, { deadline, guard }, (tx, identity) => userMutationIn(tx, identity, request));
}

/** The oldest outbox rows, at most 20: the rows that one run may send. */
export function readOutbox(store: Store, deadline: StoreDeadline): ShellResult<readonly OutboxRow[]> {
  return withTx(store, { mode: 'read', deadline }, tx => {
    const rows: OutboxRow[] = [];
    for (const row of tx.all(`SELECT id, kind, item_id, session_id, citation, note, created_ms, attempts
      FROM outbox ORDER BY id LIMIT ?`, MAX_OUTBOX_BATCH)) {
      const id = int(row, 'id');
      const kind = row.kind === 'item_applied' || row.kind === 'item_contradicted' ? row.kind : undefined;
      const itemId = parseItemId(row.item_id);
      const sessionId = sessionOf(row.session_id);
      const citation = optionalText(row, 'citation');
      const note = text(row, 'note');
      const createdMs = int(row, 'created_ms');
      const attempts = int(row, 'attempts');
      if (id === undefined || kind === undefined || !itemId.ok || sessionId === undefined || citation === undefined ||
        note === undefined || createdMs === undefined || attempts === undefined) {
        return damaged();
      }
      rows.push(Object.freeze({ id, kind, itemId: itemId.value, sessionId, citation, note, createdMs, attempts }));
    }
    return ok(Object.freeze(rows));
  });
}

/** The review fields of the budgets table (plan amendment L-1). */
export function readReviewState(store: Store, deadline: StoreDeadline): ShellResult<ReviewState> {
  return withTx(store, { mode: 'read', deadline }, tx => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    const budgets = readBudgets(tx);
    if (!budgets.ok) return budgets;
    return ok(Object.freeze({ lastReviewMs: budgets.value.lastReviewMs, reviewDue: budgets.value.reviewDue }));
  });
}

/** The listings of the status command show at most this many entries. The total counts them all. */
export const MAX_LISTED_NOTICES = 100;
export const MAX_LISTED_PARKED = 20;

/** The notes that can take a second look when they have room. */
export function countReadyLooks(tx: ReadTx, version: Store['version']): ShellResult<number> {
  if (version === 1) return ok(0);
  const row = tx.get("SELECT count(*) AS n FROM items WHERE look = 'ready' AND pinned = 0 AND state IN ('candidate', 'active')");
  const n = row === undefined ? undefined : int(row, 'n');
  return n === undefined ? damaged() : ok(n);
}

/** The number of items for each state and type. It never loads item text. */
export function readStateCounts(tx: ReadTx): ShellResult<readonly StateCount[]> {
  const counts: StateCount[] = [];
  for (const row of tx.all('SELECT state, type, count(*) AS n FROM items GROUP BY state, type ORDER BY state, type')) {
    const state = ITEM_STATES.find(known => known === row.state);
    const type = ITEM_TYPES.find(known => known === row.type);
    const count = int(row, 'n');
    if (state === undefined || type === undefined || count === undefined) return damaged();
    counts.push(Object.freeze({ state, type, count }));
  }
  return ok(Object.freeze(counts));
}

export function countReviewable(tx: ReadTx): ShellResult<number> {
  return countRows(tx, "SELECT count(*) AS n FROM items WHERE state = 'active' AND pinned = 0");
}

/** The source links that retention marked gone, counted once for each item and session. */
export function countGoneSources(tx: ReadTx): ShellResult<number> {
  return countRows(tx, 'SELECT count(*) AS n FROM (SELECT DISTINCT item_id, session_id FROM item_sources WHERE gone = 1)');
}

/** One counting query: fixed text with value markers, one `n` column. */
function countRows(tx: ReadTx, sql: string, ...params: readonly Param[]): ShellResult<number> {
  const total = int(tx.get(sql, ...params) ?? {}, 'n');
  return total === undefined ? damaged() : ok(total);
}

/** The skill paths of the promoted-skill notices, newest first. A notice keeps a path and no item text. */
export function readNotices(tx: ReadTx): ShellResult<Listing<string>> {
  const total = countRows(tx, 'SELECT count(*) AS n FROM notices');
  if (!total.ok) return total;
  const paths: string[] = [];
  for (const row of tx.all(`SELECT skill_path FROM notices WHERE skill_path != '' ORDER BY id DESC LIMIT ?`, MAX_LISTED_NOTICES)) {
    const path = text(row, 'skill_path');
    if (path === undefined) return damaged();
    paths.push(path);
  }
  return ok(Object.freeze({ total: total.value, shown: Object.freeze(paths) }));
}

/** Totals of the text that has not reached a pack. */
export function readWaitingText(tx: ReadTx, version: Store['version']): ShellResult<PendingText> {
  if (version === 1) return ok({ chars: 0, oldestMs: null });
  const row = tx.get('SELECT coalesce(sum(chars), 0) AS chars, min(oldest_ms) AS oldest_ms FROM session_scan');
  if (row === undefined) return damaged();
  const chars = int(row, 'chars');
  const oldestMs = optionalInt(row, 'oldest_ms');
  return chars === undefined || oldestMs === undefined ? damaged() : ok({ chars, oldestMs });
}

/** The parked batches, newest first. */
export function readParked(tx: ReadTx): ShellResult<Listing<ParkedView>> {
  const total = countRows(tx, 'SELECT count(*) AS n FROM parked_batches');
  if (!total.ok) return total;
  const batches: ParkedView[] = [];
  for (const row of tx.all('SELECT session_id, from_seq, to_seq, code FROM parked_batches ORDER BY id DESC LIMIT ?', MAX_LISTED_PARKED)) {
    const sessionId = sessionOf(row.session_id);
    const fromSeq = int(row, 'from_seq');
    const toSeq = int(row, 'to_seq');
    const code = text(row, 'code');
    if (sessionId === undefined || fromSeq === undefined || toSeq === undefined || code === undefined) return damaged();
    batches.push(Object.freeze({ sessionId, fromSeq, toSeq, code }));
  }
  return ok(Object.freeze({ total: total.value, shown: Object.freeze(batches) }));
}

/** The status lists at most this many items of the last review. */
export const MAX_LISTED_REVIEW_ITEMS = 20;

/** The items changed in the last finished round, once each in the order of their first change. */
export function readReviewChanges(
  tx: ReadTx, lastReviewMs: number | null, span: { readonly start: number | null; readonly before: number | null },
): ShellResult<Listing<string>> {
  if (lastReviewMs === null) return ok(Object.freeze({ total: 0, shown: Object.freeze([]) }));
  const filter = `op LIKE ? AND item_id IS NOT NULL AND (? IS NULL OR revision < ?)
    AND ((? IS NULL AND at_ms >= ?) OR revision >= ?)`;
  const args = [`${REVIEW_OP_PREFIX}%`, span.before, span.before, span.start, lastReviewMs, span.start];
  const total = countRows(tx, `SELECT count(*) AS n FROM (SELECT DISTINCT item_id FROM ops WHERE ${filter})`, ...args);
  if (!total.ok) return total;
  const ids: string[] = [];
  for (const row of tx.all(`SELECT item_id FROM ops WHERE ${filter}
    GROUP BY item_id ORDER BY min(id) LIMIT ?`, ...args, MAX_LISTED_REVIEW_ITEMS)) {
    const id = text(row, 'item_id');
    if (id === undefined) return damaged();
    ids.push(id);
  }
  return ok(Object.freeze({ total: total.value, shown: Object.freeze(ids) }));
}

/** The most source links that one show lists. The listing counts the rest. */
export const MAX_LISTED_CITATIONS = 60;

/** The source links of one item in session and event order. A session of the item may have many links. */
export function readCitations(tx: ReadTx, itemId: ItemId): ShellResult<Listing<ItemCitation>> {
  const total = countRows(tx, 'SELECT count(*) AS n FROM item_sources WHERE item_id = ?', itemId);
  if (!total.ok) return total;
  const links: ItemCitation[] = [];
  for (const row of tx.all(`SELECT session_id, seq, gone FROM item_sources WHERE item_id = ?
    ORDER BY session_id, seq LIMIT ?`, itemId, MAX_LISTED_CITATIONS)) {
    const sessionId = sessionOf(row.session_id);
    const seq = int(row, 'seq');
    const gone = flag(row, 'gone');
    if (sessionId === undefined || seq === undefined || gone === undefined) return damaged();
    links.push(Object.freeze({ sessionId, seq, gone }));
  }
  return ok(Object.freeze({ total: total.value, shown: Object.freeze(links) }));
}

export interface ReviewSource {
  readonly sessionId: SessionId;
  readonly seq: number;
  /** True when retention marked the source gone. */
  readonly gone: boolean;
}

/**
 * The source links that a review reads for each named item, at most `perItem` of them. A source link has no time,
 * so the newest are the live links first, then the highest event numbers. At most `MAX_SNAPSHOT_ITEMS` items.
 */
export function readReviewSources(
  store: Store, itemIds: readonly ItemId[], perItem: number, deadline: StoreDeadline,
): ShellResult<ReadonlyMap<ItemId, readonly ReviewSource[]>> {
  if (itemIds.length > MAX_SNAPSHOT_ITEMS) return curationErr('CURATION_LIMIT');
  return withTx(store, { mode: 'read', deadline }, tx => {
    const byItem = new Map<ItemId, ReviewSource[]>();
    for (const id of itemIds) {
      const links: ReviewSource[] = [];
      for (const row of tx.all(`SELECT session_id, seq, gone FROM item_sources WHERE item_id = ?
        ORDER BY gone, seq DESC, session_id DESC LIMIT ?`, id, perItem)) {
        const sessionId = sessionOf(row.session_id);
        const seq = int(row, 'seq');
        const gone = flag(row, 'gone');
        if (sessionId === undefined || seq === undefined || gone === undefined) return damaged();
        links.push(Object.freeze({ sessionId, seq, gone }));
      }
      byItem.set(id, links);
    }
    return ok(byItem);
  });
}

export interface StoredLink {
  readonly sessionId: SessionId;
  readonly seq: number;
  /** 1 for the newest row of its session, 2 for the one before it, and so on. */
  readonly rank: number;
}

/** The most source links of one item that a commit looks at. */
const MAX_JUDGED_LINKS = 200;

/** The live source links of each named item, the newest row of each session first. At most `MAX_SNAPSHOT_ITEMS` items. */
export function readSourceLinks(
  store: Store, itemIds: readonly ItemId[], deadline: StoreDeadline,
): ShellResult<ReadonlyMap<ItemId, readonly StoredLink[]>> {
  return withTx(store, { mode: 'read', deadline }, tx => sourceLinksIn(tx, itemIds));
}

function sourceLinksIn(tx: ReadTx, itemIds: readonly ItemId[]): ShellResult<ReadonlyMap<ItemId, readonly StoredLink[]>> {
  if (itemIds.length > MAX_SNAPSHOT_ITEMS) return curationErr('CURATION_LIMIT');
  const byItem = new Map<ItemId, readonly StoredLink[]>();
  for (const id of itemIds) {
    const links: StoredLink[] = [];
    for (const row of tx.all(`SELECT session_id, seq, row_number() OVER (PARTITION BY session_id ORDER BY seq DESC) AS newer
      FROM item_sources WHERE item_id = ? AND gone = 0 ORDER BY newer, session_id LIMIT ?`, id, MAX_JUDGED_LINKS)) {
      const sessionId = sessionOf(row.session_id);
      const seq = int(row, 'seq');
      const rank = int(row, 'newer');
      if (sessionId === undefined || seq === undefined || rank === undefined) return damaged();
      links.push(Object.freeze({ sessionId, seq, rank }));
    }
    byItem.set(id, links);
  }
  return ok(byItem);
}

export interface ReplacementSources {
  readonly original: StoredItem;
  readonly candidate: StoredItem;
  readonly links: ReadonlyMap<ItemId, readonly StoredLink[]>;
}

export function replacementSourcesIn(tx: ReadTx, id: ItemId): ShellResult<ReplacementSources | null> {
  const current = loadItems(tx, 'i.id = ?', [id]);
  if (!current.ok) return current;
  const [candidate] = current.value;
  if (candidate === undefined || candidate.state !== 'candidate' || candidate.replaces === null) return ok(null);
  const old = loadItems(tx, 'i.id = ?', [candidate.replaces]);
  if (!old.ok) return old;
  const [original] = old.value;
  if (original === undefined || original.state !== 'active' || original.pinned) return ok(null);
  const links = sourceLinksIn(tx, [original.id, candidate.id]);
  return links.ok ? ok({ original, candidate, links: links.value }) : links;
}

/** Set the review time, the due flag or both through the planner. A field that is left out keeps its value. */
export function setReviewState(store: Store, update: ReviewUpdate, deadline: StoreDeadline): ShellResult<CommitReceipt> {
  const budget: BudgetPatch = {
    ...(update.lastReviewMs === undefined ? {} : { lastReviewMs: update.lastReviewMs }),
    ...(update.reviewDue === undefined ? {} : { reviewDue: update.reviewDue }),
  };
  return commitPlan(store, { nowMs: update.nowMs, guard: { generation: update.generation }, budget }, deadline);
}
