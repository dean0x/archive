import { err, ok, parseSessionId } from '@internal/contract';
import type { ProjectId, SessionId } from '@internal/contract';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { ITEM_STATES, MAX_ACTIVE } from '../core/rules.js';
import type { ItemCounts, ItemSource, ItemState, RuleItem } from '../core/rules.js';
import { ITEM_TYPES, parseItemId } from '../core/schema.js';
import type { ItemId, ItemType } from '../core/schema.js';
import { withTx } from './db.js';
import type { Param, ReadTx, Row, Store, StoreDeadline } from './db.js';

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
}

export interface StoreBudgets {
  readonly spawnStampMs: number;
  readonly failureCount: number;
  readonly failureKey: string | null;
  readonly backoffUntilMs: number;
  readonly maintenanceMs: number | null;
  readonly lastReviewMs: number | null;
  readonly reviewDue: boolean;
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
}

/** The fields that the hook loader needs for one active item. It carries no body and no history. */
export interface IndexItem {
  readonly id: ItemId;
  readonly type: ItemType;
  readonly title: string;
  readonly line: string;
  readonly pinned: boolean;
  readonly lastUsedAtMs: number | null;
  readonly activeSinceMs: number | null;
}

/** A snapshot never truncates: a store beyond these bounds is refused with a limit code. */
export const MAX_SNAPSHOT_ITEMS = 500;
export const MAX_SNAPSHOT_SESSIONS = 5_000;
export const MAX_SNAPSHOT_CURSORS = 64;

const DEFAULT_STATES: readonly ItemState[] = Object.freeze(['candidate', 'active', 'deprecated'] as const);

