import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { ok, parseSessionId } from '@internal/contract';
import type { SessionId } from '@internal/contract';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShellResult } from '../src/core/errors.js';
import { applyUserAction } from '../src/core/rules.js';
import type { ItemState } from '../src/core/rules.js';
import { parseItemId } from '../src/core/schema.js';
import type { ItemId, ItemType } from '../src/core/schema.js';
import { closeStore, createStore, deadlineIn, openStore, withTx } from '../src/shell/db.js';
import type { Store, StoreOptions } from '../src/shell/db.js';
import { readActiveIndex, readSnapshot } from '../src/shell/store.js';
import { OTHER_ID } from '../../../tests/helpers/archive-project.js';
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
  for (const store of opened.splice(0)) closeStore(store);
});

function good<T>(result: ShellResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

function itemId(slug: string): ItemId {
  return good(parseItemId(`${slug}-abc123`));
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
    expect(snapshot.counts).toEqual({ active: { decision: 0, pitfall: 0, lesson: 0 }, candidates: 0 });
    expect(snapshot.items).toEqual([]);
    expect(snapshot.header).toEqual({ position: 0, upper: null });
    expect(snapshot.budgets).toEqual({
      spawnStampMs: 0, failureCount: 0, failureKey: null, backoffUntilMs: 0, maintenanceMs: null,
      lastReviewMs: null, reviewDue: false,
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

    expect(snapshot.counts).toEqual({ active: { decision: 1, pitfall: 1, lesson: 0 }, candidates: 1 });
    expect(snapshot.items.map(item => item.id).sort()).toEqual(['dec-a-abc123', 'les-a-abc123', 'les-b-abc123', 'pit-a-abc123']);
    const decision = snapshot.items.find(item => item.id === itemId('dec-a'));
    expect(decision).toEqual({
      id: itemId('dec-a'), state: 'active', pinned: false, createdAtMs: T0, activeSinceMs: T0 - 5,
      fields: { type: 'decision', title: 'Title dec-a', line: 'Line dec-a', body: 'Body text', why: 'Why text' },
      sources: [{ sessionId: sid(1), gone: false }, { sessionId: sid(2), gone: true }],
      revision: 1, updatedAtMs: T0, lastUsedAtMs: T0 - 1, contradictionSessions: [sid(2)],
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
    const snapshot = good(readSnapshot(env.store, { deadline: limit }));

    expect([...snapshot.cursors]).toEqual([['delivered', 40], ['published', 41]]);
    expect(snapshot.header).toEqual({ position: 7, upper: 9 });
    expect(snapshot.sessions).toEqual([{ sessionId: sid(1), scanSeq: 5, deliverSeq: 4, userEvents: 3, updatedAtMs: 99 }]);
    expect(snapshot.budgets).toEqual({
      spawnStampMs: 11, failureCount: 2, failureKey: 'range-a', backoffUntilMs: 12, maintenanceMs: 13,
      lastReviewMs: 14, reviewDue: true,
    });
    expect(snapshot.claim).toEqual({ generation: 1, pid: 4242, claimedMs: 21, heartbeatMs: 22 });
    expect(JSON.stringify(snapshot)).not.toContain('claim-token');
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
    { slug: 'dec-old', type: 'decision', createdMs: T0 - 800, lastUsedMs: T0 - 100 },
    { slug: 'dec-new', type: 'decision', createdMs: T0 - 800, activeSinceMs: T0 - 50 },
    { slug: 'pin-les', type: 'lesson', pinned: true, createdMs: T0 - 999 },
    { slug: 'cand-a', type: 'decision', state: 'candidate' },
    { slug: 'dep-a', type: 'decision', state: 'deprecated' },
    { slug: 'ret-a', type: 'decision', state: 'retired' },
  ];

  it('returns only active items: pinned first, then decisions, pitfalls and lessons, newest use first', () => {
    const env = setup();
    seed(env, ranked);
    const index = good(readActiveIndex(env.store, limit));

    expect(index.map(item => item.id)).toEqual([
      itemId('pin-les'), itemId('dec-new'), itemId('dec-old'), itemId('pit-a'), itemId('les-new'), itemId('les-old'),
    ]);
  });

  it('carries only the ranked fields and no body, reason or history', () => {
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
      lastUsedAtMs: T0, activeSinceMs: T0 - 1,
    });
    expect(JSON.stringify(entry)).not.toMatch(/Body|Why|Old/);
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
