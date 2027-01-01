import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { ok, parseSessionId } from '@internal/contract';
import type { Citation, SessionId } from '@internal/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ShellResult } from '../src/core/errors.js';
import { MAX_GRAVEYARD_ROWS, MAX_OPS_ROWS, MAX_SIGNAL_KEYS, applyUserAction } from '../src/core/rules.js';
import type { ItemState, RuleItem } from '../src/core/rules.js';
import { parseItemId } from '../src/core/schema.js';
import type { ItemId, ItemType } from '../src/core/schema.js';
import { closeStore, createStore, deadlineIn, openStore, withTx } from '../src/shell/db.js';
import type { Store, StoreOptions } from '../src/shell/db.js';
import {
  MAX_SNAPSHOT_ITEMS, MAX_SNAPSHOT_SESSIONS, applyUserMutation, commitPlan, readActiveIndex, readOutbox, readReviewSources,
  readReviewChanges, readReviewState, readSnapshot, setReviewState, verifyGuard,
} from '../src/shell/store.js';
import { SLOT_DAY_MS, SPAWN_WINDOW_MS } from '../src/core/schedule.js';
import {
  CLAIM_STALE_MS, advanceSpawnStamp, claimStore, freeSlot, heartbeatClaim, markSlotUsed,
  randomToken, readSpawnGate, releaseClaim,
} from '../src/shell/claims.js';
import type { ClaimRequest } from '../src/shell/claims.js';
import type { CommitPlan, ItemWrite, UserMutation, WriteGuard } from '../src/shell/store.js';
import { OTHER_ID } from '../../../tests/helpers/archive-project.js';
import { recordBusyTimeouts } from './fixtures/busy.js';
import type { BusyCall } from './fixtures/busy.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import type { TestProject } from './fixtures/env.js';

useHomeTrap();

const limit = { remainingMs: () => 2_000 };
const options: StoreOptions = { deadline: limit };
const T0 = 1_700_000_000_000;
const PURGE_TOKEN = 'purge-token-0123456789';

type Env = TestProject & { readonly dbPath: string; readonly store: Store };

const opened: Store[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of opened.splice(0)) closeStore(store);
});

