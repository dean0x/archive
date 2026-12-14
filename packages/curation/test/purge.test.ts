import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, parseSessionId } from '@internal/contract';
import type { Citation, SessionId } from '@internal/contract';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShellResult } from '../src/core/errors.js';
import { parseForgetSessions, parseMatchRequest, planDeletions } from '../src/core/purge.js';
import type { RuleItem } from '../src/core/rules.js';
import { parseItemId } from '../src/core/schema.js';
import type { ItemId } from '../src/core/schema.js';
import { closeStore, createStore } from '../src/shell/db.js';
import type { Store, StoreOptions } from '../src/shell/db.js';
import { archive } from '../src/shell/ports.js';
import { purgeItems, purgeSessions, settlePurgeDebt } from '../src/shell/purge-tx.js';
import type { PurgeEnv, StagePort } from '../src/shell/purge-tx.js';
import { commitPlan, readSnapshot } from '../src/shell/store.js';
import type { CommitPlan, ItemWrite } from '../src/shell/store.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import type { TestProject } from './fixtures/env.js';

useHomeTrap();

const limit = { remainingMs: () => 2_000 };
const options: StoreOptions = { deadline: limit };
const T0 = 1_700_000_000_000;
// A distinctive string that no stored value can hold by chance. Byte scans look for it.
const MARKER = 'zq-purge-marker-7f3a91';
const KEEP = 'zq-keep-marker-52c0de';
const S1 = 1;
const S2 = 2;
const S3 = 3;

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
  const parsed = parseSessionId(`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
  if (!parsed.ok) throw new Error('bad session id');
  return parsed.value;
}

function cite(session: number, seq = 1): Citation {
  return { sessionId: sid(session), seq };
}

function setup(): Env {
  const project = createTestProject();
  const store = good(createStore(project.project, options));
  opened.push(store);
  return { ...project, dbPath: join(project.curationDir, 'curation.db'), store };
}

function raw<T>(env: Env, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(env.dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    return run(db);
  } finally {
    db.close();
  }
}

function rows(env: Env, sql: string): readonly Record<string, unknown>[] {
  return raw(env, db => db.prepare(sql).all());
}

function count(env: Env, table: string, where = '1 = 1'): number {
  return Number(rows(env, `SELECT count(*) AS n FROM ${table} WHERE ${where}`)[0]?.n);
}

function fieldsOf(slug: string, mark: string, title = `Title ${mark}`) {
  return { type: 'lesson', title, line: `Line ${slug}`, body: `Body ${mark}`, why: `Why ${mark}` } as const;
}

function ruleItem(slug: string, mark: string, sessions: readonly number[], over: Partial<RuleItem> = {}): RuleItem {
  return {
    id: itemId(slug), state: 'active', fields: fieldsOf(slug, mark), pinned: false, createdAtMs: T0, activeSinceMs: T0,
    sources: sessions.map(session => ({ sessionId: sid(session), gone: false })), ...over,
  };
}

function put(slug: string, mark: string, sessions: readonly number[], over: Partial<RuleItem> = {}): ItemWrite {
  return { kind: 'put', item: ruleItem(slug, mark, sessions, over), evidence: sessions.map(session => cite(session)) };
}

function commit(env: Env, over: Partial<CommitPlan>): void {
  good(commitPlan(env.store, { nowMs: T0 + 10, guard: { generation: 1 }, ...over }, limit));
}

/**
 * One store with every kind of copy. Item `alpha` cites S1 and S2: it has a history version and an outbox row.
 * Item `gamma` cites S1 and sits in the graveyard. Item `promo` cites S1 and is promoted. Item `keep` cites S3.
 */
function seedWorld(env: Env): void {
  commit(env, { items: [put('alpha', MARKER, [S1, S2]), put('gamma', MARKER, [S1]), put('keep', KEEP, [S3])] });
  commit(env, {
    items: [
      { kind: 'put', item: ruleItem('alpha', MARKER, [S1, S2], { fields: fieldsOf('alpha', MARKER, `Changed ${MARKER}`) }) },
      { kind: 'bury', itemId: itemId('gamma'), reason: `Reason ${MARKER}` },
      put('promo', MARKER, [S1], { state: 'promoted' }),
    ],
    signals: [
      { itemId: itemId('alpha'), sessionId: sid(S1), kind: 'applied', citation: null, note: 'note' },
      { itemId: itemId('keep'), sessionId: sid(S3), kind: 'applied', citation: null, note: 'note' },
    ],
    cursors: {
      sessions: [
        { sessionId: sid(S1), scanSeq: 4, deliverSeq: 4, userEvents: 2 },
        { sessionId: sid(S3), scanSeq: 2, deliverSeq: 2, userEvents: 1 },
      ],
    },
    parked: [{ sessionId: sid(S1), fromSeq: 1, toSeq: 3, code: 'CURATION_TEXT' }],
  });
  raw(env, db => {
    db.prepare(`INSERT INTO promotion_intents (item_id, slug, folder_dev, folder_ino, item_revision, generation,
      content_sha, created_ms) VALUES (?, 'my-skill', '1', '2', 1, 1, ?, ?)`).run(itemId('promo'), 'a'.repeat(64), T0);
  });
}

function envOf(over: Partial<PurgeEnv> = {}): PurgeEnv {
  return { archive, stages: { cleanup: () => ok(undefined), readText: () => ok([]) }, now: () => T0 + 100, busyMs: 500, ...over };
}

/** A stage port whose guarded cleanup fails the first `failures` times, as an orphan stage would. */
function failingStages(failures = 1): StagePort {
  let left = failures;
  return {
    cleanup: () => {
      if (left === 0) return ok(undefined);
      left -= 1;
      return err('UNTRUSTED_FILE');
    },
    readText: () => ok([]),
  };
}

describe('pure purge rules', () => {
  it('parses a forget list into a sorted, distinct list and refuses bad input', () => {
    expect(good(parseForgetSessions([sid(2), sid(1), sid(2)]))).toEqual([sid(1), sid(2)]);
    expect(parseForgetSessions([])).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(parseForgetSessions(['not-a-session'])).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(parseForgetSessions('x')).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    const many = Array.from({ length: 201 }, (_, index) => sid(index + 1));
    expect(parseForgetSessions(many)).toMatchObject({ ok: false, error: { code: 'CURATION_LIMIT' } });
  });

  it('leaves a session that a pending token owns to that token and lets a forget beat a retention', () => {
    const page = [
      { session_id: sid(1), reason: 'forget' as const }, { session_id: sid(2), reason: 'retention' as const },
      { session_id: sid(3), reason: 'forget' as const }, { session_id: sid(3), reason: 'retention' as const },
    ];

    expect(good(planDeletions(page, new Set([sid(1)])))).toEqual({ forget: [sid(3)], retention: [sid(2)] });
    expect(planDeletions([{ session_id: 'x', reason: 'forget' }], new Set())).toMatchObject({ ok: false });
  });

  it('turns a regex and a budget into a stateless worker request', () => {
    expect(good(parseMatchRequest(/a+b/gi, 5_000))).toEqual({ source: 'a+b', flags: 'i', budgetMs: 5_000 });
    expect(good(parseMatchRequest(/x/, 10_000_000)).budgetMs).toBe(300_000);
    for (const bad of ['a+b', {}, null]) expect(parseMatchRequest(bad, 100)).toMatchObject({ ok: false });
    for (const budget of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5']) {
      expect(parseMatchRequest(/x/, budget)).toMatchObject({ ok: false });
    }
    expect(parseMatchRequest(new RegExp('x'.repeat(2_000)), 100)).toMatchObject({ ok: false });
  });
});

describe('the delete transaction', () => {
  // TP-97
  it('removes the items, history, graveyard, outbox rows and positions of a session and keeps a promoted notice', () => {
    const env = setup();
    seedWorld(env);
    expect(count(env, 'history')).toBeGreaterThan(0);
    expect(count(env, 'graveyard')).toBe(1);

    const report = good(purgeSessions(env.store, envOf(), [sid(S1)]));

    expect(report).toMatchObject({ items: 2, history: 1, graveyard: 1, notices: 1 });
    expect(rows(env, 'SELECT id FROM items ORDER BY id')).toEqual([{ id: itemId('keep') }]);
    expect(count(env, 'item_sources', `session_id = '${sid(S1)}'`)).toBe(0);
    expect(count(env, 'history')).toBe(0);
    expect(count(env, 'history_sources')).toBe(0);
    expect(count(env, 'graveyard')).toBe(0);
    expect(count(env, 'graveyard_sources')).toBe(0);
    expect(rows(env, 'SELECT item_id, session_id FROM outbox')).toEqual([{ item_id: itemId('keep'), session_id: sid(S3) }]);
    expect(rows(env, 'SELECT item_id FROM signal_keys')).toEqual([{ item_id: itemId('keep') }]);
    expect(rows(env, 'SELECT session_id FROM session_scan')).toEqual([{ session_id: sid(S3) }]);
    expect(count(env, 'parked_batches')).toBe(0);
    expect(count(env, 'promotion_intents')).toBe(0);
    expect(rows(env, 'SELECT kind, item_id, skill_path, source_ids FROM notices')).toEqual([{
      kind: 'promoted', item_id: itemId('promo'), skill_path: '.claude/skills/my-skill/SKILL.md', source_ids: sid(S1),
    }]);
    expect(rows(env, `SELECT op, item_id FROM ops WHERE op = 'purge' ORDER BY item_id`)).toHaveLength(2);
  });

  it('keeps an item that cites no purged session and raises the store revision', () => {
    const env = setup();
    seedWorld(env);
    const before = good(readSnapshot(env.store, { deadline: limit })).identity.revision;

    good(purgeSessions(env.store, envOf(), [sid(S2)]));

    const after = good(readSnapshot(env.store, { deadline: limit }));
    expect(after.identity.revision).toBeGreaterThan(before);
    expect(rows(env, 'SELECT id FROM items ORDER BY id')).toEqual([{ id: itemId('keep') }, { id: itemId('promo') }]);
    expect(after.items.map(item => item.id)).toEqual([itemId('keep')]);
  });

  // TP-98
  it('keeps the source links of history and graveyard copies when their item is gone, until the purge removes them', () => {
    const env = setup();
    seedWorld(env);
    raw(env, db => {
      db.exec('DELETE FROM items');
    });

    expect(count(env, 'item_sources')).toBe(0);
    expect(count(env, 'history_sources', `session_id = '${sid(S1)}'`)).toBeGreaterThan(0);
    expect(count(env, 'graveyard_sources', `session_id = '${sid(S1)}'`)).toBeGreaterThan(0);

    good(purgeSessions(env.store, envOf(), [sid(S1)]));

    expect(count(env, 'history')).toBe(0);
    expect(count(env, 'graveyard')).toBe(0);
    expect(count(env, 'history_sources')).toBe(0);
    expect(count(env, 'graveyard_sources')).toBe(0);
  });

  // TP-99
  it('records purge debt in the delete transaction and keeps the status purge incomplete until cleanup runs', () => {
    const env = setup();
    seedWorld(env);
    const stages = failingStages();

    const result = purgeSessions(env.store, envOf({ stages }), [sid(S1)]);

    expect(result).toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_INCOMPLETE' } });
    expect(count(env, 'items', `id = '${itemId('alpha')}'`)).toBe(0);
    expect(good(readSnapshot(env.store, { deadline: limit })).identity.purgeDebt).toBe(true);
    expect(good(settlePurgeDebt(env.store, envOf({ stages })))).toEqual({ settled: true });
    expect(good(readSnapshot(env.store, { deadline: limit })).identity.purgeDebt).toBe(false);
    expect(good(settlePurgeDebt(env.store, envOf()))).toEqual({ settled: false });
  });

  // TP-101
  it('keeps purge debt while a journal file remains and clears it after the journal check and the cleanup pass', () => {
    const env = setup();
    seedWorld(env);
    expect(purgeSessions(env.store, envOf({ stages: failingStages() }), [sid(S1)])).toMatchObject({ ok: false });
    const journal = `${env.dbPath}-journal`;
    // A zero first byte makes the file a journal that SQLite never treats as hot.
    writeFileSync(journal, Buffer.alloc(512), { mode: 0o600 });

    expect(settlePurgeDebt(env.store, envOf())).toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_INCOMPLETE' } });
    expect(good(readSnapshot(env.store, { deadline: limit })).identity.purgeDebt).toBe(true);

    rmSync(journal);
    expect(good(settlePurgeDebt(env.store, envOf()))).toEqual({ settled: true });
    expect(good(readSnapshot(env.store, { deadline: limit })).identity.purgeDebt).toBe(false);
  });

  // TP-101
  it('keeps purge debt while the guarded stage cleanup fails and an orphan stage remains', () => {
    const env = setup();
    seedWorld(env);
    const stages = failingStages(2);

    expect(purgeSessions(env.store, envOf({ stages }), [sid(S3)])).toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_INCOMPLETE' } });
    expect(settlePurgeDebt(env.store, envOf({ stages }))).toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_INCOMPLETE' } });
    expect(good(readSnapshot(env.store, { deadline: limit })).identity.purgeDebt).toBe(true);
    expect(good(settlePurgeDebt(env.store, envOf({ stages })))).toEqual({ settled: true });
    expect(good(readSnapshot(env.store, { deadline: limit })).identity.purgeDebt).toBe(false);
  });

  // TP-102
  it('leaves no purged text in the database file or in any journal file after a completed purge', () => {
    const env = setup();
    seedWorld(env);
    expect(readFileSync(env.dbPath).includes(MARKER)).toBe(true);

    good(purgeSessions(env.store, envOf(), [sid(S1), sid(S2)]));

    const files = readdirSync(env.curationDir).filter(name => name.startsWith('curation.db'));
    expect(files).toEqual(['curation.db']);
    for (const name of files) expect(readFileSync(join(env.curationDir, name)).includes(MARKER)).toBe(false);
    expect(readFileSync(env.dbPath).includes(KEEP)).toBe(true);
  });

  // TP-108
  it('purges one item and all its copies by id, and runs when the identity is disabled', () => {
    const env = setup();
    seedWorld(env);
    raw(env, db => { db.exec('UPDATE identity SET enabled = 0'); });

    const report = good(purgeItems(env.store, envOf(), [itemId('alpha')]));

    expect(report).toMatchObject({ items: 1, history: 1 });
    expect(count(env, 'items', `id = '${itemId('alpha')}'`)).toBe(0);
    expect(count(env, 'history')).toBe(0);
    expect(count(env, 'outbox', `item_id = '${itemId('alpha')}'`)).toBe(0);
    expect(count(env, 'items')).toBe(2);
    expect(count(env, 'graveyard')).toBe(1);
    expect(good(purgeItems(env.store, envOf(), [itemId('gamma')])).graveyard).toBe(1);
    expect(purgeItems(env.store, envOf(), [itemId('missing')])).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(purgeItems(env.store, envOf(), ['not an id'])).toMatchObject({ ok: false });
    expect(count(env, 'items', `id = '${itemId('keep')}'`)).toBe(1);
  });
});