function int(row: Row, key: string): number | undefined {
  const value = row[key];
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

/** `null` is a valid stored value. `undefined` means that the column holds something else. */
function optionalInt(row: Row, key: string): number | null | undefined {
  return row[key] === null ? null : int(row, key);
}

function text(row: Row, key: string): string | undefined {
  const value = row[key];
  return typeof value === 'string' ? value : undefined;
}

function optionalText(row: Row, key: string): string | null | undefined {
  return row[key] === null ? null : text(row, key);
}

function flag(row: Row, key: string): boolean | undefined {
  const value = row[key];
  return value === 0 || value === 1 ? value === 1 : undefined;
}

function sessionOf(value: unknown): SessionId | undefined {
  const parsed = parseSessionId(value);
  return parsed.ok ? parsed.value : undefined;
}

/** A stored value that fails its own parse means that the file is not an intact store of this version. */
const damaged = () => curationErr('CURATION_STORE_FOREIGN');

/** Read the identity row. A store of another project is refused here, in every transaction that uses it. */
export function readIdentity(tx: ReadTx, store: Store): ShellResult<StoreIdentity> {
  const row = tx.get('SELECT project, enabled, generation, revision, debt FROM identity WHERE id = 1');
  if (row === undefined || row.project !== store.project.projectId) return damaged();
  const enabled = flag(row, 'enabled');
  const purgeDebt = flag(row, 'debt');
  const generation = int(row, 'generation');
  const revision = int(row, 'revision');
  if (enabled === undefined || purgeDebt === undefined || generation === undefined || revision === undefined) {
    return damaged();
  }
  return ok(Object.freeze({ project: store.project.projectId, enabled, generation, revision, purgeDebt }));
}

export function hasPendingPurge(tx: ReadTx): boolean {
  return tx.get('SELECT 1 AS pending FROM pending_purges LIMIT 1') !== undefined;
}

function readCounts(tx: ReadTx): ShellResult<ItemCounts> {
  const active: Record<ItemType, number> = { decision: 0, pitfall: 0, lesson: 0 };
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
  if (!id.ok || type === undefined || state === undefined || title === undefined || line === undefined ||
    body === undefined || why === undefined || pinned === undefined || revision === undefined ||
    createdAtMs === undefined || activeSinceMs === undefined || lastUsedAtMs === undefined || updatedAtMs === undefined) {
    return undefined;
  }
  return Object.freeze({
    id: id.value, state, fields: Object.freeze({ type, title, line, body, why }), pinned, createdAtMs, activeSinceMs,
    sources: Object.freeze(sources), revision, updatedAtMs, lastUsedAtMs,
    contradictionSessions: Object.freeze(contradictions),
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

function readSessions(tx: ReadTx): ShellResult<readonly SessionPosition[]> {
  const rows = tx.all(`SELECT session_id, scan_seq, deliver_seq, user_events, updated_ms FROM session_scan
    ORDER BY session_id LIMIT ${MAX_SNAPSHOT_SESSIONS + 1}`);
  if (rows.length > MAX_SNAPSHOT_SESSIONS) return curationErr('CURATION_LIMIT');
  const sessions: SessionPosition[] = [];
  for (const row of rows) {
    const sessionId = sessionOf(row.session_id);
    const scanSeq = int(row, 'scan_seq');
    const deliverSeq = int(row, 'deliver_seq');
    const userEvents = int(row, 'user_events');
    const updatedAtMs = int(row, 'updated_ms');
    if (sessionId === undefined || scanSeq === undefined || deliverSeq === undefined || userEvents === undefined ||
      updatedAtMs === undefined) {
      return damaged();
    }
    sessions.push(Object.freeze({ sessionId, scanSeq, deliverSeq, userEvents, updatedAtMs }));
  }
  return ok(Object.freeze(sessions));
}

export function readBudgets(tx: ReadTx): ShellResult<StoreBudgets> {
  const row = tx.get(`SELECT spawn_stamp_ms, failure_count, failure_key, backoff_until_ms, maintenance_ms,
    last_review_ms, review_due FROM budgets WHERE id = 1`);
  if (row === undefined) return damaged();
  const spawnStampMs = int(row, 'spawn_stamp_ms');
  const failureCount = int(row, 'failure_count');
  const failureKey = optionalText(row, 'failure_key');
  const backoffUntilMs = int(row, 'backoff_until_ms');
  const maintenanceMs = optionalInt(row, 'maintenance_ms');
  const lastReviewMs = optionalInt(row, 'last_review_ms');
  const reviewDue = flag(row, 'review_due');
  if (spawnStampMs === undefined || failureCount === undefined || failureKey === undefined ||
    backoffUntilMs === undefined || maintenanceMs === undefined || lastReviewMs === undefined || reviewDue === undefined) {
    return damaged();
  }
  return ok(Object.freeze({
    spawnStampMs, failureCount, failureKey, backoffUntilMs, maintenanceMs, lastReviewMs, reviewDue,
  }));
}

function readClaim(tx: ReadTx): ShellResult<ClaimInfo | null> {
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

function statePlaceholders(states: readonly ItemState[]): string {
  return states.map(() => '?').join(', ');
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
    const items = states.length === 0 ? ok<readonly StoredItem[]>(Object.freeze([])) : loadItems(tx, `i.state IN (${statePlaceholders(states)})`, states);
    if (!items.ok) return items;
    const cursors = readCursors(tx);
    if (!cursors.ok) return cursors;
    const header = readHeader(tx);
    if (!header.ok) return header;
    const sessions = readSessions(tx);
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
  const pinned = flag(row, 'pinned');
  const lastUsedAtMs = optionalInt(row, 'last_used_ms');
  const activeSinceMs = optionalInt(row, 'active_since_ms');
  if (!id.ok || type === undefined || title === undefined || line === undefined || pinned === undefined ||
    lastUsedAtMs === undefined || activeSinceMs === undefined) {
    return undefined;
  }
  return Object.freeze({ id: id.value, type, title, line, pinned, lastUsedAtMs, activeSinceMs });
}

/**
 * The narrow read of the hook loader: active items only, ranked, with the fields of one index line.
 * It requires the identity of this project, an enabled store and no pending purge, in the same read
 * transaction as the query. Any refusal returns no item.
 */
export function readActiveIndex(store: Store, deadline: StoreDeadline): ShellResult<readonly IndexItem[]> {
  return withTx(store, { mode: 'read', deadline }, tx => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    if (!identity.value.enabled) return err('NOT_ACTIVE');
    if (hasPendingPurge(tx)) return curationErr('CURATION_PURGE_PENDING');
    const items: IndexItem[] = [];
    for (const row of tx.all(`SELECT id, type, title, line, pinned, last_used_ms, active_since_ms FROM items
      WHERE state = 'active'
      ORDER BY pinned DESC, CASE type WHEN 'decision' THEN 0 WHEN 'pitfall' THEN 1 ELSE 2 END,
        coalesce(last_used_ms, active_since_ms, created_ms) DESC, id LIMIT ?`, MAX_ACTIVE)) {
      const item = parseIndexItem(row);
      if (item === undefined) return damaged();
      items.push(item);
    }
    return ok(Object.freeze(items));
  });
}