function good<T>(result: ShellResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

function itemId(slug: string): ItemId {
  return good(parseItemId(`${slug}-abc123def456`));
}

function sid(index: number): SessionId {
  return good(parseSessionId(`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`));
}

function setup(): Env {
  const project = createTestProject();
  const store = good(createStore(project.project, options));
  opened.push(store);
  return { ...project, dbPath: join(project.curationDir, 'curation.db'), store };
}

function second(env: Env): Store {
  const store = good(openStore(env.project, options));
  opened.push(store);
  return store;
}

/** A second raw connection that writes seed data and edits the store the way a damaged file would look. */
function raw<T>(env: Env, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(env.dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    return run(db);
  } finally {
    db.close();
  }
}

interface Seed {
  readonly slug: string;
  readonly type?: ItemType;
  readonly state?: ItemState;
  readonly pinned?: boolean;
  readonly createdMs?: number;
  readonly activeSinceMs?: number | null;
  readonly lastUsedMs?: number | null;
  readonly sources?: readonly (readonly [session: number, gone: boolean])[];
  readonly contradicted?: readonly number[];
}

function seed(env: Env, items: readonly Seed[]): void {
  raw(env, db => {
    for (const item of items) {
      const created = item.createdMs ?? T0;
      db.prepare(`INSERT INTO items (id, type, state, title, line, body, why, pinned, created_ms, active_since_ms,
        last_used_ms, updated_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        itemId(item.slug), item.type ?? 'lesson', item.state ?? 'active', `Title ${item.slug}`, `Line ${item.slug}`,
        'Body text', 'Why text', item.pinned === true ? 1 : 0, created, item.activeSinceMs ?? null,
        item.lastUsedMs ?? null, created,
      );
      for (const [session, gone] of item.sources ?? []) {
        db.prepare('INSERT INTO item_sources (item_id, session_id, seq, gone) VALUES (?, ?, ?, ?)')
          .run(itemId(item.slug), sid(session), 1, gone ? 1 : 0);
      }
      for (const session of item.contradicted ?? []) {
        db.prepare(`INSERT INTO signals (item_id, session_id, kind, at_ms) VALUES (?, ?, 'contradicted', ?)`)
          .run(itemId(item.slug), sid(session), T0);
      }
    }
  });
}

describe('readSnapshot', () => {
  it('reads the identity, empty counts and default budgets of a new store', () => {
    const { store } = setup();
    const snapshot = good(readSnapshot(store, { deadline: limit }));

    expect(snapshot.identity).toEqual({
      project: store.project.projectId, enabled: true, generation: 1, revision: 0, purgeDebt: false,
    });
    expect(snapshot.pendingPurge).toBe(false);
    expect(snapshot.counts).toEqual({ active: { wish: 0, decision: 0, pitfall: 0, lesson: 0 }, candidates: 0 });
    expect(snapshot.items).toEqual([]);
    expect(snapshot.header).toEqual({ position: 0, upper: null });
    expect(snapshot.budgets).toEqual({
      spawnStampMs: 0, failureCount: 0, failureKey: null, backoffUntilMs: 0, maintenanceMs: null,
      lastReviewMs: null, reviewDue: false, sideRuns: 0, reviewClockMs: null, reviewNew: 0,
    });
    expect(snapshot.claim).toBeNull();
  });

  it('reads items with their sources and use signals, and counts each state and type', () => {
    const env = setup();
    seed(env, [
      { slug: 'dec-a', type: 'decision', state: 'active', activeSinceMs: T0 - 5, lastUsedMs: T0 - 1,
        sources: [[1, false], [2, true]], contradicted: [2] },
      { slug: 'pit-a', type: 'pitfall', state: 'active', pinned: true },
      { slug: 'les-a', type: 'lesson', state: 'candidate', sources: [[3, false]] },
      { slug: 'les-b', type: 'lesson', state: 'deprecated' },
      { slug: 'les-c', type: 'lesson', state: 'retired' },
    ]);
    const snapshot = good(readSnapshot(env.store, { deadline: limit }));

    expect(snapshot.counts).toEqual({ active: { wish: 0, decision: 1, pitfall: 1, lesson: 0 }, candidates: 1 });
    expect(snapshot.items.map(item => item.id).sort()).toEqual(['dec-a-abc123def456', 'les-a-abc123def456', 'les-b-abc123def456', 'pit-a-abc123def456']);
    const decision = snapshot.items.find(item => item.id === itemId('dec-a'));
    expect(decision).toEqual({
      id: itemId('dec-a'), state: 'active', pinned: false, createdAtMs: T0, activeSinceMs: T0 - 5,
      fields: { type: 'decision', title: 'Title dec-a', line: 'Line dec-a', body: 'Body text', why: 'Why text' },
      sources: [{ sessionId: sid(1), gone: false }, { sessionId: sid(2), gone: true }],
      revision: 1, updatedAtMs: T0, lastUsedAtMs: T0 - 1, look: 'none', replaces: null, contradictionSessions: [sid(2)],
    });
    expect(snapshot.items.find(item => item.id === itemId('pit-a'))?.pinned).toBe(true);
  });

  it('loads retired items only when the caller asks for that state', () => {
    const env = setup();
    seed(env, [{ slug: 'les-a', state: 'active' }, { slug: 'les-c', state: 'retired' }, { slug: 'les-d', state: 'promoted' }]);

    const all = good(readSnapshot(env.store, { deadline: limit, states: ['retired', 'promoted', 'active'] }));
    expect(all.items.map(item => item.state).sort()).toEqual(['active', 'promoted', 'retired']);
    expect(good(readSnapshot(env.store, { deadline: limit, states: [] })).items).toEqual([]);
  });

  it('gives the core rules its items and counts without any conversion', () => {
    const env = setup();
    seed(env, [{ slug: 'les-a', state: 'candidate', sources: [[1, false]] }]);
    const snapshot = good(readSnapshot(env.store, { deadline: limit }));
    const [item] = snapshot.items;
    expect(item).toBeDefined();
    if (item === undefined) return;

    const accepted = good(applyUserAction(item, 'accept', snapshot.counts, T0));
    expect(accepted).toMatchObject({ id: itemId('les-a'), state: 'active', activeSinceMs: T0 });
  });

  it('returns frozen objects', () => {
    const env = setup();
    seed(env, [{ slug: 'les-a', sources: [[1, false]] }]);
    const snapshot = good(readSnapshot(env.store, { deadline: limit }));

    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.items)).toBe(true);
    expect(Object.isFrozen(snapshot.items[0])).toBe(true);
    expect(Object.isFrozen(snapshot.items[0]?.sources)).toBe(true);
    expect(Object.isFrozen(snapshot.counts.active)).toBe(true);
  });

  it('reads cursors, the header scan, session positions, budgets and the claim', () => {
    const env = setup();
    raw(env, db => {
      db.exec(`INSERT INTO cursors (name, position) VALUES ('published', 41), ('delivered', 40)`);
      db.exec('UPDATE header_scan SET position = 7, upper = 9');
      db.prepare('INSERT INTO session_scan (session_id, scan_seq, deliver_seq, user_events, updated_ms) VALUES (?, 5, 4, 3, 99)')
        .run(sid(1));
      db.exec(`UPDATE budgets SET spawn_stamp_ms = 11, failure_count = 2, failure_key = 'range-a', backoff_until_ms = 12,
        maintenance_ms = 13, last_review_ms = 14, review_due = 1`);
      db.exec(`INSERT INTO claims (id, token, generation, pid, claimed_ms, heartbeat_ms, revision)
        VALUES (1, 'claim-token-0123456789', 1, 4242, 21, 22, 0)`);
    });
    const snapshot = good(readSnapshot(env.store, { deadline: limit, sessions: [sid(1)] }));

    expect([...snapshot.cursors]).toEqual([['delivered', 40], ['published', 41]]);
    expect(snapshot.header).toEqual({ position: 7, upper: 9 });
    expect(snapshot.sessions).toEqual([{ sessionId: sid(1), scanSeq: 5, deliverSeq: 4, userEvents: 3, updatedAtMs: 99, chars: 0, oldestMs: null }]);
    expect(snapshot.budgets).toEqual({
      spawnStampMs: 11, failureCount: 2, failureKey: 'range-a', backoffUntilMs: 12, maintenanceMs: 13,
      lastReviewMs: 14, reviewDue: true, sideRuns: 0, reviewClockMs: null, reviewNew: 0,
    });
    expect(snapshot.claim).toEqual({ generation: 1, pid: 4242, claimedMs: 21, heartbeatMs: 22 });
    expect(JSON.stringify(snapshot)).not.toContain('claim-token');
  });

  describe('with more sessions than the snapshot cap', () => {
    function scanSessions(env: Env, count: number): void {
      raw(env, db => {
        const insert = db.prepare(`INSERT INTO session_scan (session_id, scan_seq, deliver_seq, user_events, updated_ms)
          VALUES (?, ?, ?, ?, ?)`);
        db.exec('BEGIN');
        for (let n = 1; n <= count; n++) insert.run(sid(n), n, n, 1, T0 + n);
        db.exec('COMMIT');
      });
    }

    it('still reads, and carries the positions of the named sessions only', () => {
      const env = setup();
      scanSessions(env, MAX_SNAPSHOT_SESSIONS + 1);

      const snapshot = good(readSnapshot(env.store, {
        deadline: limit, sessions: [sid(MAX_SNAPSHOT_SESSIONS + 1), sid(7), sid(7), sid(MAX_SNAPSHOT_SESSIONS + 2)],
      }));

      expect(snapshot.sessions).toEqual([
        { sessionId: sid(7), scanSeq: 7, deliverSeq: 7, userEvents: 1, updatedAtMs: T0 + 7, chars: 0, oldestMs: null },
        { sessionId: sid(MAX_SNAPSHOT_SESSIONS + 1), scanSeq: MAX_SNAPSHOT_SESSIONS + 1,
          deliverSeq: MAX_SNAPSHOT_SESSIONS + 1, userEvents: 1, updatedAtMs: T0 + MAX_SNAPSHOT_SESSIONS + 1, chars: 0, oldestMs: null },
      ]);
      expect(good(readSnapshot(env.store, { deadline: limit })).sessions).toEqual([]);
    });

    it('changes no stored position when it reads', () => {
      const env = setup();
      scanSessions(env, MAX_SNAPSHOT_SESSIONS + 1);
      const before = dump(env);

      good(readSnapshot(env.store, { deadline: limit, sessions: [sid(1), sid(2)] }));

      expect(dump(env)).toBe(before);
    });

    it('refuses a request for more sessions than the cap, and truncates nothing', () => {
      const env = setup();
      const many = Array.from({ length: MAX_SNAPSHOT_SESSIONS + 1 }, (_unused, n) => sid(n + 1));

      expect(readSnapshot(env.store, { deadline: limit, sessions: many })).toMatchObject({
        ok: false, error: { code: 'CURATION_LIMIT' },
      });
    });
  });

  it('reports a pending purge', () => {
    const env = setup();
    raw(env, db => {
      db.prepare('INSERT INTO pending_purges (token, session_id, created_ms) VALUES (?, ?, 1)').run(PURGE_TOKEN, sid(1));
    });
    expect(good(readSnapshot(env.store, { deadline: limit })).pendingPurge).toBe(true);
  });

  it('refuses a store whose identity names another project (TP-11)', () => {
    const env = setup();
    raw(env, db => { db.prepare('UPDATE identity SET project = ?').run(OTHER_ID); });
    expect(readSnapshot(env.store, { deadline: limit })).toMatchObject({
      ok: false, error: { code: 'CURATION_STORE_FOREIGN' },
    });
  });

  it('reads on a deferred transaction, so a running writer does not block it (TP-11)', () => {
    const env = setup();
    seed(env, [{ slug: 'les-a' }]);
    const reader = second(env);
    const seen = good(withTx(env.store, { mode: 'write', deadline: limit }, tx => {
      tx.run(`INSERT INTO config (key, value) VALUES ('a', '1')`);
      return ok(readSnapshot(reader, { deadline: deadlineIn(0) }));
    }));

    expect(seen.ok && seen.value.items.length).toBe(1);
  });
});

describe('readActiveIndex', () => {
  const ranked: readonly Seed[] = [
    { slug: 'les-old', type: 'lesson', createdMs: T0 - 900 },
    { slug: 'les-new', type: 'lesson', createdMs: T0 - 900, lastUsedMs: T0 + 5 },
    { slug: 'pit-a', type: 'pitfall', createdMs: T0 - 500 },
    { slug: 'a-wish', type: 'wish' },
    { slug: 'dec-old', type: 'decision', createdMs: T0 - 800, lastUsedMs: T0 - 100 },
    { slug: 'dec-new', type: 'decision', createdMs: T0 - 800, activeSinceMs: T0 - 50 },
    { slug: 'pin-les', type: 'lesson', pinned: true, createdMs: T0 - 999 },
    { slug: 'cand-a', type: 'decision', state: 'candidate' },
    { slug: 'dep-a', type: 'decision', state: 'deprecated' },
    { slug: 'ret-a', type: 'decision', state: 'retired' },
  ];

  it('returns only active items, in order of kind, pin and newest use', () => {
    const env = setup();
    seed(env, ranked);
    const index = good(readActiveIndex(env.store, limit));

    expect(index.map(item => item.id)).toEqual([
      itemId('a-wish'), itemId('dec-new'), itemId('dec-old'), itemId('pit-a'), itemId('pin-les'), itemId('les-new'), itemId('les-old'),
    ]);
  });

  it('carries the current text and no history', () => {
    const env = setup();
    seed(env, [{ slug: 'dec-a', type: 'decision', activeSinceMs: T0 - 1, lastUsedMs: T0 }]);
    raw(env, db => {
      db.prepare(`INSERT INTO history (item_id, version, type, title, line, body, why, saved_ms)
        VALUES (?, 1, 'decision', 'Old title', 'Old line', 'Old body', 'Old why', 1)`).run(itemId('dec-a'));
    });
    const [entry, ...rest] = good(readActiveIndex(env.store, limit));

    expect(rest).toEqual([]);
    expect(entry).toEqual({
      id: itemId('dec-a'), type: 'decision', title: 'Title dec-a', line: 'Line dec-a', pinned: false,
      body: 'Body text', why: 'Why text', lastUsedAtMs: T0, activeSinceMs: T0 - 1,
    });
    expect(JSON.stringify(entry)).not.toMatch(/Old/);
  });

  it('returns an empty index for a store without active items', () => {
    expect(good(readActiveIndex(setup().store, limit))).toEqual([]);
  });

  it.each([
    ['a disabled identity', 'UPDATE identity SET enabled = 0', 'NOT_ACTIVE'],
    ['another project', `UPDATE identity SET project = '${OTHER_ID}'`, 'CURATION_STORE_FOREIGN'],
    ['a pending purge', `INSERT INTO pending_purges (token, session_id, created_ms)
      VALUES ('${PURGE_TOKEN}', '${sid(1)}', 1)`, 'CURATION_PURGE_PENDING'],
  ])('refuses %s and returns no item', (_name, statement, code) => {
    const env = setup();
    seed(env, [{ slug: 'dec-a', type: 'decision' }]);
    raw(env, db => { db.exec(statement); });

    expect(readActiveIndex(env.store, limit)).toMatchObject({ ok: false, error: { code } });
  });
});

// ---- the commit planner ----

const CLAIM_TOKEN = 'claim-token-0123456789';
const SESSION_A = 1;

function fieldsOf(slug: string, title = `Title ${slug}`) {
  return { type: 'lesson', title, line: `Line ${slug}`, body: 'Body text', why: 'Why text' } as const;
}

function ruleItem(slug: string, over: Partial<RuleItem> = {}): RuleItem {
  return {
    id: itemId(slug), state: 'candidate', fields: fieldsOf(slug), pinned: false, createdAtMs: T0, activeSinceMs: null,
    sources: [{ sessionId: sid(SESSION_A), gone: false }], ...over,
  };
}

function cite(session: number, seq = 1): Citation {
  return { sessionId: sid(session), seq };
}

function put(slug: string, over: Partial<RuleItem> = {}, evidence: readonly Citation[] = [cite(SESSION_A)]): ItemWrite {
  return { kind: 'put', item: ruleItem(slug, over), evidence };
}

function plan(over: Partial<CommitPlan> = {}): CommitPlan {
  return { nowMs: T0 + 10, guard: { generation: 1 }, ...over };
}

function commit(env: Env, over: Partial<CommitPlan> = {}, deadline = limit) {
  return commitPlan(env.store, plan(over), deadline);
}

function rows(env: Env, sql: string): readonly Record<string, unknown>[] {
  return raw(env, db => db.prepare(sql).all());
}

/** Every row of every table, so a test can prove that a refused plan changed nothing. */
function dump(env: Env): string {
  return raw(env, db => JSON.stringify(
    db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name`).all().map(table => [
      table.name, db.prepare(`SELECT * FROM "${String(table.name)}"`).all().map(row => JSON.stringify(row)).sort(),
    ]),
  ));
}

function revision(env: Env): unknown {
  return rows(env, 'SELECT store_revision AS revision FROM identity')[0]?.revision;
}

function insertClaim(env: Env): void {
  raw(env, db => {
    db.prepare(`INSERT INTO claims (id, token, generation, pid, claimed_ms, heartbeat_ms, revision)
      VALUES (1, ?, 1, 4242, 1, 1, 0)`).run(CLAIM_TOKEN);
  });
}

function insertOutbox(env: Env, count: number): void {
  raw(env, db => {
    for (let n = 0; n < count; n++) {
      db.prepare(`INSERT INTO outbox (kind, item_id, session_id, citation, note, created_ms)
        VALUES ('item_applied', ?, ?, NULL, '', ?)`).run(itemId('les-a'), sid(SESSION_A), T0 + n);
    }
  });
}

/** A store with an item to patch, an item to bury, queued feedback, positions and a live claim. */
function baseline(): Env {
  const env = setup();
  seed(env, [
    { slug: 'les-a', state: 'active', sources: [[SESSION_A, false]] },
    { slug: 'les-b', state: 'retired', sources: [[2, false]] },
  ]);
  insertClaim(env);
  insertOutbox(env, 2);
  raw(env, db => {
    db.exec(`INSERT INTO cursors (name, position) VALUES ('published', 5)`);
    db.exec('UPDATE header_scan SET position = 1, upper = 2');
    db.prepare('INSERT INTO session_scan (session_id, scan_seq, deliver_seq, user_events, updated_ms) VALUES (?, 1, 1, 1, 1)')
      .run(sid(SESSION_A));
  });
  return env;
}

/** One plan that writes to every table that the planner owns. */
function fullPlan(guard: Partial<WriteGuard> = {}): CommitPlan {
  return plan({
    guard: { generation: 1, claimToken: CLAIM_TOKEN, storeRevision: 0, noPendingPurge: true, ...guard },
    items: [
      put('les-a', {
        state: 'active', activeSinceMs: T0, fields: fieldsOf('les-a', 'Changed title'),
        sources: [{ sessionId: sid(SESSION_A), gone: false }, { sessionId: sid(3), gone: false }],
      }, [cite(3)]),
      put('les-n'),
      { kind: 'bury', itemId: itemId('les-b'), reason: 'expired' },
    ],
    signals: [{ itemId: itemId('les-a'), sessionId: sid(SESSION_A), kind: 'applied', citation: `${sid(SESSION_A)}:7`, note: 'used' }],
    ops: [{ op: 'curate', itemId: itemId('les-a') }],
    cursors: {
      named: [{ name: 'published', position: 9 }], header: { position: 3, upper: 4 },
      sessions: [{ sessionId: sid(SESSION_A), scanSeq: 2, deliverSeq: 2, userEvents: 2 }],
    },
    budget: { failureCount: 1, failureKey: 'range-a', reviewDue: true },
    parked: [{ sessionId: sid(SESSION_A), fromSeq: 1, toSeq: 2, code: 'BAD_BATCH' }],
    outbox: { acknowledge: [1], attempted: [2] },
  });
}

describe('commitPlan', () => {
  it('commits items, sources, signals, cursors and operations together and raises the revision once (TP-71)', () => {
    const env = baseline();
    const receipt = good(commitPlan(env.store, fullPlan(), limit));

    expect(receipt).toEqual({ revision: 1, changed: true });
    expect(revision(env)).toBe(1);
    const snapshot = good(readSnapshot(env.store, { deadline: limit, sessions: [sid(SESSION_A)] }));
    expect(snapshot.items.map(item => item.id)).toEqual([itemId('les-a'), itemId('les-n')]);
    const patched = snapshot.items[0];
    expect(patched?.fields.title).toBe('Changed title');
    expect(patched?.revision).toBe(2);
    expect(patched?.sources.map(source => source.sessionId)).toEqual([sid(SESSION_A), sid(3)]);
    expect(patched?.lastUsedAtMs).toBe(T0 + 10);
    expect([...snapshot.cursors]).toEqual([['published', 9]]);
    expect(snapshot.header).toEqual({ position: 3, upper: 4 });
    expect(snapshot.sessions[0]).toMatchObject({ scanSeq: 2, deliverSeq: 2, userEvents: 2, updatedAtMs: T0 + 10 });
    expect(snapshot.budgets).toMatchObject({ failureCount: 1, failureKey: 'range-a', reviewDue: true });
    expect(rows(env, 'SELECT id, attempts FROM outbox ORDER BY id').map(row => row.id)).toContain(2);
    expect(rows(env, 'SELECT count(*) AS n FROM graveyard')).toEqual([{ n: 1 }]);
    expect(rows(env, 'SELECT count(*) AS n FROM history')).toEqual([{ n: 1 }]);
    expect(rows(env, 'SELECT count(*) AS n FROM parked_batches')).toEqual([{ n: 1 }]);
  });

  it('accepts a cursor that stays where it is and leaves the revision alone for a plan that changes nothing', () => {
    const env = baseline();
    good(commit(env, { cursors: { named: [{ name: 'published', position: 5 }], header: { position: 1 } } }));

    expect(good(commit(env, { cursors: { named: [{ name: 'published', position: 5 }] } }))).toEqual({
      revision: 0, changed: false,
    });
    expect(revision(env)).toBe(0);
  });

  it.each([
    ['a named cursor', { named: [{ name: 'published', position: 4 }] }],
    ['the header position', { header: { position: 0 } }],
    ['the frozen upper cursor', { header: { position: 3, upper: 1 } }],
    ['a scan position', { sessions: [{ sessionId: sid(SESSION_A), scanSeq: 0, deliverSeq: 1, userEvents: 1 }] }],
    ['a delivery position', { sessions: [{ sessionId: sid(SESSION_A), scanSeq: 1, deliverSeq: 0, userEvents: 1 }] }],
  ])('refuses a backwards move of %s and writes nothing of the plan (TP-71)', (_name, cursors) => {
    const env = baseline();
    const before = dump(env);

    expect(commitPlan(env.store, { ...fullPlan(), cursors }, limit)).toMatchObject({
      ok: false, error: { code: 'CURATION_CURSOR' },
    });
    expect(dump(env)).toBe(before);
  });

  it.each([
    ['another owner token', { claimToken: 'claim-token-other-owner' }, 'CURATION_STALE'],
    ['an old generation', { generation: 0 }, 'CURATION_STALE'],
    ['another store revision', { storeRevision: 7 }, 'CURATION_STALE'],
  ])('writes nothing for %s (TP-71)', (_name, guard, code) => {
    const env = baseline();
    const before = dump(env);

    expect(commitPlan(env.store, fullPlan(guard), limit)).toMatchObject({ ok: false, error: { code } });
    expect(dump(env)).toBe(before);
  });

  it('writes nothing for a worker while a purge is pending', () => {
    const env = baseline();
    raw(env, db => {
      db.prepare('INSERT INTO pending_purges (token, session_id, created_ms) VALUES (?, ?, 1)').run(PURGE_TOKEN, sid(SESSION_A));
    });
    const before = dump(env);

    expect(commitPlan(env.store, fullPlan(), limit)).toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_PENDING' } });
    expect(dump(env)).toBe(before);
  });

  it('writes nothing for a claim that another owner replaced', () => {
    const env = baseline();
    raw(env, db => { db.exec(`UPDATE claims SET token = 'claim-token-taken-over-0'`); });
    const before = dump(env);

    expect(commitPlan(env.store, fullPlan(), limit)).toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
    expect(dump(env)).toBe(before);
  });

  it.each([
    ['a foreign project', `UPDATE identity SET project = '${OTHER_ID}'`, {}, 'CURATION_STORE_FOREIGN'],
    ['a disabled identity', 'UPDATE identity SET enabled = 0', {}, 'NOT_ACTIVE'],
    ['an old generation', 'UPDATE identity SET generation = 2', {}, 'CURATION_STALE'],
  ])('refuses a write for %s (TP-11)', (_name, statement, guard, code) => {
    const env = baseline();
    raw(env, db => { db.exec(statement); });
    const before = dump(env);

    expect(commit(env, { ops: [{ op: 'pin' }], guard: { generation: 1, ...guard } })).toMatchObject({
      ok: false, error: { code },
    });
    expect(dump(env)).toBe(before);
  });

  it('lets an authorized purge path write while the identity is disabled', () => {
    const env = baseline();
    raw(env, db => { db.exec('UPDATE identity SET enabled = 0'); });

    expect(commit(env, { ops: [{ op: 'purge' }], guard: { generation: 1, allowDisabled: true } })).toMatchObject({ ok: true });
  });

  it('checks the same guard before a dispatch', () => {
    const env = baseline();
    const guard: WriteGuard = { generation: 1, claimToken: CLAIM_TOKEN, storeRevision: 0, noPendingPurge: true };

    expect(good(verifyGuard(env.store, guard, limit))).toMatchObject({ generation: 1, revision: 0 });
    good(commit(env, { ops: [{ op: 'pin' }] }));
    expect(verifyGuard(env.store, guard, limit)).toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
    expect(verifyGuard(env.store, { ...guard, storeRevision: 1, claimToken: 'other-token-0123456789' }, limit))
      .toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
    raw(env, db => {
      db.prepare('INSERT INTO pending_purges (token, session_id, created_ms) VALUES (?, ?, 1)').run(PURGE_TOKEN, sid(SESSION_A));
    });
    expect(verifyGuard(env.store, { ...guard, storeRevision: 1 }, limit))
      .toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_PENDING' } });
  });
});

describe('item writes', () => {
  it('inserts a new item with its source links and leaves a repeated identical write unchanged', () => {
    const env = setup();
    good(commit(env, { items: [put('les-a')] }));
    const second = good(commit(env, { items: [put('les-a')] }));

    expect(second).toEqual({ revision: 1, changed: false });
    expect(rows(env, 'SELECT id, revision, state, created_ms, updated_ms FROM items'))
      .toEqual([{ id: itemId('les-a'), revision: 1, state: 'candidate', created_ms: T0, updated_ms: T0 + 10 }]);
    expect(rows(env, 'SELECT session_id, seq, gone FROM item_sources')).toEqual([{ session_id: sid(SESSION_A), seq: 1, gone: 0 }]);
  });

  it('raises the item revision for a state, pin or field change', () => {
    const env = setup();
    good(commit(env, { items: [put('les-a')] }));
    good(commit(env, { items: [put('les-a', { state: 'active', activeSinceMs: T0 })] }));
    good(commit(env, { items: [put('les-a', { state: 'active', activeSinceMs: T0, pinned: true })] }));

    expect(rows(env, 'SELECT revision, state, pinned, active_since_ms FROM items'))
      .toEqual([{ revision: 3, state: 'active', pinned: 1, active_since_ms: T0 }]);
  });

  it.each([
    ['a retired item to deprecated', 'retired', 'deprecated'],
    ['a promoted item to active', 'promoted', 'active'],
    ['an active item to a candidate', 'active', 'candidate'],
  ] as const)('refuses %s and writes nothing', (_name, from, to) => {
    const env = setup();
    seed(env, [{ slug: 'les-a', state: from, sources: [[SESSION_A, false]] }]);
    const before = dump(env);

    expect(commit(env, { items: [put('les-a', { state: to })] })).toMatchObject({
      ok: false, error: { code: 'CURATION_TRANSITION' },
    });
    expect(dump(env)).toBe(before);
  });

  it('refuses an eleventh active item of one type and a fifty-first candidate, without eviction', () => {
    const env = setup();
    seed(env, Array.from({ length: 10 }, (_unused, n) => ({
      slug: `dec-${String(n).padStart(2, '0')}`, type: 'decision' as const, sources: [[SESSION_A, false]] as const,
    })));
    seed(env, Array.from({ length: 50 }, (_unused, n) => ({
      slug: `can-${String(n).padStart(2, '0')}`, state: 'candidate' as const, sources: [[SESSION_A, false]] as const,
    })));
    const before = dump(env);
    const decision = { ...ruleItem('dec-new'), state: 'active' as const, fields: { ...fieldsOf('dec-new'), type: 'decision' as const } };

    expect(commit(env, { items: [{ kind: 'put', item: decision, evidence: [cite(SESSION_A)] }] }))
      .toMatchObject({ ok: false, error: { code: 'CURATION_LIMIT' } });
    expect(commit(env, { items: [put('can-new')] })).toMatchObject({ ok: false, error: { code: 'CURATION_LIMIT' } });
    expect(dump(env)).toBe(before);
  });

  it('refuses an item with more than 20 source sessions', () => {
    const env = setup();
    const sources = Array.from({ length: 21 }, (_unused, n) => ({ sessionId: sid(n + 1), gone: false }));
    const evidence = sources.map(source => ({ sessionId: source.sessionId, seq: 1 }));

    expect(commit(env, { items: [put('les-a', { sources }, evidence)] })).toMatchObject({
      ok: false, error: { code: 'CURATION_LIMIT' },
    });
    expect(rows(env, 'SELECT count(*) AS n FROM items')).toEqual([{ n: 0 }]);
  });

  it('refuses a source session that has no stored link and evidence for a session that the item lacks', () => {
    const env = setup();
    const sources = [{ sessionId: sid(1), gone: false }, { sessionId: sid(2), gone: false }];

    expect(commit(env, { items: [put('les-a', { sources }, [cite(1)])] })).toMatchObject({
      ok: false, error: { code: 'CURATION_SCHEMA' },
    });
    expect(commit(env, { items: [put('les-a', {}, [cite(1), cite(4)])] })).toMatchObject({
      ok: false, error: { code: 'CURATION_SCHEMA' },
    });
    expect(rows(env, 'SELECT count(*) AS n FROM items')).toEqual([{ n: 0 }]);
  });

  it('marks a source gone without removing its link rows', () => {
    const env = setup();
    seed(env, [{ slug: 'les-a', state: 'active', sources: [[1, false], [2, false]] }]);
    const sources = [{ sessionId: sid(1), gone: false }, { sessionId: sid(2), gone: true }];
    good(commit(env, { items: [put('les-a', { state: 'active', sources }, [])] }));

    expect(rows(env, 'SELECT session_id, gone FROM item_sources ORDER BY session_id'))
      .toEqual([{ session_id: sid(1), gone: 0 }, { session_id: sid(2), gone: 1 }]);
    expect(rows(env, 'SELECT revision FROM items')).toEqual([{ revision: 2 }]);
  });
});

describe('history and graveyard (TP-9)', () => {
  it('keeps three history versions, each with its own source links, and drops the oldest', () => {
    const env = setup();
    good(commit(env, { items: [put('les-a', { fields: fieldsOf('les-a', 'T0') })] }));
    for (let n = 1; n <= 5; n++) {
      good(commit(env, { nowMs: T0 + n, items: [put('les-a', { fields: fieldsOf('les-a', `T${n}`) })] }));
    }

    expect(rows(env, 'SELECT version, title, saved_ms FROM history ORDER BY version')).toEqual([
      { version: 3, title: 'T2', saved_ms: T0 + 3 }, { version: 4, title: 'T3', saved_ms: T0 + 4 },
      { version: 5, title: 'T4', saved_ms: T0 + 5 },
    ]);
    expect(rows(env, 'SELECT title FROM items')).toEqual([{ title: 'T5' }]);
    expect(rows(env, `SELECT h.version, s.session_id FROM history h JOIN history_sources s ON s.history_id = h.id
      ORDER BY h.version`).map(row => row.version)).toEqual([3, 4, 5]);
    expect(rows(env, 'SELECT count(*) AS n FROM history_sources')).toEqual([{ n: 3 }]);
  });

  it('saves history only when the stored fields change', () => {
    const env = setup();
    good(commit(env, { items: [put('les-a')] }));
    good(commit(env, { items: [put('les-a', { state: 'active', pinned: true })] }));

    expect(rows(env, 'SELECT count(*) AS n FROM history')).toEqual([{ n: 0 }]);
  });

  it('keeps the history and graveyard source links after the item is deleted', () => {
    const env = setup();
    good(commit(env, { items: [put('les-a')] }));
    good(commit(env, { items: [put('les-a', { fields: fieldsOf('les-a', 'Newer title') })] }));
    good(commit(env, { items: [{ kind: 'bury', itemId: itemId('les-a'), reason: 'old' }] }));

    expect(rows(env, 'SELECT count(*) AS n FROM items')).toEqual([{ n: 0 }]);
    expect(rows(env, 'SELECT count(*) AS n FROM item_sources')).toEqual([{ n: 0 }]);
    expect(rows(env, 'SELECT count(*) AS n FROM history_sources')).toEqual([{ n: 1 }]);
    expect(rows(env, 'SELECT title, reason, removed_ms FROM graveyard')).toEqual([
      { title: 'Newer title', reason: 'old', removed_ms: T0 + 10 },
    ]);
    expect(rows(env, 'SELECT count(*) AS n FROM graveyard_sources')).toEqual([{ n: 1 }]);
  });

  it('keeps at most 200 graveyard rows, removes the oldest with its links and refuses no burial', () => {
    const env = setup();
    const slug = (n: number) => `les-${String(n).padStart(3, '0')}`;
    const numbers = Array.from({ length: 201 }, (_unused, n) => n);
    good(commit(env, { items: numbers.map(n => put(slug(n), { state: 'retired' })) }));
    good(commit(env, { items: numbers.map(n => ({ kind: 'bury', itemId: itemId(slug(n)), reason: 'old' }) as const) }));

    const kept = rows(env, 'SELECT item_id FROM graveyard ORDER BY id').map(row => row.item_id);
    expect(kept).toHaveLength(200);
    expect(kept).not.toContain(itemId(slug(0)));
    expect(kept).toContain(itemId(slug(200)));
    expect(rows(env, `SELECT count(*) AS n FROM graveyard_sources s JOIN graveyard g ON g.id = s.graveyard_id`))
      .toEqual([{ n: 200 }]);
    expect(rows(env, 'SELECT count(*) AS n FROM graveyard_sources')).toEqual([{ n: 200 }]);
  });

  describe('when the graveyard prune removes the oldest copy', () => {
    const slug = (n: number) => `les-${String(n).padStart(3, '0')}`;
    const range = (from: number, to: number) => Array.from({ length: to - from }, (_unused, n) => from + n);
    const bury = (n: number) => ({ kind: 'bury', itemId: itemId(slug(n)), reason: 'old' }) as const;
    const retired = (n: number, title = `Title ${slug(n)}`) => put(slug(n), { state: 'retired', fields: fieldsOf(slug(n), title) });
    const historyOf = (env: Env, n: number) => rows(env, `SELECT count(*) AS n FROM history WHERE item_id = '${itemId(slug(n))}'`);
    const copiesOf = (env: Env, n: number) => rows(env, `SELECT count(*) AS n FROM graveyard WHERE item_id = '${itemId(slug(n))}'`);

    /** Item 0 gets one history version. */
    function withHistory(env: Env): void {
      good(commit(env, { items: [retired(0)] }));
      good(commit(env, { items: [retired(0, 'Newer title')] }));
    }

    it('deletes the history of the item, with its source links, when that was its last graveyard copy', () => {
      const env = setup();
      good(commit(env, { items: range(0, 201).map(n => retired(n)) }));
      good(commit(env, { items: [retired(0, 'Newer title'), retired(1, 'Newer title')] }));

      good(commit(env, { items: range(0, 201).map(bury) }));

      expect(copiesOf(env, 0)).toEqual([{ n: 0 }]);
      expect(historyOf(env, 0)).toEqual([{ n: 0 }]);
      expect(historyOf(env, 1)).toEqual([{ n: 1 }]);
      expect(rows(env, 'SELECT count(*) AS n FROM history_sources')).toEqual([{ n: 1 }]);
    });

    it('clears references from kept rows when the last grave of a note goes', () => {
      const env = setup();
      const id = itemId(slug(0));
      const kept = itemId(slug(1));
      good(commit(env, { items: range(0, MAX_GRAVEYARD_ROWS + 2).map(n => retired(n)) }));
      good(commit(env, { items: range(0, MAX_GRAVEYARD_ROWS).map(bury), budget: { failureKey: id } }));
      raw(env, db => {
        db.prepare('UPDATE items SET replaces = ?').run(id);
        db.prepare('UPDATE graveyard SET replaces = ? WHERE item_id = ?').run(id, kept);
        const attempt = db.prepare("INSERT INTO attempts (mode, key, count, updated_ms) VALUES ('check', ?, 1, ?)");
        attempt.run(id, T0);
        attempt.run(kept, T0);
        db.prepare(`INSERT INTO outbox (kind, item_id, session_id, created_ms) VALUES ('item_applied', ?, ?, ?)`)
          .run(id, sid(1), T0);
        db.prepare(`INSERT INTO signal_keys (item_id, session_id, kind, created_ms) VALUES (?, ?, 'item_applied', ?)`)
          .run(id, sid(1), T0);
        db.prepare(`INSERT INTO promotion_intents (item_id, slug, folder_dev, folder_ino, item_revision, generation,
          content_sha, created_ms) VALUES (?, 'box', '1', '2', 1, 1, ?, ?)`).run(id, 'a'.repeat(64), T0);
      });

      good(commit(env, { items: [bury(MAX_GRAVEYARD_ROWS)] }));

      expect(rows(env, 'SELECT key FROM attempts')).toEqual([{ key: kept }]);
      expect(rows(env, 'SELECT failure_key FROM budgets')).toEqual([{ failure_key: null }]);
      expect(rows(env, 'SELECT replaces FROM items')).toEqual([{ replaces: null }]);
      expect(rows(env, 'SELECT count(*) AS n FROM graveyard WHERE replaces IS NOT NULL')).toEqual([{ n: 0 }]);
      for (const table of ['outbox', 'signal_keys', 'promotion_intents']) {
        expect(rows(env, `SELECT item_id FROM ${table}`), table).toEqual([]);
      }
    });

    it('reports one purged reference for old and new review changes to a pruned note', () => {
      const env = setup();
      const op = { op: 'review-update', itemId: itemId(slug(0)) };
      good(commit(env, { items: range(0, MAX_GRAVEYARD_ROWS + 1).map(n => retired(n)), ops: [op] }));
      good(commit(env, { items: range(1, MAX_GRAVEYARD_ROWS + 1).map(bury) }));

      good(commit(env, { nowMs: T0 + 1, items: [bury(0)], ops: [op] }));

      expect(good(withTx(env.store, { mode: 'read', deadline: limit }, tx =>
        readReviewChanges(tx, T0, { start: null, before: null })))).toEqual({
        total: 1, shown: [expect.stringMatching(/^purged-[a-f0-9]{16}$/)],
      });
    });

    it('keeps the history of an item that still has a newer graveyard copy', () => {
      const env = setup();
      withHistory(env);
      good(commit(env, { items: [bury(0)] }));
      good(commit(env, { items: [retired(0, 'Back again')] }));
      good(commit(env, { items: [bury(0)] }));
      good(commit(env, { items: range(1, 200).map(n => retired(n)) }));

      good(commit(env, { items: range(1, 200).map(bury) }));

      expect(rows(env, 'SELECT count(*) AS n FROM graveyard')).toEqual([{ n: 200 }]);
      expect(copiesOf(env, 0)).toEqual([{ n: 1 }]);
      expect(historyOf(env, 0)).toEqual([{ n: 1 }]);
    });

    it('keeps the history of an item that a live row holds under the same id', () => {
      const env = setup();
      withHistory(env);
      good(commit(env, { items: [bury(0)] }));
      good(commit(env, { items: [retired(0, 'Back again')] }));
      good(commit(env, { items: range(1, 201).map(n => retired(n)) }));

      good(commit(env, { items: range(1, 201).map(bury) }));

      expect(rows(env, 'SELECT count(*) AS n FROM graveyard')).toEqual([{ n: 200 }]);
      expect(copiesOf(env, 0)).toEqual([{ n: 0 }]);
      expect(historyOf(env, 0)).toEqual([{ n: 1 }]);
    });
  });

  it.each([
    ['a pinned item', { state: 'active', pinned: true } as const, 'CURATION_PINNED'],
    ['a promoted item', { state: 'promoted' } as const, 'CURATION_TRANSITION'],
  ])('refuses to bury %s', (_name, over, code) => {
    const env = setup();
    seed(env, [{ slug: 'les-a', ...over, sources: [[SESSION_A, false]] }]);
    const before = dump(env);

    expect(commit(env, { items: [{ kind: 'bury', itemId: itemId('les-a'), reason: 'old' }] }))
      .toMatchObject({ ok: false, error: { code } });
    expect(dump(env)).toBe(before);
  });

  it('refuses to bury an item that does not exist', () => {
    expect(commit(setup(), { items: [{ kind: 'bury', itemId: itemId('les-a'), reason: 'old' }] }))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});

describe('signals and the outbox', () => {
  const applied = (over: Partial<NonNullable<CommitPlan['signals']>[number]> = {}) => ({
    itemId: itemId('les-a'), sessionId: sid(SESSION_A), kind: 'applied', citation: `${sid(SESSION_A)}:7`, note: 'used', ...over,
  }) as const;

  function withItem(): Env {
    const env = setup();
    seed(env, [{ slug: 'les-a', state: 'active', sources: [[SESSION_A, false]] }]);
    return env;
  }

  it('records a new signal, queues one feedback row and sets the last use time', () => {
    const env = withItem();
    good(commit(env, { signals: [applied()] }));

    expect(rows(env, 'SELECT kind, at_ms FROM signals')).toEqual([{ kind: 'applied', at_ms: T0 + 10 }]);
    expect(rows(env, 'SELECT kind FROM signal_keys')).toEqual([{ kind: 'item_applied' }]);
    expect(rows(env, 'SELECT kind, item_id, session_id, citation, note, attempts FROM outbox')).toEqual([{
      kind: 'item_applied', item_id: itemId('les-a'), session_id: sid(SESSION_A), citation: `${sid(SESSION_A)}:7`,
      note: 'used', attempts: 0,
    }]);
    expect(rows(env, 'SELECT last_used_ms FROM items')).toEqual([{ last_used_ms: T0 + 10 }]);
  });

  it('shows a contradiction in the snapshot and queues a contradicted row', () => {
    const env = withItem();
    good(commit(env, { signals: [applied({ kind: 'contradicted', citation: null, note: '' })] }));

    expect(good(readSnapshot(env.store, { deadline: limit })).items[0]?.contradictionSessions).toEqual([sid(SESSION_A)]);
    expect(rows(env, 'SELECT kind FROM outbox')).toEqual([{ kind: 'item_contradicted' }]);
    expect(rows(env, 'SELECT last_used_ms FROM items')).toEqual([{ last_used_ms: null }]);
  });

  it('ignores a repeated signal key and keeps the key after the feedback row is acknowledged', () => {
    const env = withItem();
    good(commit(env, { signals: [applied()] }));
    expect(good(commit(env, { signals: [applied()] })).changed).toBe(false);
    expect(rows(env, 'SELECT count(*) AS n FROM outbox')).toEqual([{ n: 1 }]);

    const [row] = good(readOutbox(env.store, limit));
    expect(row).toMatchObject({ kind: 'item_applied', attempts: 0 });
    good(commit(env, { outbox: { acknowledge: [row?.id ?? -1] } }));
    good(commit(env, { signals: [applied()] }));

    expect(rows(env, 'SELECT count(*) AS n FROM outbox')).toEqual([{ n: 0 }]);
    expect(rows(env, 'SELECT count(*) AS n FROM signal_keys')).toEqual([{ n: 1 }]);
  });

  it('counts an attempt and keeps the row until it is acknowledged', () => {
    const env = withItem();
    good(commit(env, { signals: [applied()] }));
    const [row] = good(readOutbox(env.store, limit));
    good(commit(env, { outbox: { attempted: [row?.id ?? -1] } }));

    expect(good(readOutbox(env.store, limit))[0]).toMatchObject({ id: row?.id, attempts: 1 });
  });

  it('refuses an enqueue beyond 200 rows without eviction and without any other write of the plan', () => {
    const env = withItem();
    insertOutbox(env, 200);
    const before = dump(env);

    expect(commit(env, { items: [put('les-n')], signals: [applied()] })).toMatchObject({
      ok: false, error: { code: 'CURATION_OUTBOX_FULL' },
    });
    expect(dump(env)).toBe(before);
  });

  it('accepts the 200th row, and an acknowledgement frees room in the same plan', () => {
    const env = withItem();
    insertOutbox(env, 199);
    good(commit(env, { signals: [applied()] }));
    expect(rows(env, 'SELECT count(*) AS n FROM outbox')).toEqual([{ n: 200 }]);

    good(commit(env, { signals: [applied({ kind: 'contradicted' })], outbox: { acknowledge: [1] } }));
    expect(rows(env, 'SELECT count(*) AS n FROM outbox')).toEqual([{ n: 200 }]);
  });

  it('reads at most 20 outbox rows, oldest first', () => {
    const env = withItem();
    insertOutbox(env, 25);
    const sent = good(readOutbox(env.store, limit));

    expect(sent).toHaveLength(20);
    expect(sent.map(row => row.id)).toEqual(Array.from({ length: 20 }, (_unused, n) => n + 1));
  });

  it('bounds the acknowledged and attempted lists at 20 rows each', () => {
    const env = withItem();
    const many = Array.from({ length: 21 }, (_unused, n) => n + 1);

    expect(commit(env, { outbox: { acknowledge: many } })).toMatchObject({ ok: false, error: { code: 'CURATION_LIMIT' } });
    expect(commit(env, { outbox: { attempted: many } })).toMatchObject({ ok: false, error: { code: 'CURATION_LIMIT' } });
  });

  it('takes the positions of one list of 1,000 sessions, and no more than 200 expired sessions', () => {
    const env = withItem();
    const moves = (count: number) =>
      Array.from({ length: count }, (_unused, n) => ({ sessionId: sid(n + 1), scanSeq: 1, deliverSeq: 1, userEvents: 0 }));

    expect(commit(env, { cursors: { sessions: moves(1_001) } })).toMatchObject({ ok: false, error: { code: 'CURATION_LIMIT' } });
    expect(commit(env, { expiredSessions: moves(201).map(move => move.sessionId) }))
      .toMatchObject({ ok: false, error: { code: 'CURATION_LIMIT' } });
    expect(commit(env, { cursors: { sessions: moves(1_000) } })).toMatchObject({ ok: true });
  });

  describe('at the signal key cap', () => {
    /** Keys of item `les-a` for sessions 1 to `count`. All are older than the commit time, and a smaller number is older. */
    function fillKeys(env: Env, count: number): void {
      raw(env, db => {
        const insert = db.prepare(`INSERT INTO signal_keys (item_id, session_id, kind, created_ms)
          VALUES (?, ?, 'item_applied', ?)`);
        db.exec('BEGIN');
        for (let n = 1; n <= count; n++) insert.run(itemId('les-a'), sid(n), T0 + n - count - 1);
        db.exec('COMMIT');
      });
    }
    const keySessions = (env: Env) => rows(env, 'SELECT session_id FROM signal_keys').map(row => row.session_id);

    it('removes the oldest keys by creation time and keeps the key of the new signal', () => {
      const env = withItem();
      fillKeys(env, MAX_SIGNAL_KEYS);
      const sent = [applied({ sessionId: sid(MAX_SIGNAL_KEYS + 1) }), applied({ sessionId: sid(MAX_SIGNAL_KEYS + 2) })];

      good(commit(env, { signals: sent }));

      const kept = keySessions(env);
      expect(kept).toHaveLength(MAX_SIGNAL_KEYS);
      expect(kept).not.toContain(sid(1));
      expect(kept).not.toContain(sid(2));
      expect(kept).toContain(sid(3));
      expect(kept).toContain(sid(MAX_SIGNAL_KEYS + 1));
      expect(kept).toContain(sid(MAX_SIGNAL_KEYS + 2));
    });

    it('removes nothing while the table is under the cap', () => {
      const env = withItem();
      fillKeys(env, MAX_SIGNAL_KEYS - 1);

      good(commit(env, { signals: [applied({ sessionId: sid(MAX_SIGNAL_KEYS + 1) })] }));

      expect(keySessions(env)).toHaveLength(MAX_SIGNAL_KEYS);
      expect(keySessions(env)).toContain(sid(1));
    });

    it('queues the same signal again only after its key left the newest keys', () => {
      const env = withItem();
      fillKeys(env, MAX_SIGNAL_KEYS);
      good(commit(env, { signals: [applied({ sessionId: sid(MAX_SIGNAL_KEYS + 1) })] }));
      expect(rows(env, 'SELECT count(*) AS n FROM outbox')).toEqual([{ n: 1 }]);

      good(commit(env, { signals: [applied({ sessionId: sid(1) })] }));

      expect(rows(env, 'SELECT count(*) AS n FROM outbox')).toEqual([{ n: 2 }]);
    });
  });
});

describe('operation records (TP-10)', () => {
  it('hold identifiers and metadata only, never item text or citations', () => {
    const env = setup();
    const marker = 'LEAK-MARKER-TEXT';
    good(commit(env, {
      items: [put('les-a', { fields: fieldsOf('les-a', marker) })],
      signals: [],
      ops: [{ op: 'curate', itemId: itemId('les-a'), fromState: 'candidate', toState: 'active' }],
    }));

    const ops = rows(env, 'SELECT * FROM ops');
    expect(ops).toEqual([{
      id: 1, at_ms: T0 + 10, op: 'curate', item_id: itemId('les-a'), from_state: 'candidate', to_state: 'active', revision: 1,
    }]);
    expect(JSON.stringify(ops)).not.toContain(marker);
    expect(JSON.stringify(ops)).not.toContain(sid(SESSION_A));
    expect(rows(env, 'PRAGMA table_info(ops)').map(column => column.name))
      .toEqual(['id', 'at_ms', 'op', 'item_id', 'from_state', 'to_state', 'revision']);
  });

  it.each([
    ['text with spaces', 'the user said no'],
    ['capital letters', 'Retire'],
    ['an empty name', ''],
    ['a name over 32 characters', 'a'.repeat(33)],
  ])('refuses %s as an operation name and writes nothing', (_name, op) => {
    const env = setup();
    const before = dump(env);

    expect(commit(env, { items: [put('les-a')], ops: [{ op }] })).toMatchObject({ ok: false, error: { code: 'CURATION_SCHEMA' } });
    expect(dump(env)).toBe(before);
  });

  describe('at the row cap', () => {
    function fillOps(env: Env, count: number): void {
      raw(env, db => {
        const insert = db.prepare(`INSERT INTO ops (at_ms, op, item_id, revision) VALUES (?, 'curate', ?, 0)`);
        db.exec('BEGIN');
        for (let n = 1; n <= count; n++) insert.run(T0 + n, itemId('les-a'));
        db.exec('COMMIT');
      });
    }

    it('keeps the newest rows only: each op write removes the oldest rows by id', () => {
      const env = setup();
      fillOps(env, MAX_OPS_ROWS);

      good(commit(env, { ops: [{ op: 'curate' }, { op: 'curate' }, { op: 'curate' }] }));

      expect(rows(env, 'SELECT count(*) AS n, min(id) AS oldest, max(id) AS newest FROM ops'))
        .toEqual([{ n: MAX_OPS_ROWS, oldest: 4, newest: MAX_OPS_ROWS + 3 }]);
    });

    it('removes nothing while the table is under the cap', () => {
      const env = setup();
      fillOps(env, MAX_OPS_ROWS - 1);

      good(commit(env, { ops: [{ op: 'curate' }] }));

      expect(rows(env, 'SELECT count(*) AS n, min(id) AS oldest FROM ops')).toEqual([{ n: MAX_OPS_ROWS, oldest: 1 }]);
    });

    it('shrinks a table that is above the cap back to the cap in one write', () => {
      const env = setup();
      fillOps(env, MAX_OPS_ROWS + 50);

      good(commit(env, { ops: [{ op: 'curate' }] }));

      expect(rows(env, 'SELECT count(*) AS n, min(id) AS oldest FROM ops')).toEqual([{ n: MAX_OPS_ROWS, oldest: 52 }]);
    });
  });
});

describe('atomic commit (TP-7, TP-8)', () => {
  const TABLES = [
    'items', 'item_sources', 'history', 'history_sources', 'graveyard', 'graveyard_sources', 'signals', 'signal_keys',
    'outbox', 'ops', 'cursors', 'header_scan', 'session_scan', 'budgets', 'parked_batches', 'identity',
  ];

  function failWrites(env: Env, table: string): void {
    raw(env, db => {
      for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
        db.exec(`CREATE TRIGGER fault_${table}_${event} BEFORE ${event} ON ${table} BEGIN SELECT RAISE(ABORT, 'fault'); END`);
      }
    });
  }

  it('commits the whole plan when no fault happens, so each fault below hits a statement of that plan', () => {
    const env = baseline();
    expect(commitPlan(env.store, fullPlan(), limit)).toMatchObject({ ok: true });
  });

  it.each(TABLES)('leaves every table unchanged when a write to %s fails after the earlier writes', table => {
    const env = baseline();
    failWrites(env, table);
    const before = dump(env);

    expect(commitPlan(env.store, fullPlan(), limit)).toMatchObject({ ok: false, error: { code: 'CURATION_SCHEMA' } });
    expect(dump(env)).toBe(before);
  });

  it('rolls back every write when the plan returns a failure after the first write', () => {
    const env = baseline();
    const before = dump(env);
    const failing = { ...fullPlan(), ops: [{ op: 'curate' }, { op: 'Not Valid' }] };

    expect(commitPlan(env.store, failing, limit)).toMatchObject({ ok: false });
    expect(dump(env)).toBe(before);
    expect(commitPlan(env.store, fullPlan(), limit)).toMatchObject({ ok: true });
  });

  it('rolls back every write when the commit itself fails, and the store stays usable', () => {
    const env = baseline();
    const reader = second(env);
    const before = dump(env);
    // A reader that holds its read lock keeps the writer from the exclusive lock that a commit needs.
    const outcome = good(withTx(reader, { mode: 'read', deadline: limit }, tx => {
      tx.get('SELECT count(*) AS n FROM items');
      return ok(commitPlan(env.store, fullPlan(), deadlineIn(0)));
    }));

    expect(outcome).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    expect(dump(env)).toBe(before);
    expect(commitPlan(env.store, fullPlan(), limit)).toMatchObject({ ok: true });
  });
});

/** The busy timeouts of the writer lock steps. A writer first reads the purge debt in its own short read transaction. */
function writeLocks(calls: readonly BusyCall[]): readonly BusyCall[] {
  return calls.filter(([sql]) => sql === 'BEGIN IMMEDIATE');
}

describe('writer serialization (TP-12)', () => {
  it('makes a second writer wait only for its remaining deadline, then commits after the first ends', () => {
    const env = setup();
    const other = second(env);
    const waits = recordBusyTimeouts();
    const seen = good(withTx(env.store, { mode: 'write', deadline: limit }, tx => {
      tx.run(`INSERT INTO config (key, value) VALUES ('a', '1')`);
      const waitingFrom = waits.length;
      const started = performance.now();
      const waiting = commitPlan(other, plan({ ops: [{ op: 'pin' }] }), { remainingMs: () => 120 });
      const waited = performance.now() - started;
      const immediateFrom = waits.length;
      const immediate = commitPlan(other, plan({ ops: [{ op: 'pin' }] }), { remainingMs: () => 0 });
      return ok({
        waiting, waited, immediate,
        waitingWaits: writeLocks(waits.slice(waitingFrom, immediateFrom)),
        immediateWaits: writeLocks(waits.slice(immediateFrom)),
      });
    }));

    expect(seen.waiting).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    // The wait is real. The limits are loose: SQLite sums its planned sleeps and reads no clock.
    expect(seen.waited).toBeGreaterThanOrEqual(100);
    expect(seen.waited).toBeLessThan(10_000);
    expect(seen.waitingWaits).toEqual([['BEGIN IMMEDIATE', 120]]);
    expect(seen.immediate).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    expect(seen.immediateWaits).toEqual([['BEGIN IMMEDIATE', 0]]);
    expect(commitPlan(other, plan({ ops: [{ op: 'pin' }] }), limit)).toMatchObject({ ok: true });
    expect(rows(env, 'SELECT count(*) AS n FROM ops')).toEqual([{ n: 1 }]);
  });

  it('serializes two writers so each commit sees the revision that the other left', () => {
    const env = setup();
    const other = second(env);

    expect(good(commitPlan(env.store, plan({ ops: [{ op: 'pin' }] }), limit)).revision).toBe(1);
    expect(commitPlan(other, plan({ guard: { generation: 1, storeRevision: 0 }, ops: [{ op: 'pin' }] }), limit))
      .toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
    expect(good(commitPlan(other, plan({ guard: { generation: 1, storeRevision: 1 }, ops: [{ op: 'pin' }] }), limit)).revision).toBe(2);
  });
});

describe('applyUserMutation', () => {
  const run = (env: Env, mutation: UserMutation, slug = 'les-a', generation = 1) =>
    applyUserMutation(env.store, { mutation, itemId: itemId(slug), nowMs: T0 + 20, generation }, limit);

  it.each([
    ['pin', { state: 'active' }, { state: 'active', pinned: 1 }, { from_state: 'active', to_state: 'active' }],
    ['unpin', { state: 'active', pinned: true }, { state: 'active', pinned: 0 }, { from_state: 'active', to_state: 'active' }],
    ['retire', { state: 'active' }, { state: 'retired', pinned: 0 }, { from_state: 'active', to_state: 'retired' }],
    ['accept', { state: 'candidate' }, { state: 'active', pinned: 0 }, { from_state: 'candidate', to_state: 'active' }],
    ['restore', { state: 'retired' }, { state: 'active', pinned: 0 }, { from_state: 'retired', to_state: 'active' }],
  ] as const)('%s changes the item and records one text-free operation', (mutation, from, to, states) => {
    const env = setup();
    seed(env, [{ slug: 'les-a', ...from, sources: [[SESSION_A, false]] }]);
    const outcome = good(run(env, mutation));

    expect(outcome).toMatchObject({ changed: true, revision: 1 });
    expect(outcome.item).not.toHaveProperty('revision');
    expect(rows(env, 'SELECT state, pinned, revision FROM items')).toEqual([{ ...to, revision: 2 }]);
    expect(rows(env, 'SELECT at_ms, op, item_id, from_state, to_state, revision FROM ops')).toEqual([{
      at_ms: T0 + 20, op: mutation, item_id: itemId('les-a'), ...states, revision: 1,
    }]);
  });

  it('sets the activation time when it accepts a candidate', () => {
    const env = setup();
    seed(env, [{ slug: 'les-a', state: 'candidate', sources: [[SESSION_A, false]] }]);
    good(run(env, 'accept'));

    expect(rows(env, 'SELECT active_since_ms FROM items')).toEqual([{ active_since_ms: T0 + 20 }]);
    expect(good(readSnapshot(env.store, { deadline: limit })).budgets.reviewClockMs).toBe(T0 + 20);

    good(run(env, 'retire'));
    expect(good(readSnapshot(env.store, { deadline: limit })).budgets.reviewClockMs).toBeNull();
  });

  it('changes nothing and records no operation when the pin state already matches', () => {
    const env = setup();
    seed(env, [{ slug: 'les-a', state: 'active', pinned: true, sources: [[SESSION_A, false]] }]);
    raw(env, db => db.prepare("UPDATE items SET look = 'kept' WHERE id = ?").run(itemId('les-a')));
    const before = dump(env);

    expect(good(run(env, 'pin'))).toMatchObject({ changed: false, revision: 0 });
    expect(dump(env)).toBe(before);
  });

  it('applies the core rules: a refused transition or a cap writes nothing', () => {
    const env = setup();
    seed(env, [
      { slug: 'les-a', state: 'active', sources: [[SESSION_A, false]] },
      { slug: 'les-r', state: 'retired', sources: [[SESSION_A, false]] },
      { slug: 'les-p', state: 'promoted', sources: [[SESSION_A, false]] },
    ]);
    const before = dump(env);

    expect(run(env, 'accept')).toMatchObject({ ok: false, error: { code: 'CURATION_TRANSITION' } });
    expect(run(env, 'pin', 'les-r')).toMatchObject({ ok: false, error: { code: 'CURATION_TRANSITION' } });
    expect(run(env, 'retire', 'les-p')).toMatchObject({ ok: false, error: { code: 'CURATION_TRANSITION' } });
    expect(run(env, 'retire', 'les-missing')).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(dump(env)).toBe(before);
  });

  it('refuses a promotion at this entry, because only the promotion steps create the skill folder', () => {
    const env = setup();
    seed(env, [{ slug: 'les-a', state: 'active', sources: [[SESSION_A, false]] }]);
    const before = dump(env);

    expect(run(env, 'promote')).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(dump(env)).toBe(before);
  });

  it('refuses an accept at the active cap without eviction', () => {
    const env = setup();
    seed(env, [
      ...Array.from({ length: 10 }, (_unused, n) => ({
        slug: `dec-${String(n).padStart(2, '0')}`, type: 'decision' as const, sources: [[SESSION_A, false]] as const,
      })),
      { slug: 'dec-new', type: 'decision', state: 'candidate', sources: [[SESSION_A, false]] },
    ]);
    const before = dump(env);

    expect(run(env, 'accept', 'dec-new')).toMatchObject({ ok: false, error: { code: 'CURATION_LIMIT' } });
    expect(dump(env)).toBe(before);
  });

  it('lets a user retire a pinned item', () => {
    const env = setup();
    seed(env, [{ slug: 'les-a', state: 'active', pinned: true, sources: [[SESSION_A, false]] }]);

    expect(good(run(env, 'retire')).item).toMatchObject({ state: 'retired', pinned: true });
  });

  it('refuses a stale generation and a disabled identity', () => {
    const env = setup();
    seed(env, [{ slug: 'les-a', state: 'active', sources: [[SESSION_A, false]] }]);

    expect(run(env, 'retire', 'les-a', 0)).toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
    raw(env, db => { db.exec('UPDATE identity SET enabled = 0'); });
    expect(run(env, 'retire')).toMatchObject({ ok: false, error: { code: 'NOT_ACTIVE' } });
    expect(rows(env, 'SELECT state FROM items')).toEqual([{ state: 'active' }]);
  });
});

describe('review state (amendment L-1)', () => {
  it('reads no review time and no due flag in a new store, then sets both through the planner', () => {
    const env = setup();
    expect(good(readReviewState(env.store, limit))).toEqual({ lastReviewMs: null, reviewDue: false });

    const receipt = good(setReviewState(env.store, { generation: 1, nowMs: T0, lastReviewMs: T0, reviewDue: true }, limit));
    expect(receipt).toEqual({ revision: 1, changed: true });
    expect(good(readReviewState(env.store, limit))).toEqual({ lastReviewMs: T0, reviewDue: true });

    good(setReviewState(env.store, { generation: 1, nowMs: T0 + 1, reviewDue: false }, limit));
    expect(good(readReviewState(env.store, limit))).toEqual({ lastReviewMs: T0, reviewDue: false });
    expect(revision(env)).toBe(2);
  });

  it('keeps both fields and the revision when the write is stale', () => {
    const env = setup();

    expect(setReviewState(env.store, { generation: 9, nowMs: T0, lastReviewMs: T0, reviewDue: true }, limit))
      .toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
    expect(good(readReviewState(env.store, limit))).toEqual({ lastReviewMs: null, reviewDue: false });
    expect(revision(env)).toBe(0);
  });
});

describe('review sources (AC-19)', () => {
  it('reads at most the asked count of links for each item, live links first and then the highest event numbers', () => {
    const env = setup();
    seed(env, [{ slug: 'alpha' }, { slug: 'beta' }, { slug: 'empty' }]);
    raw(env, db => {
      const insert = db.prepare('INSERT INTO item_sources (item_id, session_id, seq, gone) VALUES (?, ?, ?, ?)');
      insert.run(itemId('alpha'), sid(1), 50, 1);
      insert.run(itemId('alpha'), sid(2), 3, 0);
      insert.run(itemId('alpha'), sid(3), 9, 0);
      insert.run(itemId('alpha'), sid(4), 9, 0);
      insert.run(itemId('beta'), sid(1), 2, 1);
    });

    const found = good(readReviewSources(env.store, [itemId('alpha'), itemId('beta'), itemId('empty')], 2, limit));

    expect(found.get(itemId('alpha'))).toEqual([
      { sessionId: sid(4), seq: 9, gone: false }, { sessionId: sid(3), seq: 9, gone: false },
    ]);
    expect(found.get(itemId('beta'))).toEqual([{ sessionId: sid(1), seq: 2, gone: true }]);
    expect(found.get(itemId('empty'))).toEqual([]);
  });

  it('refuses more items than a snapshot holds', () => {
    const env = setup();
    const many = Array.from({ length: MAX_SNAPSHOT_ITEMS + 1 }, (_, index) => itemId(`item${index}`));

    expect(readReviewSources(env.store, many, 2, limit)).toMatchObject({ ok: false, error: { code: 'CURATION_LIMIT' } });
  });
});

// ---- claims, model slots and the spawn stamp ----

const MIN = 60_000;
const OWNER_A = 'owner-a-0123456789';
const OWNER_B = 'owner-b-0123456789';
const EXTRACT_WORK = { mode: 'extract', keys: [`${sid(1)}#1`],
  ranges: [{ sessionId: sid(1), fromSeq: 1, toSeq: 1, userSeqs: [1] }] } as const;


function claim(env: Env, over: Partial<ClaimRequest> = {}, store: Store = env.store) {
  return claimStore(store, {
    nowMs: T0, pid: 4242, generation: 1, reserveSlot: false, newToken: () => OWNER_A, ...over,
  }, limit);
}

function beat(env: Env, token: string, nowMs: number, generation = 1) {
  return heartbeatClaim(env.store, { token, generation, nowMs }, limit);
}

describe('claimStore', () => {
  it('grants a claim with the injected token and the install generation, and keeps the revision', () => {
    const env = setup();
    const grant = good(claim(env));

    expect(grant).toEqual({ token: OWNER_A, generation: 1, revision: 0, takenOver: false, slotId: null });
    expect(rows(env, 'SELECT token, generation, pid, claimed_ms, heartbeat_ms, revision FROM claims')).toEqual([
      { token: OWNER_A, generation: 1, pid: 4242, claimed_ms: T0, heartbeat_ms: T0, revision: 0 },
    ]);
    expect(good(readSnapshot(env.store, { deadline: limit })).claim)
      .toEqual({ generation: 1, pid: 4242, claimedMs: T0, heartbeatMs: T0 });
    expect(revision(env)).toBe(0);
  });

  it('refuses a second claim while the heartbeat is fresh and takes over at exactly 900 seconds (TP-72)', () => {
    const env = setup();
    const first = good(claim(env));
    expect(claim(env, { nowMs: T0 + CLAIM_STALE_MS - 1, newToken: () => OWNER_B })).toMatchObject({
      ok: false, error: { code: 'CURATION_CLAIM_HELD' },
    });

    const second = good(claim(env, { nowMs: T0 + CLAIM_STALE_MS, newToken: () => OWNER_B }));
    expect(second).toMatchObject({ token: OWNER_B, takenOver: true });
    expect(beat(env, first.token, T0 + CLAIM_STALE_MS)).toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
    expect(commit(env, { guard: { generation: 1, claimToken: first.token }, ops: [{ op: 'pin' }] }))
      .toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
    expect(commit(env, { guard: { generation: 1, claimToken: second.token }, ops: [{ op: 'pin' }] })).toMatchObject({ ok: true });
  });

  it('counts the 900 seconds from the last heartbeat', () => {
    const env = setup();
    const grant = good(claim(env));
    good(beat(env, grant.token, T0 + 800_000));

    expect(claim(env, { nowMs: T0 + 800_000 + CLAIM_STALE_MS - 1, newToken: () => OWNER_B })).toMatchObject({
      ok: false, error: { code: 'CURATION_CLAIM_HELD' },
    });
    expect(good(claim(env, { nowMs: T0 + 800_000 + CLAIM_STALE_MS, newToken: () => OWNER_B })).takenOver).toBe(true);
  });

  it('treats a heartbeat that lies far in the future as stale, and a small skew as live', () => {
    const env = setup();
    good(claim(env));
    raw(env, db => { db.prepare('UPDATE claims SET heartbeat_ms = ?').run(T0 + 100_000); });
    expect(claim(env, { newToken: () => OWNER_B })).toMatchObject({ ok: false, error: { code: 'CURATION_CLAIM_HELD' } });

    raw(env, db => { db.prepare('UPDATE claims SET heartbeat_ms = ?').run(T0 + CLAIM_STALE_MS); });
    expect(good(claim(env, { newToken: () => OWNER_B })).takenOver).toBe(true);
  });

  it('replaces at once a claim of an older install generation', () => {
    const env = setup();
    raw(env, db => {
      db.prepare(`INSERT INTO claims (id, token, generation, pid, claimed_ms, heartbeat_ms, revision)
        VALUES (1, 'old-generation-claim-0', 0, 7, ?, ?, 0)`).run(T0, T0);
    });

    expect(good(claim(env, { newToken: () => OWNER_B }))).toMatchObject({ takenOver: true, token: OWNER_B });
  });

  it.each([
    ['an old generation', 'SELECT 1', { generation: 0 }, 'CURATION_STALE'],
    ['a disabled identity', 'UPDATE identity SET enabled = 0', {}, 'NOT_ACTIVE'],
    ['a foreign project', `UPDATE identity SET project = '${OTHER_ID}'`, {}, 'CURATION_STORE_FOREIGN'],
  ])('refuses a claim for %s and writes nothing', (_name, statement, over, code) => {
    const env = setup();
    raw(env, db => { db.exec(statement); });
    const before = dump(env);

    expect(claim(env, { reserveSlot: true, ...over })).toMatchObject({ ok: false, error: { code } });
    expect(dump(env)).toBe(before);
  });

  it.each([
    ['a source that throws', () => { throw new Error('no entropy'); }, 'INTERNAL'],
    ['a short token', () => 'short', 'BAD_INPUT'],
    ['a token with other characters', () => 'owner a 0123456789!', 'BAD_INPUT'],
    ['a token over 64 characters', () => 'a'.repeat(65), 'BAD_INPUT'],
  ])('refuses %s from the random source', (_name, newToken, code) => {
    const env = setup();
    const before = dump(env);

    expect(claim(env, { newToken })).toMatchObject({ ok: false, error: { code } });
    expect(dump(env)).toBe(before);
  });

  it('refuses a request with a negative time or a pid below one', () => {
    const env = setup();

    expect(claim(env, { nowMs: -1 })).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(claim(env, { pid: 0 })).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
  });

  it('lets a drain-only worker claim during a purge, and refuses a model run then', () => {
    const env = setup();
    raw(env, db => {
      db.prepare('INSERT INTO pending_purges (token, session_id, created_ms) VALUES (?, ?, 1)').run(PURGE_TOKEN, sid(1));
    });
    const before = dump(env);

    expect(claim(env, { reserveSlot: true })).toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_PENDING' } });
    expect(dump(env)).toBe(before);
    expect(claim(env, { reserveSlot: false })).toMatchObject({ ok: true });
  });

  it('releases a claim for its owner only', () => {
    const env = setup();
    const grant = good(claim(env));

    expect(releaseClaim(env.store, { token: OWNER_B, generation: 1 }, limit)).toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
    good(releaseClaim(env.store, grant, limit));
    expect(rows(env, 'SELECT count(*) AS n FROM claims')).toEqual([{ n: 0 }]);
    expect(releaseClaim(env.store, grant, limit)).toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
    expect(good(claim(env, { newToken: () => OWNER_B })).takenOver).toBe(false);
  });

  it('refuses a heartbeat for an old generation and for a disabled identity', () => {
    const env = setup();
    const grant = good(claim(env));

    expect(beat(env, grant.token, T0 + 1, 0)).toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
    raw(env, db => { db.exec('UPDATE identity SET enabled = 0'); });
    expect(beat(env, grant.token, T0 + 1)).toMatchObject({ ok: false, error: { code: 'NOT_ACTIVE' } });
  });
});

describe('randomToken', () => {
  it('returns distinct tokens that the claim accepts', () => {
    const [first, second] = [randomToken(), randomToken()];

    expect(first).not.toBe(second);
    expect(first).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(good(claim(setup(), { newToken: randomToken })).token).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
  });
});

describe('model slots (TP-76)', () => {
  const withSlot = (env: Env, nowMs: number, token = OWNER_A) => claim(env, { nowMs, reserveSlot: true, newToken: () => token });

  it('reserves a slot in the claim transaction under the claim token', () => {
    const env = setup();
    const grant = good(withSlot(env, T0));

    expect(grant.slotId).toBe(1);
    expect(rows(env, 'SELECT reserved_ms, token, state FROM slots')).toEqual([{ reserved_ms: T0, token: OWNER_A, state: 'reserved' }]);
    expect(good(claim(setup())).slotId).toBeNull();
  });

  it('allows one model run per 30 minutes and rechecks the limit in the claim transaction', () => {
    const env = setup();
    const other = second(env);
    const first = good(withSlot(env, T0));
    good(releaseClaim(env.store, first, limit));
    const before = dump(env);

    expect(withSlot(env, T0 + SPAWN_WINDOW_MS - 1, OWNER_B)).toMatchObject({ ok: false, error: { code: 'CURATION_SLOT_LIMIT' } });
    expect(claim(env, { nowMs: T0 + MIN, reserveSlot: true, newToken: () => OWNER_B }, other))
      .toMatchObject({ ok: false, error: { code: 'CURATION_SLOT_LIMIT' } });
    expect(dump(env)).toBe(before);
    expect(good(withSlot(env, T0 + SPAWN_WINDOW_MS, OWNER_B)).slotId).toBe(2);
  });

  it('drops expired slot rows without a daily limit', () => {
    const env = setup();
    for (let n = 0; n < 10; n++) {
      good(releaseClaim(env.store, good(withSlot(env, T0 + n * 31 * MIN)), limit));
    }

    const eleventh = good(withSlot(env, T0 + 10 * 31 * MIN, OWNER_B));
    expect(rows(env, 'SELECT count(*) AS n FROM slots')).toEqual([{ n: 11 }]);
    good(releaseClaim(env.store, eleventh, limit));
    good(withSlot(env, T0 + SLOT_DAY_MS, OWNER_B));
    expect(rows(env, 'SELECT count(*) AS n FROM slots')).toEqual([{ n: 11 }]);
    expect(rows(env, 'SELECT min(reserved_ms) AS first FROM slots')).toEqual([{ first: T0 + 31 * MIN }]);
  });

  it('does not use a reservation if the dispatch time falls inside a closed window', () => {
    const env = setup();
    const first = good(withSlot(env, T0));
    good(markSlotUsed(env.store, first, limit, { nowMs: T0 }, EXTRACT_WORK));
    good(releaseClaim(env.store, first, limit));
    const next = good(withSlot(env, T0 + SPAWN_WINDOW_MS, OWNER_B));
    expect(markSlotUsed(env.store, next, limit, { nowMs: T0 + MIN }, EXTRACT_WORK))
      .toMatchObject({ ok: false, error: { code: 'CURATION_SLOT_LIMIT' } });
  });

  it('frees an unused slot so that it no longer counts', () => {
    const env = setup();
    const grant = good(withSlot(env, T0));

    expect(good(freeSlot(env.store, grant, limit))).toEqual({ freed: true });
    expect(good(freeSlot(env.store, grant, limit))).toEqual({ freed: false });
    good(releaseClaim(env.store, grant, limit));
    expect(good(withSlot(env, T0 + MIN, OWNER_B)).slotId).toBe(2);
  });

  it('keeps a used slot counted and refuses to free it', () => {
    const env = setup();
    const grant = good(withSlot(env, T0));

    expect(good(markSlotUsed(env.store, grant, limit, { nowMs: T0 }, EXTRACT_WORK))).toMatchObject({ used: true, count: 1 });
    expect(good(freeSlot(env.store, grant, limit))).toEqual({ freed: false });
    good(releaseClaim(env.store, grant, limit));
    expect(withSlot(env, T0 + MIN, OWNER_B)).toMatchObject({ ok: false, error: { code: 'CURATION_SLOT_LIMIT' } });
  });

  it('changes a slot only for the live claim owner', () => {
    const env = setup();
    good(withSlot(env, T0));

    expect(freeSlot(env.store, { token: OWNER_B, generation: 1 }, limit)).toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
    expect(markSlotUsed(env.store, { token: OWNER_B, generation: 1 }, limit, { nowMs: T0 }, EXTRACT_WORK)).toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
    expect(rows(env, 'SELECT state FROM slots')).toEqual([{ state: 'reserved' }]);
  });

  it('keeps the slot of a dead owner counted after a takeover', () => {
    const env = setup();
    good(withSlot(env, T0));

    expect(withSlot(env, T0 + CLAIM_STALE_MS, OWNER_B)).toMatchObject({ ok: false, error: { code: 'CURATION_SLOT_LIMIT' } });
    expect(good(withSlot(env, T0 + SPAWN_WINDOW_MS, OWNER_B))).toMatchObject({ takenOver: true, slotId: 2 });
  });
});

describe('spawn stamp (TP-75)', () => {
  const advance = (env: Env, over: Partial<Parameters<typeof advanceSpawnStamp>[1]> = {}, store: Store = env.store) =>
    advanceSpawnStamp(store, { nowMs: T0, generation: 1, expectedStampMs: 0, bypassWindow: false, ...over }, limit);

  it('reads the gate that a hook needs without loading any item', () => {
    const env = setup();
    expect(good(readSpawnGate(env.store, limit))).toEqual({
      enabled: true, generation: 1, revision: 0, pendingPurge: false, stampMs: 0,
    });
    raw(env, db => {
      db.prepare('INSERT INTO pending_purges (token, session_id, created_ms) VALUES (?, ?, 1)').run(PURGE_TOKEN, sid(1));
    });
    expect(good(readSpawnGate(env.store, limit)).pendingPurge).toBe(true);
  });

  it('advances the stamp once when two hooks read the same stamp', () => {
    const env = setup();
    const other = second(env);

    expect(good(advance(env))).toEqual({ advanced: true, stampMs: T0 });
    expect(good(advance(env, { nowMs: T0 + 5 }, other))).toEqual({ advanced: false, stampMs: T0 });
    expect(rows(env, 'SELECT spawn_stamp_ms FROM budgets')).toEqual([{ spawn_stamp_ms: T0 }]);
    expect(revision(env)).toBe(0);
  });

  it('keeps the 30-minute window, and a pending purge starts work outside it', () => {
    const env = setup();
    good(advance(env));

    expect(good(advance(env, { nowMs: T0 + SPAWN_WINDOW_MS - 1, expectedStampMs: T0 }))).toEqual({ advanced: false, stampMs: T0 });
    expect(good(advance(env, { nowMs: T0 + 1, expectedStampMs: T0, bypassWindow: true }))).toEqual({ advanced: true, stampMs: T0 + 1 });
    expect(good(advance(env, { nowMs: T0 + 1 + SPAWN_WINDOW_MS, expectedStampMs: T0 + 1 }))).toEqual({
      advanced: true, stampMs: T0 + 1 + SPAWN_WINDOW_MS,
    });
  });

  it('opens a window that a clock moved far back could otherwise hold shut', () => {
    const env = setup();
    good(advance(env, { nowMs: T0 + 3 * SPAWN_WINDOW_MS }));

    expect(good(advance(env, { expectedStampMs: T0 + 3 * SPAWN_WINDOW_MS })).advanced).toBe(true);
  });

  it.each([
    ['an old generation', 'SELECT 1', { generation: 0 }, 'CURATION_STALE'],
    ['a disabled identity', 'UPDATE identity SET enabled = 0', {}, 'NOT_ACTIVE'],
  ])('leaves the stamp alone for %s', (_name, statement, over, code) => {
    const env = setup();
    raw(env, db => { db.exec(statement); });

    expect(advance(env, over)).toMatchObject({ ok: false, error: { code } });
    expect(rows(env, 'SELECT spawn_stamp_ms FROM budgets')).toEqual([{ spawn_stamp_ms: 0 }]);
  });
});

describe('claim bookkeeping and the revision fence (TP-71)', () => {
  it('lets a worker commit at the revision it packed at after heartbeats, a used slot and a spawn stamp', () => {
    const env = setup();
    seed(env, [{ slug: 'les-a', state: 'active', sources: [[SESSION_A, false]] }]);
    const grant = good(claim(env, { reserveSlot: true }));
    const packedAt = good(readSnapshot(env.store, { deadline: limit })).identity.revision;
    for (const step of [1, 2, 3]) good(beat(env, grant.token, T0 + step * 30_000));
    good(markSlotUsed(env.store, grant, limit, { nowMs: T0 }, EXTRACT_WORK));
    good(advanceSpawnStamp(second(env), { nowMs: T0 + 5, generation: 1, expectedStampMs: 0, bypassWindow: false }, limit));
    const guard: WriteGuard = { generation: 1, claimToken: grant.token, storeRevision: packedAt, noPendingPurge: true };

    expect(good(verifyGuard(env.store, guard, limit)).revision).toBe(packedAt);
    expect(commit(env, { guard, ops: [{ op: 'curate' }] })).toMatchObject({ ok: true, value: { revision: packedAt + 1 } });
  });

  it('refuses the commit after any item mutation since the batch was packed', () => {
    const env = setup();
    seed(env, [{ slug: 'les-a', state: 'active', sources: [[SESSION_A, false]] }]);
    const grant = good(claim(env));
    const packedAt = good(readSnapshot(env.store, { deadline: limit })).identity.revision;
    good(applyUserMutation(env.store, { mutation: 'pin', itemId: itemId('les-a'), nowMs: T0, generation: 1 }, limit));

    expect(commit(env, { guard: { generation: 1, claimToken: grant.token, storeRevision: packedAt }, ops: [{ op: 'curate' }] }))
      .toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
  });
});

it('writes and reads the new fields without changes from a patch that omits them', () => {
  const env = setup();
  good(commit(env, { items: [put('old', { state: 'active', activeSinceMs: T0 })] }));
  const move = { sessionId: sid(1), scanSeq: 2, deliverSeq: 1, userEvents: 1 };
  good(commit(env, {
    items: [{ ...put('new'), kind: 'put', item: ruleItem('new'), look: 'ready', replaces: itemId('old') }],
    cursors: { sessions: [{ ...move, chars: 16, oldestMs: T0 }] },
    budget: { sideRuns: 2, reviewClockMs: T0, reviewNew: 1 },
  }));
  good(commit(env, { items: [put('new')], cursors: { sessions: [move] }, budget: { reviewDue: true } }));
  const snapshot = good(readSnapshot(env.store, { deadline: limit, sessions: [sid(1)] }));
  expect(snapshot.items.find(({ id }) => id === itemId('new'))).toMatchObject({ look: 'ready', replaces: itemId('old') });
  expect(snapshot.sessions[0]).toMatchObject({ chars: 16, oldestMs: T0 });
  expect(snapshot.budgets).toMatchObject({ sideRuns: 2, reviewClockMs: T0, reviewNew: 1 });
});

it('counts, refunds and removes attempts without changing a different mode', async () => {
  const storeFns = await import('../src/shell/store.js');
  const { store } = setup();
  const result = withTx(store, { mode: 'write', deadline: limit }, tx => {
    expect(good(storeFns.readAttempt(tx, 'check', 'note'))).toBeNull();
    good(storeFns.addAttempt(tx, 'review', 'note', T0));
    good(storeFns.addAttempt(tx, 'check', 'note', T0));
    good(storeFns.addAttempt(tx, 'check', 'note', T0 + 1));
    expect(good(storeFns.readAttempt(tx, 'check', 'note'))).toEqual({ count: 2, updatedMs: T0 + 1 });
    good(storeFns.takeBackAttempt(tx, 'check', 'note', T0 + 2));
    expect(good(storeFns.readAttempt(tx, 'check', 'note'))).toEqual({ count: 1, updatedMs: T0 + 2 });
    good(storeFns.takeBackAttempt(tx, 'check', 'note', T0 + 3));
    expect(good(storeFns.readAttempt(tx, 'check', 'note'))).toBeNull();
    good(storeFns.deleteAttempt(tx, 'review', 'note'));
    return storeFns.readAttempt(tx, 'review', 'note');
  });
  expect(result).toEqual(ok(null));
});

it('saves the latest extract range and restores the previous range on refund', async () => {
  const { addAttempt, readAttempt, takeBackAttempt } = await import('../src/shell/store.js');
  const { store } = setup();
  const key = `${sid(1)}#1`;
  const first = [{ sessionId: sid(1), fromSeq: 1, toSeq: 2, userSeqs: [1] }];
  const next = [{ sessionId: sid(1), fromSeq: 1, toSeq: 3, userSeqs: [1, 3] }];
  good(withTx(store, { mode: 'write', deadline: limit }, tx => {
    good(addAttempt(tx, 'extract', key, T0, first));
    good(addAttempt(tx, 'extract', key, T0 + 1, next));
    expect(good(readAttempt(tx, 'extract', key))).toMatchObject({ count: 2, ranges: next });
    good(takeBackAttempt(tx, 'extract', key, T0 + 2, first));
    expect(good(readAttempt(tx, 'extract', key))).toMatchObject({ count: 1, ranges: first });
    return ok(undefined);
  }));
});

it.each([
  ['non-object entries', ['invalid']],
  ['unknown fields', [{ sessionId: sid(1), fromSeq: 1, toSeq: 2, userSeqs: [1], extra: 'invalid' }]],
  ['reversed bounds', [{ sessionId: sid(1), fromSeq: 2, toSeq: 1, userSeqs: [1] }]],
  ['a duplicate session', Array.from({ length: 2 }, () => ({ sessionId: sid(1), fromSeq: 1, toSeq: 2, userSeqs: [1] }))],
  ['a user sequence outside the range', [{ sessionId: sid(1), fromSeq: 1, toSeq: 2, userSeqs: [3] }]],
  ['user sequences out of order', [{ sessionId: sid(1), fromSeq: 1, toSeq: 2, userSeqs: [2, 1] }]],
  ['a duplicate user sequence', [{ sessionId: sid(1), fromSeq: 1, toSeq: 2, userSeqs: [1, 1] }]],
])('refuses a stored attempt with %s', async (_, ranges) => {
  const { readAttempt } = await import('../src/shell/store.js');
  const { store } = setup();
  const key = `${sid(1)}#1`;
  const result = withTx(store, { mode: 'write', deadline: limit }, tx => {
    tx.run("INSERT INTO attempts (mode, key, count, updated_ms, ranges) VALUES ('extract', ?, 1, ?, ?)", key, T0, JSON.stringify(ranges));
    return readAttempt(tx, 'extract', key);
  });
  expect(result).toMatchObject({ ok: false, error: { code: 'CURATION_STORE_FOREIGN' } });
});
