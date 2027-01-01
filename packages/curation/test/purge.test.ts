import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, parseSessionId } from '@internal/contract';
import type { ArchiveEvent, Citation, ForgetParticipant, Result, SessionId } from '@internal/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { curationErr, toContractResult } from '../src/core/errors.js';
import type { ShellResult } from '../src/core/errors.js';
import { INDEX_FILE, MARKER_FILE, parseIndexFile } from '../src/core/hook-files.js';
import { parseForgetSessions, parseMatchRequest, planDeletions } from '../src/core/purge.js';
import type { RuleItem } from '../src/core/rules.js';
import { parseItemId } from '../src/core/schema.js';
import type { ItemId } from '../src/core/schema.js';
import { CLAIM_STALE_MS, claimStore } from '../src/shell/claims.js';
import type { ClaimGrant } from '../src/shell/claims.js';
import { closeStore, createStore, deadlineIn, openStore, openStoreReadOnly, withTx } from '../src/shell/db.js';
import type { Store, StoreOptions } from '../src/shell/db.js';
import { refreshIndexFile } from '../src/shell/index-file.js';
import { archive } from '../src/shell/ports.js';
import { matchCopies } from '../src/shell/match.js';
import type { MatchDeps } from '../src/shell/match.js';
import { completeForget, createForgetParticipant, drainDeletions, failClosedChildren, prepareForget } from '../src/shell/purge.js';
import type { ChildControl, ForgetOptions, PurgeArchive, PurgeDeps } from '../src/shell/purge.js';
import { purgeItems, purgeSessions, settlePurgeDebt } from '../src/shell/purge-tx.js';
import type { StagePort, StageText } from '../src/shell/ports.js';
import { forgetPending } from '../src/shell/spawn-hint.js';
import type { PurgeEnv } from '../src/shell/purge-tx.js';
import { MAX_SNAPSHOT_SESSIONS, addAttempt, commitPlan, readActiveIndex, readSnapshot, verifyGuard } from '../src/shell/store.js';
import type { ClaimInfo, CommitPlan, ItemWrite } from '../src/shell/store.js';
import { bestOf } from '../../../tests/helpers/best-of.js';
import { appendFixtureTombstone } from '../../../tests/helpers/record-fixture.js';
import { createArchiveStub } from './fixtures/archive-stub.js';
import type { ArchiveScript, ArchiveStub } from './fixtures/archive-stub.js';
import type { BusyCall } from './fixtures/busy.js';
import { recordBusyTimeouts, stoppedClock } from './fixtures/busy.js';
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
// `purged-` and the first 16 hex characters of the SHA-256 of `<slug>-abc123def456`, computed outside the code under test.
const ALPHA_REF = 'purged-79708ccaa8482274';
const PROMO_REF = 'purged-3ac1fc64bb34839f';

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
  return good(parseItemId(`${slug}-abc123def456`));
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
  return { archive, stages: { cleanup: () => ok(undefined), readText: () => ok([]) }, now: () => T0 + 100, busyMs: 500, clock: stoppedClock, ...over };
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
      kind: 'promoted', item_id: PROMO_REF, skill_path: '.claude/skills/my-skill/SKILL.md', source_ids: sid(S1),
    }]);
    expect(rows(env, `SELECT op, item_id FROM ops WHERE op = 'purge' ORDER BY item_id`)).toEqual([
      { op: 'purge', item_id: PROMO_REF }, { op: 'purge', item_id: ALPHA_REF },
    ]);
  });

  // S-7
  it('keeps no item id and no slug word in an operation row or a notice, old rows of the item included', () => {
    const env = setup();
    seedWorld(env);
    commit(env, { ops: [
      { op: 'curate', itemId: itemId('alpha') }, { op: 'curate', itemId: itemId('promo') }, { op: 'curate', itemId: itemId('keep') },
    ] });

    good(purgeSessions(env.store, envOf(), [sid(S1)]));

    const purgedRows = JSON.stringify([
      rows(env, `SELECT op, item_id FROM ops WHERE item_id IS NULL OR item_id != '${itemId('keep')}'`),
      rows(env, 'SELECT item_id, skill_path, source_ids FROM notices'),
    ]);
    for (const word of ['alpha', 'promo', 'abc123']) expect(purgedRows).not.toContain(word);
    expect(count(env, 'ops', `item_id = '${ALPHA_REF}'`)).toBe(2);
    expect(count(env, 'ops', `item_id = '${PROMO_REF}'`)).toBe(2);
    expect(count(env, 'ops', `item_id = '${itemId('keep')}'`)).toBe(1);
    expect(rows(env, `SELECT skill_path FROM notices`)).toEqual([{ skill_path: '.claude/skills/my-skill/SKILL.md' }]);
  });

  describe('an item whose last copy the purge removes (S-7)', () => {
    /** The names of the tables that have a row with the text. */
    function tablesHolding(env: Env, needle: string): readonly string[] {
      return raw(env, db => db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
        .all().map(table => String(table.name))
        .filter(name => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()).includes(needle)));
    }

    const feedback = (slug: string) => ({
      itemId: itemId(slug), sessionId: sid(S3), kind: 'applied', citation: null, note: 'note',
    }) as const;

    /** Item `gamma` has only a graveyard copy that cites S1. Its feedback and operation rows cite S3 and no item. */
    function graveyardOnly(env: Env): string {
      commit(env, { items: [put('gamma', MARKER, [S1]), put('keep', KEEP, [S3])] });
      commit(env, { signals: [feedback('gamma')], ops: [{ op: 'curate', itemId: itemId('gamma') }, { op: 'curate', itemId: itemId('keep') }] });
      commit(env, { items: [{ kind: 'bury', itemId: itemId('gamma'), reason: 'old' }] });
      return 'gamma';
    }

    /** Item `ancient` has only a history copy that cites S1, and its item row is gone. */
    function historyOnly(env: Env): string {
      commit(env, { items: [put('ancient', MARKER, [S1]), put('keep', KEEP, [S3])] });
      commit(env, { items: [put('ancient', MARKER, [S1], { fields: fieldsOf('ancient', MARKER, `Changed ${MARKER}`) })] });
      commit(env, { signals: [feedback('ancient')], ops: [{ op: 'curate', itemId: itemId('ancient') }, { op: 'curate', itemId: itemId('keep') }] });
      raw(env, db => { db.prepare('DELETE FROM items WHERE id = ?').run(itemId('ancient')); });
      return 'ancient';
    }

    it.each([
      ['a graveyard copy', graveyardOnly], ['a history copy', historyOnly],
    ])('leaves no row with the id or a slug word after a purge by session removes %s', (_name, seedGone) => {
      const env = setup();
      const slug = seedGone(env);
      expect(tablesHolding(env, slug)).toEqual(expect.arrayContaining(['ops', 'outbox', 'signal_keys']));

      good(purgeSessions(env.store, envOf(), [sid(S1)]));

      expect(tablesHolding(env, slug)).toEqual([]);
      expect(count(env, 'ops', `item_id = '${itemId('keep')}'`)).toBe(1);
      expect(count(env, 'outbox', `item_id = '${itemId('keep')}'`)).toBe(0);
    });

    it.each([
      ['a graveyard copy', graveyardOnly], ['a history copy', historyOnly],
    ])('leaves no row with the id or a slug word after an explicit item purge removes %s', (_name, seedGone) => {
      const env = setup();
      const slug = seedGone(env);

      good(purgeItems(env.store, envOf(), [itemId(slug)]));

      expect(tablesHolding(env, slug)).toEqual([]);
      expect(count(env, 'ops', `item_id = '${itemId('keep')}'`)).toBe(1);
    });

    it('keeps the rows of an item that still has a copy after the purge', () => {
      const env = setup();
      raw(env, db => {
        const twin = itemId('twin');
        const history = db.prepare(`INSERT INTO history (item_id, version, type, title, line, body, why, saved_ms)
          VALUES (?, 1, 'lesson', 'T', 'L', 'B', 'W', ?) RETURNING id`).get(twin, T0);
        db.prepare('INSERT INTO history_sources (history_id, session_id, seq, gone) VALUES (?, ?, 1, 0)')
          .run(Number(history?.id), sid(S3));
        const grave = db.prepare(`INSERT INTO graveyard (item_id, type, title, line, body, why, reason, removed_ms)
          VALUES (?, 'lesson', 'T', 'L', 'B', 'W', '', ?) RETURNING id`).get(twin, T0);
        db.prepare('INSERT INTO graveyard_sources (graveyard_id, session_id, seq, gone) VALUES (?, ?, 1, 0)')
          .run(Number(grave?.id), sid(S1));
        db.prepare(`INSERT INTO ops (at_ms, op, item_id, revision) VALUES (?, 'curate', ?, 1)`).run(T0, twin);
      });

      good(purgeSessions(env.store, envOf(), [sid(S1)]));

      expect(count(env, 'graveyard')).toBe(0);
      expect(count(env, 'history', `item_id = '${itemId('twin')}'`)).toBe(1);
      expect(count(env, 'ops', `item_id = '${itemId('twin')}'`)).toBe(1);
    });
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

  function setDebt(env: Env): void {
    raw(env, db => { db.prepare('UPDATE identity SET debt = 1 WHERE id = 1').run(); });
  }

  const debtOf = (env: Env): boolean => good(readSnapshot(env.store, { deadline: limit })).identity.purgeDebt;

  // TP-101
  it('clears purge debt before a normal writer proceeds when no journal file remains', () => {
    const env = setup();
    setDebt(env);

    expect(commitPlan(env.store, { nowMs: T0 + 20, guard: { generation: 1 }, ops: [{ op: 'curate' }] }, limit))
      .toMatchObject({ ok: true });
    expect(debtOf(env)).toBe(false);

    setDebt(env);
    claimAt(env, T0 + 30);
    expect(debtOf(env)).toBe(false);
  });

  // TP-101
  it('keeps purge debt and still runs the writer when the settle step fails', () => {
    const env = setup();
    setDebt(env);
    writeFileSync(`${env.dbPath}-journal`, Buffer.alloc(512), { mode: 0o600 });

    expect(commitPlan(env.store, { nowMs: T0 + 20, guard: { generation: 1 }, ops: [{ op: 'curate' }] }, limit))
      .toMatchObject({ ok: true });
    expect(debtOf(env)).toBe(true);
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

// ---- prepare and complete ----

const TOKEN_A = 'token-aaaaaaaaaaaaaaaa';
const TOKEN_B = 'token-bbbbbbbbbbbbbbbb';
const AT = '2026-12-14T00:00:00Z';
// A live archive event stands in for "this session is not deleted".
const LIVE_EVENT = { kind: 'user' } as unknown as ArchiveEvent;

interface ChildSpy extends ChildControl {
  readonly stopped: ClaimInfo[];
  /** What `current` read at the moment of each call. */
  readonly seen: Array<ShellResult<ClaimInfo | null>>;
}

function childSpy(result: ShellResult<void> = ok(undefined), during: () => void = () => undefined): ChildSpy {
  const stopped: ClaimInfo[] = [];
  const seen: Array<ShellResult<ClaimInfo | null>> = [];
  return {
    stopped,
    seen,
    stopOwned: (owner, current) => {
      stopped.push(owner);
      seen.push(current());
      during();
      return result;
    },
  };
}

function tokens(...values: readonly string[]): () => string {
  let index = 0;
  return () => values[index++] ?? 'token-exhausted-0000000';
}

function depsOf(over: Partial<PurgeDeps> = {}): PurgeDeps {
  return { ...envOf(), archive, children: childSpy(), newToken: tokens(TOKEN_A, TOKEN_B), ...over };
}

/** The real archive for the guard, and a script for the two deletion reads. */
function scripted(script: ArchiveScript): { readonly port: PurgeArchive; readonly stub: ArchiveStub } {
  const stub = createArchiveStub(script);
  return { port: { ...archive, resolveCitation: stub.port.resolveCitation, listDeletions: stub.port.listDeletions }, stub };
}

function pending(env: Env): readonly Record<string, unknown>[] {
  return rows(env, 'SELECT token, session_id, confirmed FROM pending_purges ORDER BY token, session_id');
}

function revisionOf(env: Env): number {
  return good(readSnapshot(env.store, { deadline: limit })).identity.revision;
}

function tombstone(env: Env, n: number, session: number, reason: 'forget' | 'retention' = 'forget'): void {
  const written = appendFixtureTombstone(env.project, { n, session_id: sid(session), deleted_at: AT, reason });
  if (!written.ok) throw new Error(written.error.code);
}

function claimAt(env: Env, nowMs: number, pid = 4242): ClaimGrant {
  return good(claimStore(env.store, {
    nowMs, pid, generation: 1, reserveSlot: false, newToken: () => 'claim-token-0123456789',
  }, limit));
}

function setLiveClaim(env: Env, pid: number, heartbeatMs: number): void {
  raw(env, db => {
    db.prepare('DELETE FROM claims').run();
    db.prepare(`INSERT INTO claims (id, token, generation, pid, claimed_ms, heartbeat_ms, revision)
      VALUES (1, 'claim-token-0123456789', 1, ?, ?, ?, 0)`).run(pid, heartbeatMs, heartbeatMs);
  });
}

describe('prepare', () => {
  // TP-89
  it('writes one pending row per session under one injected token and raises the revision', () => {
    const env = setup();
    seedWorld(env);
    const before = revisionOf(env);
    const dead = scripted({});

    const prepared = good(prepareForget(env.store, depsOf({ archive: dead.port }), [sid(S2), sid(S1), sid(S2)]));

    expect(prepared).toEqual({ token: TOKEN_A });
    expect(pending(env)).toEqual([
      { token: TOKEN_A, session_id: sid(S1), confirmed: 0 }, { token: TOKEN_A, session_id: sid(S2), confirmed: 0 },
    ]);
    expect(revisionOf(env)).toBe(before + 1);
    expect(count(env, 'items')).toBe(3);
    expect(dead.stub.calls.filter(call => call.name !== 'guardPath')).toEqual([]);
  });

  // TP-89, TP-95
  it('blocks loader reads, model dispatch and a late commit while a row is pending', () => {
    const env = setup();
    seedWorld(env);
    const grant = claimAt(env, T0);
    const packedAt = revisionOf(env);
    const staleGuard = { generation: 1, claimToken: grant.token, storeRevision: packedAt };

    good(prepareForget(env.store, depsOf({ now: () => T0 + 10 }), [sid(S1)]));

    const reader = good(openStoreReadOnly(env.project, options));
    opened.push(reader);
    expect(readActiveIndex(reader, limit)).toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_PENDING' } });
    expect(claimStore(env.store, {
      nowMs: T0 + 2_000_000, pid: 9, generation: 1, reserveSlot: true, newToken: () => 'claim-token-9876543210',
    }, limit)).toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_PENDING' } });
    expect(verifyGuard(env.store, { generation: 1, noPendingPurge: true }, limit))
      .toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_PENDING' } });
    // TP-96: output of a model run that began before the forget is stale, and no failure is recorded.
    expect(commitPlan(env.store, { nowMs: T0 + 20, guard: { ...staleGuard, noPendingPurge: true }, ops: [{ op: 'curate' }] }, limit))
      .toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_PENDING' } });
    expect(commitPlan(env.store, { nowMs: T0 + 20, guard: staleGuard, ops: [{ op: 'curate' }] }, limit))
      .toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
    expect(good(readSnapshot(env.store, { deadline: limit })).budgets).toMatchObject({ failureCount: 0, backoffUntilMs: 0 });
  });

  it('refuses a bad session list or token and writes nothing', () => {
    const env = setup();
    const before = revisionOf(env);

    expect(prepareForget(env.store, depsOf(), [])).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(prepareForget(env.store, depsOf(), ['x'])).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(prepareForget(env.store, depsOf({ newToken: () => 'short' }), [sid(S1)])).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(prepareForget(env.store, depsOf({ newToken: () => { throw new Error('no random source'); } }), [sid(S1)]))
      .toMatchObject({ ok: false, error: { code: 'INTERNAL' } });
    expect(count(env, 'pending_purges')).toBe(0);
    expect(revisionOf(env)).toBe(before);
  });

  it('refuses a token that is already in use', () => {
    const env = setup();
    good(prepareForget(env.store, depsOf({ newToken: tokens(TOKEN_A) }), [sid(S1)]));

    expect(prepareForget(env.store, depsOf({ newToken: tokens(TOKEN_A) }), [sid(S2)])).toMatchObject({ ok: false, error: { code: 'INTERNAL' } });
    expect(count(env, 'pending_purges')).toBe(1);
  });

  it('runs while the identity is disabled', () => {
    const env = setup();
    raw(env, db => { db.exec('UPDATE identity SET enabled = 0'); });

    expect(good(prepareForget(env.store, depsOf(), [sid(S1)]))).toEqual({ token: TOKEN_A });
  });

  // TP-95
  it('records the row first, so that the worker of a live claim sees it, and then waits for that child to exit', () => {
    const env = setup();
    seedWorld(env);
    claimAt(env, T0, 4242);
    let rowsDuringStop = -1;
    const children = childSpy(ok(undefined), () => { rowsDuringStop = count(env, 'pending_purges'); });

    good(prepareForget(env.store, depsOf({ children, now: () => T0 + 10 }), [sid(S1)]));

    const owner = { generation: 1, pid: 4242, claimedMs: T0, heartbeatMs: T0 };
    expect(children.stopped).toEqual([owner]);
    expect(children.seen).toEqual([ok(owner)]);
    expect(rowsDuringStop).toBe(1);
    expect(count(env, 'pending_purges')).toBe(1);
  });

  it('asks no child to stop when no claim is live', () => {
    const env = setup();
    const children = childSpy();
    good(prepareForget(env.store, depsOf({ children }), [sid(S1)]));
    good(prepareForget(env.store, depsOf({ children, newToken: tokens(TOKEN_B) }), [sid(S2)]));
    setLiveClaim(env, 4242, T0 - CLAIM_STALE_MS - 1);
    good(prepareForget(env.store, depsOf({ children, newToken: tokens('token-cccccccccccccccc') }), [sid(S3)]));

    expect(children.stopped).toEqual([]);
  });

  // TP-95
  it('fails when the child cannot be stopped and leaves no row that could block for ever', () => {
    const env = setup();
    claimAt(env, T0, 4242);
    const before = revisionOf(env);
    const children = childSpy(err('IO_ERROR'));

    const result = prepareForget(env.store, depsOf({ children, now: () => T0 + 10 }), [sid(S1)]);

    expect(result).toMatchObject({ ok: false, error: { code: 'IO_ERROR' } });
    expect(count(env, 'pending_purges')).toBe(0);
    // The rows were there for a moment: the commit of a child that began before the call is stale.
    expect(revisionOf(env)).toBeGreaterThan(before);
  });

  it('fails closed by default when a live claim exists, because no child control is bound yet', () => {
    const env = setup();
    claimAt(env, T0, 4242);

    expect(prepareForget(env.store, depsOf({ children: failClosedChildren, now: () => T0 + 10 }), [sid(S1)]))
      .toMatchObject({ ok: false, error: { code: 'CURATION_CLAIM_HELD' } });
    expect(count(env, 'pending_purges')).toBe(0);
  });

  it('refuses when another worker takes a live claim while the first child stops', () => {
    const env = setup();
    claimAt(env, T0, 4242);
    const children = childSpy(ok(undefined), () => setLiveClaim(env, 5151, T0 + 5));

    expect(prepareForget(env.store, depsOf({ children, now: () => T0 + 10 }), [sid(S1)]))
      .toMatchObject({ ok: false, error: { code: 'CURATION_CLAIM_HELD' } });
    expect(count(env, 'pending_purges')).toBe(0);
  });

  // TP-101
  it('settles outstanding purge debt before it proceeds', () => {
    const env = setup();
    seedWorld(env);
    expect(purgeSessions(env.store, envOf({ stages: failingStages() }), [sid(S3)])).toMatchObject({ ok: false });
    let cleanups = 0;
    const stages: StagePort = { cleanup: () => { cleanups += 1; return ok(undefined); }, readText: () => ok([]) };

    good(prepareForget(env.store, depsOf({ stages }), [sid(S1)]));

    expect(cleanups).toBe(1);
    expect(good(readSnapshot(env.store, { deadline: limit })).identity.purgeDebt).toBe(false);
  });
});

describe('complete', () => {
  function prepared(env: Env, sessions: readonly number[], deps: Partial<PurgeDeps> = {}): string {
    return good(prepareForget(env.store, depsOf(deps), sessions.map(sid))).token;
  }

  // TP-91
  it('keeps every row blocked and the data after an unsuccessful outcome and asks the archive nothing', () => {
    const env = setup();
    seedWorld(env);
    const quiet = scripted({});
    const deps = depsOf({ archive: quiet.port });
    const token = prepared(env, [S1, S2], deps);

    expect(completeForget(env.store, deps, token, { ok: false })).toEqual(ok(undefined));

    expect(pending(env).map(row => row.confirmed)).toEqual([0, 0]);
    expect(count(env, 'items')).toBe(3);
    expect(count(env, 'history')).toBeGreaterThan(0);
    expect(quiet.stub.calls.filter(call => call.name === 'resolveCitation')).toEqual([]);
  });

  // TP-91
  it('refuses a wrong token and changes no row of another token', () => {
    const env = setup();
    seedWorld(env);
    const token = prepared(env, [S1]);
    tombstone(env, 1, S1);

    expect(completeForget(env.store, depsOf(), TOKEN_B, { ok: true })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(completeForget(env.store, depsOf(), TOKEN_B, { ok: false })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(completeForget(env.store, depsOf(), 'bad', { ok: true })).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(completeForget(env.store, depsOf(), token, { ok: 'yes' })).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });

    expect(pending(env)).toEqual([{ token, session_id: sid(S1), confirmed: 0 }]);
    expect(count(env, 'items')).toBe(3);
  });

  // TP-91
  it('keeps the block and the data while a tombstone is missing, and the outcome stays recorded', () => {
    const env = setup();
    seedWorld(env);
    const token = prepared(env, [S1]);

    for (const missing of [err('NOT_FOUND'), ok(LIVE_EVENT)] as const) {
      const archiveStub = scripted({ resolveCitation: [missing] });
      expect(completeForget(env.store, depsOf({ archive: archiveStub.port }), token, { ok: true }))
        .toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_PENDING' } });
    }

    expect(pending(env)).toEqual([{ token, session_id: sid(S1), confirmed: 1 }]);
    expect(count(env, 'items')).toBe(3);
  });

  // TP-92
  it('purges after a successful outcome when the real archive holds a tombstone for every session', () => {
    const env = setup();
    seedWorld(env);
    const token = prepared(env, [S1, S2]);
    tombstone(env, 1, S1);
    tombstone(env, 2, S2);

    expect(completeForget(env.store, depsOf(), token, { ok: true })).toEqual(ok(undefined));

    expect(pending(env)).toEqual([]);
    expect(rows(env, 'SELECT id FROM items')).toEqual([{ id: itemId('keep') }]);
    expect(count(env, 'history')).toBe(0);
    expect(count(env, 'graveyard')).toBe(0);
    expect(good(readSnapshot(env.store, { deadline: limit })).identity.purgeDebt).toBe(false);
  });

  // TP-92
  it('waits for the tombstone of every session of the token, not only some', () => {
    const env = setup();
    seedWorld(env);
    const token = prepared(env, [S1, S2]);
    tombstone(env, 1, S1);

    expect(completeForget(env.store, depsOf(), token, { ok: true })).toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_PENDING' } });
    expect(count(env, 'items')).toBe(3);
    tombstone(env, 2, S2);
    expect(completeForget(env.store, depsOf(), token, { ok: true })).toEqual(ok(undefined));
    expect(count(env, 'items')).toBe(1);
  });

  // TP-93
  it('lets one forget complete without clearing or completing the token of another forget', () => {
    const env = setup();
    seedWorld(env);
    const first = prepared(env, [S1], { newToken: tokens(TOKEN_A) });
    const other = prepared(env, [S3], { newToken: tokens(TOKEN_B) });
    tombstone(env, 1, S1);

    expect(completeForget(env.store, depsOf(), first, { ok: true })).toEqual(ok(undefined));

    expect(pending(env)).toEqual([{ token: other, session_id: sid(S3), confirmed: 0 }]);
    expect(count(env, 'items', `id = '${itemId('keep')}'`)).toBe(1);
    expect(completeForget(env.store, depsOf(), other, { ok: true })).toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_PENDING' } });
    expect(count(env, 'items', `id = '${itemId('keep')}'`)).toBe(1);
  });

  // TP-93
  it('clears the token of an earlier failed forget only when all of its sessions are purged', () => {
    const env = setup();
    seedWorld(env);
    const failed = prepared(env, [S1], { newToken: tokens(TOKEN_A) });
    expect(completeForget(env.store, depsOf(), failed, { ok: false })).toEqual(ok(undefined));
    const retry = prepared(env, [S1, S2], { newToken: tokens(TOKEN_B) });
    tombstone(env, 1, S1);
    tombstone(env, 2, S2);

    expect(completeForget(env.store, depsOf(), retry, { ok: true })).toEqual(ok(undefined));

    expect(pending(env)).toEqual([]);
    expect(completeForget(env.store, depsOf(), failed, { ok: true })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  // TP-93
  it('completes a token only once when two completions race', () => {
    const env = setup();
    seedWorld(env);
    const token = prepared(env, [S1]);
    tombstone(env, 1, S1);
    const second = openStore(env.project, options);
    opened.push(good(second));

    expect(completeForget(env.store, depsOf(), token, { ok: true })).toEqual(ok(undefined));
    expect(completeForget(good(second), depsOf(), token, { ok: true })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  // TP-94
  it('keeps the block on an archive LOCK_BUSY with no batch failure, and a later retry succeeds', () => {
    const env = setup();
    seedWorld(env);
    const token = prepared(env, [S1]);
    const busy = scripted({ resolveCitation: [err('LOCK_BUSY'), ok({ deleted: true })] });

    expect(completeForget(env.store, depsOf({ archive: busy.port }), token, { ok: true }))
      .toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });

    expect(pending(env)).toEqual([{ token, session_id: sid(S1), confirmed: 1 }]);
    expect(count(env, 'items')).toBe(3);
    expect(good(readSnapshot(env.store, { deadline: limit })).budgets).toMatchObject({ failureCount: 0, backoffUntilMs: 0, failureKey: null });
    expect(completeForget(env.store, depsOf({ archive: busy.port }), token, { ok: true })).toEqual(ok(undefined));
    expect(count(env, 'items')).toBe(1);
  });

  // TP-94
  it('keeps the block after a restart until a safe retry finds the tombstone', () => {
    const env = setup();
    seedWorld(env);
    const token = prepared(env, [S1]);
    closeStore(env.store);
    const restarted = good(openStore(env.project, options));
    opened.push(restarted);

    expect(completeForget(restarted, depsOf(), token, { ok: true })).toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_PENDING' } });
    expect(pending(env)).toHaveLength(1);
    tombstone(env, 1, S1);
    expect(completeForget(restarted, depsOf(), token, { ok: true })).toEqual(ok(undefined));
    expect(pending(env)).toEqual([]);
  });

  // TP-94
  it('passes another archive refusal through and keeps the block', () => {
    const env = setup();
    seedWorld(env);
    const token = prepared(env, [S1]);
    const refused = scripted({ resolveCitation: [err('UNTRUSTED_FILE')] });

    expect(completeForget(env.store, depsOf({ archive: refused.port }), token, { ok: true }))
      .toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(pending(env)).toHaveLength(1);
    expect(count(env, 'items')).toBe(3);
  });

  // TP-100
  it('makes the purge transaction busy while a reader holds the store, deletes nothing and allows a retry', () => {
    const env = setup();
    seedWorld(env);
    const deps = depsOf({ busyMs: 100 });
    const token = prepared(env, [S1], deps);
    tombstone(env, 1, S1);
    const reader = new DatabaseSync(env.dbPath);
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM items').all();
    const snapshotBefore = JSON.stringify(rowsViaReader(reader));

    expect(completeForget(env.store, deps, token, { ok: true })).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });

    expect(JSON.stringify(rowsViaReader(reader))).toBe(snapshotBefore);
    expect(pending(env)).toHaveLength(1);
    reader.exec('COMMIT');
    reader.close();
    expect(count(env, 'items')).toBe(3);
    expect(completeForget(env.store, deps, token, { ok: true })).toEqual(ok(undefined));
    expect(count(env, 'items')).toBe(1);
  });

  it('reports the purge as incomplete when the cleanup after the purge fails, with the data already gone', () => {
    const env = setup();
    seedWorld(env);
    const stages = failingStages(5);
    const token = prepared(env, [S1], { stages });
    tombstone(env, 1, S1);

    expect(completeForget(env.store, depsOf({ stages }), token, { ok: true }))
      .toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_INCOMPLETE' } });

    expect(pending(env)).toEqual([]);
    expect(count(env, 'items')).toBe(1);
    expect(good(readSnapshot(env.store, { deadline: limit })).identity.purgeDebt).toBe(true);
  });
});

// ---- the files of the hook path ----

const hookFile = (env: Env, name: string): string => join(env.curationDir, name);
const hasFile = (env: Env, name: string): boolean => existsSync(hookFile(env, name));

/** The real archive, except that its guard refuses the write path of one file. */
function refusingFile(name: string): PurgeArchive {
  return {
    ...archive,
    guardPath: (p, rel, mode) => (mode === 'write' && rel.endsWith(name) ? err('UNTRUSTED_FILE') : archive.guardPath(p, rel, mode)),
  };
}

describe('the files of the hook path during a forget', () => {
  function withIndex(): Env {
    const env = setup();
    seedWorld(env);
    good(refreshIndexFile(env.store, { archive }, limit));
    expect(hasFile(env, INDEX_FILE)).toBe(true);
    return env;
  }

  // TP-95
  it('removes the index file and writes the marker before prepare reports success', () => {
    const env = withIndex();

    expect(good(prepareForget(env.store, depsOf(), [sid(S1)]))).toEqual({ token: TOKEN_A });

    expect(hasFile(env, INDEX_FILE)).toBe(false);
    expect(hasFile(env, MARKER_FILE)).toBe(true);
    expect(good(forgetPending(env.project, archive))).toBe(true);
  });

  // TP-95
  it('fails prepare, and withdraws its rows, when the index file cannot be removed', () => {
    const env = withIndex();
    const before = revisionOf(env);

    const result = prepareForget(env.store, depsOf({ archive: refusingFile(INDEX_FILE) }), [sid(S1)]);

    expect(result).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(count(env, 'pending_purges')).toBe(0);
    expect(revisionOf(env)).toBeGreaterThanOrEqual(before);
    expect(hasFile(env, INDEX_FILE)).toBe(true);
    expect(hasFile(env, MARKER_FILE)).toBe(false);
    expect(good(prepareForget(env.store, depsOf(), [sid(S1)]))).toEqual({ token: TOKEN_A });
    expect(hasFile(env, INDEX_FILE)).toBe(false);
  });

  it('still succeeds when only the marker cannot be written, and leaves no index file', () => {
    const env = withIndex();

    expect(good(prepareForget(env.store, depsOf({ archive: refusingFile(MARKER_FILE) }), [sid(S1)]))).toEqual({ token: TOKEN_A });

    expect(hasFile(env, INDEX_FILE)).toBe(false);
    expect(hasFile(env, MARKER_FILE)).toBe(false);
    expect(count(env, 'pending_purges')).toBe(1);
  });

  // TP-95
  it('prepares a forget when no index file exists', () => {
    const env = setup();
    seedWorld(env);

    expect(good(prepareForget(env.store, depsOf(), [sid(S1)]))).toEqual({ token: TOKEN_A });

    expect(hasFile(env, INDEX_FILE)).toBe(false);
  });

  it('keeps the marker and no index file after an unsuccessful outcome, because the rows still block', () => {
    const env = withIndex();
    const token = good(prepareForget(env.store, depsOf(), [sid(S1)])).token;

    expect(completeForget(env.store, depsOf(), token, { ok: false })).toEqual(ok(undefined));

    expect(hasFile(env, INDEX_FILE)).toBe(false);
    expect(hasFile(env, MARKER_FILE)).toBe(true);
  });

  it('keeps the marker and no index file while a tombstone is missing', () => {
    const env = withIndex();
    const token = good(prepareForget(env.store, depsOf(), [sid(S1)])).token;
    const missing = scripted({ resolveCitation: [err('NOT_FOUND')] });

    expect(completeForget(env.store, depsOf({ archive: missing.port }), token, { ok: true }))
      .toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_PENDING' } });

    expect(hasFile(env, INDEX_FILE)).toBe(false);
    expect(hasFile(env, MARKER_FILE)).toBe(true);
  });

  // TP-95
  it('removes the marker and writes the index of the remaining items once the purge ran, without the purged text', () => {
    const env = withIndex();
    const token = good(prepareForget(env.store, depsOf(), [sid(S1)])).token;
    tombstone(env, 1, S1);

    expect(completeForget(env.store, depsOf(), token, { ok: true })).toEqual(ok(undefined));

    expect(hasFile(env, MARKER_FILE)).toBe(false);
    const text = good(parseIndexFile(readFileSync(hookFile(env, INDEX_FILE)))).text;
    expect(text).toContain('Line keep');
    expect(text).not.toContain('Line alpha');
  });

  it('keeps the marker and no index file while another forget is still pending', () => {
    const env = withIndex();
    const first = good(prepareForget(env.store, depsOf(), [sid(S1)])).token;
    good(prepareForget(env.store, depsOf({ newToken: tokens(TOKEN_B) }), [sid(S3)]));
    tombstone(env, 1, S1);

    expect(completeForget(env.store, depsOf(), first, { ok: true })).toEqual(ok(undefined));

    expect(hasFile(env, INDEX_FILE)).toBe(false);
    expect(hasFile(env, MARKER_FILE)).toBe(true);
  });

  it('removes the marker and writes the index when the purge ran but its cleanup is open', () => {
    const env = withIndex();
    const stages = failingStages(5);
    const token = good(prepareForget(env.store, depsOf({ stages }), [sid(S1)])).token;
    tombstone(env, 1, S1);

    expect(completeForget(env.store, depsOf({ stages }), token, { ok: true }))
      .toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_INCOMPLETE' } });

    expect(hasFile(env, MARKER_FILE)).toBe(false);
    expect(readFileSync(hookFile(env, INDEX_FILE), 'utf8')).not.toContain('Line alpha');
  });

  it('does not turn a purge that ran into a failure when the index cannot be written afterwards', () => {
    const env = withIndex();
    const token = good(prepareForget(env.store, depsOf(), [sid(S1)])).token;
    tombstone(env, 1, S1);

    expect(completeForget(env.store, depsOf({ archive: refusingFile('.tmp') }), token, { ok: true })).toEqual(ok(undefined));

    expect(hasFile(env, INDEX_FILE)).toBe(false);
    expect(count(env, 'pending_purges')).toBe(0);
  });
});

function rowsViaReader(db: DatabaseSync): readonly unknown[] {
  return db.prepare('SELECT id, title FROM items ORDER BY id').all();
}

// ---- the deletion drain ----

function deletionPage(entries: readonly (readonly [session: number, reason: 'forget' | 'retention'])[], cursor: number) {
  return ok({
    deletions: entries.map(([session, reason]) => ({ session_id: sid(session), deleted_at: AT, reason })), cursor,
  });
}

function deletionsCursor(env: Env): unknown {
  return rows(env, `SELECT position FROM cursors WHERE name = 'deletions'`)[0]?.position;
}

function seedRetention(env: Env): void {
  commit(env, {
    items: [
      put('alpha', MARKER, [S1, S2]), put('lonely', MARKER, [S2], { state: 'candidate', activeSinceMs: null }),
      put('mixed', MARKER, [S2, S3], { state: 'candidate', activeSinceMs: null }), put('keep', KEEP, [S3]),
    ],
  });
}

describe('the deletion drain', () => {
  // TP-105
  it('marks sources gone on a retention tombstone, keeps active items active and expires a candidate with no live source', () => {
    const env = setup();
    seedWorld(env);
    seedRetention(env);
    tombstone(env, 1, S2, 'retention');
    const before = count(env, 'signals');

    const report = good(drainDeletions(env.store, depsOf()));

    expect(report).toMatchObject({ complete: true, pending: false, purgeDebt: false, markedItems: 3, purgedSessions: 0 });
    const state = Object.fromEntries(rows(env, 'SELECT id, state FROM items').map(row => [row.id, row.state]));
    expect(state).toMatchObject({
      [itemId('alpha')]: 'active', [itemId('lonely')]: 'retired', [itemId('mixed')]: 'candidate', [itemId('keep')]: 'active',
    });
    expect(rows(env, `SELECT item_id, gone FROM item_sources WHERE session_id = '${sid(S2)}' ORDER BY item_id`)
      .every(row => row.gone === 1)).toBe(true);
    expect(rows(env, `SELECT gone FROM item_sources WHERE session_id = '${sid(S1)}'`).every(row => row.gone === 0)).toBe(true);
    expect(count(env, 'signals')).toBe(before);
    expect(count(env, 'signals', `kind = 'contradicted'`)).toBe(0);
    expect(count(env, 'history')).toBeGreaterThan(0);
    expect(deletionsCursor(env)).toBe(1);
  });

  it('drops the position, parked ranges and signal keys of a retention session, and those of no other session', () => {
    const env = setup();
    seedWorld(env);
    tombstone(env, 1, S1, 'retention');
    expect(count(env, 'session_scan')).toBe(2);
    expect(count(env, 'parked_batches', `session_id = '${sid(S1)}'`)).toBe(1);
    expect(count(env, 'signal_keys', `session_id = '${sid(S1)}'`)).toBe(1);
    const signals = count(env, 'signals');
    const outbox = count(env, 'outbox');

    good(drainDeletions(env.store, depsOf()));

    expect(count(env, 'session_scan', `session_id = '${sid(S1)}'`)).toBe(0);
    expect(count(env, 'parked_batches', `session_id = '${sid(S1)}'`)).toBe(0);
    expect(count(env, 'signal_keys', `session_id = '${sid(S1)}'`)).toBe(0);
    expect(count(env, 'session_scan', `session_id = '${sid(S3)}'`)).toBe(1);
    expect(count(env, 'signal_keys', `session_id = '${sid(S3)}'`)).toBe(1);
    expect(count(env, 'signals')).toBe(signals);
    expect(count(env, 'outbox')).toBe(outbox);
    expect(rows(env, `SELECT gone FROM item_sources WHERE session_id = '${sid(S1)}'`).every(row => row.gone === 1)).toBe(true);
  });

  it('drops the rows of a retention session even when no item cites it', () => {
    const env = setup();
    raw(env, db => {
      db.prepare('INSERT INTO session_scan (session_id, scan_seq, deliver_seq, user_events, updated_ms) VALUES (?, 3, 3, 1, 1)')
        .run(sid(S2));
    });
    tombstone(env, 1, S2, 'retention');

    good(drainDeletions(env.store, depsOf()));

    expect(count(env, 'session_scan')).toBe(0);
  });

  it('keeps the snapshot readable when more sessions than the snapshot cap were scanned', () => {
    const env = setup();
    raw(env, db => {
      const insert = db.prepare('INSERT INTO session_scan (session_id, scan_seq, deliver_seq, user_events, updated_ms) VALUES (?, 1, 1, 1, 1)');
      db.exec('BEGIN');
      for (let n = 1; n <= MAX_SNAPSHOT_SESSIONS + 2; n++) insert.run(sid(n));
      db.exec('COMMIT');
    });
    tombstone(env, 1, 1, 'retention');
    tombstone(env, 2, 2, 'retention');

    good(drainDeletions(env.store, depsOf()));

    expect(count(env, 'session_scan')).toBe(MAX_SNAPSHOT_SESSIONS);
    expect(readSnapshot(env.store, { deadline: limit })).toMatchObject({ ok: true });
  });

  it('purges a forget tombstone that no pending token owns, and leaves one that a token owns to that token', () => {
    const env = setup();
    seedWorld(env);
    const token = good(prepareForget(env.store, depsOf(), [sid(S3)])).token;
    tombstone(env, 1, S1);
    tombstone(env, 2, S3);

    const report = good(drainDeletions(env.store, depsOf()));

    expect(report).toMatchObject({ complete: true, pending: true, purgedSessions: 1 });
    expect(count(env, 'items', `id = '${itemId('alpha')}'`)).toBe(0);
    expect(count(env, 'items', `id = '${itemId('keep')}'`)).toBe(1);
    expect(pending(env)).toEqual([{ token, session_id: sid(S3), confirmed: 0 }]);
    expect(deletionsCursor(env)).toBe(2);
  });

  it('asks for at most 20 pages in one run, then resumes from the stored cursor to an empty page', () => {
    const env = setup();
    const pages = Array.from({ length: 21 }, (_, index) => deletionPage([[index + 10, 'retention']], index + 1));
    const feed = scripted({ listDeletions: [...pages, deletionPage([], 21)] });

    const first = good(drainDeletions(env.store, depsOf({ archive: feed.port })));

    expect(first).toMatchObject({ complete: false, pages: 20 });
    expect(deletionsCursor(env)).toBe(20);
    const second = good(drainDeletions(env.store, depsOf({ archive: feed.port })));
    expect(second).toMatchObject({ complete: true, pages: 2 });
    expect(deletionsCursor(env)).toBe(21);
    const afterCursors = feed.stub.calls.filter(call => call.name === 'listDeletions')
      .map(call => (call.args[1] as { afterCursor: number }).afterCursor);
    expect(afterCursors.slice(19)).toEqual([19, 20, 21]);
  });

  it('keeps the cursor and records no failure when the archive is busy', () => {
    const env = setup();
    const feed = scripted({ listDeletions: [deletionPage([[S1, 'retention']], 1), err('LOCK_BUSY')] });

    expect(drainDeletions(env.store, depsOf({ archive: feed.port }))).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });

    expect(deletionsCursor(env)).toBe(1);
    expect(good(readSnapshot(env.store, { deadline: limit })).budgets).toMatchObject({ failureCount: 0, backoffUntilMs: 0 });
  });

  it('keeps the cursor and the data while a reader holds the store, and finishes on a later run', () => {
    const env = setup();
    seedWorld(env);
    tombstone(env, 1, S1);
    const reader = new DatabaseSync(env.dbPath);
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM items').all();

    expect(drainDeletions(env.store, depsOf({ busyMs: 100 }))).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });

    expect(deletionsCursor(env)).toBeUndefined();
    expect(count(env, 'items')).toBe(3);
    reader.exec('COMMIT');
    reader.close();
    expect(good(drainDeletions(env.store, depsOf()))).toMatchObject({ complete: true, purgedSessions: 1 });
    expect(count(env, 'items')).toBe(1);
  });

  // TP-104
  it('finishes a forget whose outcome was recorded and whose tombstone arrived later', () => {
    const env = setup();
    seedWorld(env);
    const token = good(prepareForget(env.store, depsOf(), [sid(S1)])).token;
    const busy = scripted({ resolveCitation: [err('LOCK_BUSY')] });
    expect(completeForget(env.store, depsOf({ archive: busy.port }), token, { ok: true })).toMatchObject({ ok: false });
    expect(pending(env)).toEqual([{ token, session_id: sid(S1), confirmed: 1 }]);
    tombstone(env, 1, S1);

    const report = good(drainDeletions(env.store, depsOf()));

    expect(report).toMatchObject({ complete: true, pending: false });
    expect(pending(env)).toEqual([]);
    expect(count(env, 'items')).toBe(1);
  });

  it('keeps a recorded forget blocked while its tombstone is still missing, and still pages the deletions', () => {
    const env = setup();
    seedWorld(env);
    const token = good(prepareForget(env.store, depsOf(), [sid(S1)])).token;
    expect(completeForget(env.store, depsOf(), token, { ok: true })).toMatchObject({ ok: false });

    const report = good(drainDeletions(env.store, depsOf()));

    expect(report).toMatchObject({ complete: true, pending: true });
    expect(count(env, 'items')).toBe(3);
  });

  it('finishes a recorded forget even when the identity is disabled, then refuses the paging', () => {
    const env = setup();
    seedWorld(env);
    const token = good(prepareForget(env.store, depsOf(), [sid(S1)])).token;
    expect(completeForget(env.store, depsOf(), token, { ok: true })).toMatchObject({ ok: false });
    tombstone(env, 1, S1);
    raw(env, db => { db.exec('UPDATE identity SET enabled = 0'); });

    expect(drainDeletions(env.store, depsOf())).toMatchObject({ ok: false, error: { code: 'NOT_ACTIVE' } });

    expect(pending(env)).toEqual([]);
    expect(count(env, 'items')).toBe(1);
  });
});

// ---- match ----

const HERE = new URL('./fixtures/', import.meta.url);

function stagesOf(...texts: readonly StageText[]): StagePort {
  return { cleanup: () => ok(undefined), readText: () => ok(texts) };
}

function matchDeps(over: Partial<MatchDeps> = {}): MatchDeps {
  return { archive, stages: stagesOf(), ...over };
}

function seedCopies(env: Env): void {
  commit(env, { items: [put('live', MARKER, [S1]), put('plain', KEEP, [S3])] });
  raw(env, db => {
    const history = db.prepare(`INSERT INTO history (item_id, version, type, title, line, body, why, saved_ms)
      VALUES (?, 1, 'lesson', ?, 'Line', ?, 'Why', ?)`);
    history.run(itemId('histo'), 'Old title', `Old body ${MARKER}`, T0);
    const grave = db.prepare(`INSERT INTO graveyard (item_id, type, title, line, body, why, reason, removed_ms)
      VALUES (?, 'lesson', ?, 'Line', 'Body', 'Why', ?, ?)`);
    grave.run(itemId('grave'), 'Buried title', `Reason ${MARKER}`, T0);
  });
}

function hitIds(result: ShellResult<{ readonly hits: readonly { readonly itemId: string }[]; readonly complete: boolean }>) {
  const value = good(result);
  return { ids: value.hits.map(hit => hit.itemId), complete: value.complete };
}

describe('match', () => {
  // TP-106
  it('pages item, history, graveyard and stage text and returns item ids only', () => {
    const env = setup();
    seedCopies(env);
    const stages = stagesOf({ itemId: itemId('staged'), text: `staged copy ${MARKER}` }, { itemId: itemId('other'), text: 'nothing' });

    const result = matchCopies(env.project, new RegExp(MARKER), 5_000, matchDeps({ stages }));

    expect(hitIds(result)).toEqual({
      ids: [itemId('grave'), itemId('histo'), itemId('live'), itemId('staged')], complete: true,
    });
    expect(good(result).hits.every(hit => Object.keys(hit).join() === 'itemId')).toBe(true);
  });

  // TP-106
  it('reads every page of a table under the one deadline', () => {
    const env = setup();
    raw(env, db => {
      const history = db.prepare(`INSERT INTO history (item_id, version, type, title, line, body, why, saved_ms)
        VALUES (?, 1, 'lesson', 'T', 'L', ?, 'W', ?)`);
      for (let index = 0; index < 250; index += 1) {
        history.run(itemId(`row-${String(index).padStart(3, '0')}`), index === 249 ? `tail ${MARKER}` : 'noise', T0);
      }
    });

    expect(hitIds(matchCopies(env.project, new RegExp(MARKER), 5_000, matchDeps())))
      .toEqual({ ids: [itemId('row-249')], complete: true });
  });

  it('matches any text field and keeps a regex flag such as case folding', () => {
    const env = setup();
    seedCopies(env);

    expect(hitIds(matchCopies(env.project, new RegExp(MARKER.toUpperCase(), 'gi'), 5_000, matchDeps())).ids)
      .toEqual([itemId('grave'), itemId('histo'), itemId('live')]);
    expect(hitIds(matchCopies(env.project, /Reason zq/, 5_000, matchDeps())).ids).toEqual([itemId('grave')]);
  });

  it('scans while the identity is disabled and a purge is pending', () => {
    const env = setup();
    seedCopies(env);
    raw(env, db => { db.exec('UPDATE identity SET enabled = 0'); });
    good(prepareForget(env.store, depsOf(), [sid(S1)]));

    expect(hitIds(matchCopies(env.project, new RegExp(MARKER), 5_000, matchDeps())).complete).toBe(true);
  });

  it('never scans or changes a published skill', () => {
    const env = setup();
    seedCopies(env);
    const skill = join(env.root, '.claude', 'skills', 'my-skill', 'SKILL.md');
    mkdirSync(join(env.root, '.claude', 'skills', 'my-skill'), { recursive: true });
    writeFileSync(skill, `skill text ${MARKER}`);

    const result = hitIds(matchCopies(env.project, new RegExp(MARKER), 5_000, matchDeps()));
    good(purgeSessions(env.store, envOf(), [sid(S1)]));

    expect(result.ids).toEqual([itemId('grave'), itemId('histo'), itemId('live')]);
    expect(readFileSync(skill, 'utf8')).toBe(`skill text ${MARKER}`);
  });

  it('scans the note of an outbox row and returns the item of a matching row only', () => {
    const env = setup();
    commit(env, { items: [put('live', KEEP, [S1]), put('plain', KEEP, [S3])] });
    commit(env, {
      signals: [
        { itemId: itemId('live'), sessionId: sid(S1), kind: 'applied', citation: null, note: `note ${MARKER}` },
        { itemId: itemId('plain'), sessionId: sid(S3), kind: 'applied', citation: null, note: 'a clean note' },
      ],
    });

    expect(hitIds(matchCopies(env.project, new RegExp(MARKER), 5_000, matchDeps())))
      .toEqual({ ids: [itemId('live')], complete: true });
    expect(hitIds(matchCopies(env.project, /no such note/, 5_000, matchDeps())))
      .toEqual({ ids: [], complete: true });
  });

  it('reads an outbox of more than one page under the one deadline', () => {
    const env = setup();
    commit(env, { items: [put('live', KEEP, [S1])] });
    raw(env, db => {
      const outbox = db.prepare(`INSERT INTO outbox (kind, item_id, session_id, note, created_ms)
        VALUES ('item_applied', ?, ?, ?, ?)`);
      for (let index = 0; index < 250; index += 1) {
        outbox.run(itemId(index === 249 ? 'tail' : 'live'), sid(S1), index === 249 ? `tail ${MARKER}` : 'noise', T0);
      }
    });

    expect(hitIds(matchCopies(env.project, new RegExp(MARKER), 5_000, matchDeps())))
      .toEqual({ ids: [itemId('tail')], complete: true });
  });

  it('reports a project without a store as clean, because it holds no text', () => {
    const project = createTestProject();

    expect(hitIds(matchCopies(project.project, /anything/, 5_000, matchDeps()))).toEqual({ ids: [], complete: true });
  });

  // TP-106
  it('scans the stage text when the database is absent and reports the hit with a complete scan', () => {
    const project = createTestProject();
    const stages = stagesOf({ itemId: itemId('staged'), text: `staged copy ${MARKER}` }, { itemId: itemId('other'), text: 'nothing' });

    expect(hitIds(matchCopies(project.project, new RegExp(MARKER), 5_000, matchDeps({ stages }))))
      .toEqual({ ids: [itemId('staged')], complete: true });
  });

  // TP-107
  it('reports incomplete when the database is absent and a -journal file is left', () => {
    const project = createTestProject();
    mkdirSync(project.curationDir, { mode: 0o700 });
    writeFileSync(join(project.curationDir, 'curation.db-journal'), 'x', { mode: 0o600 });

    expect(hitIds(matchCopies(project.project, /anything/, 5_000, matchDeps()))).toEqual({ ids: [], complete: false });
  });

  it('reports clean when the database is absent, no -journal file is left and no stage text matches', () => {
    const project = createTestProject();
    mkdirSync(project.curationDir, { mode: 0o700 });
    const stages = stagesOf({ itemId: itemId('other'), text: 'nothing' });

    expect(hitIds(matchCopies(project.project, new RegExp(MARKER), 5_000, matchDeps({ stages }))))
      .toEqual({ ids: [], complete: true });
  });

  it('reports incomplete when the database is absent and the stage text cannot be read', () => {
    const project = createTestProject();
    const stages: StagePort = { cleanup: () => ok(undefined), readText: () => err('UNTRUSTED_FILE') };

    expect(hitIds(matchCopies(project.project, /anything/, 5_000, matchDeps({ stages })))).toEqual({ ids: [], complete: false });
  });

  // TP-107
  it('reports incomplete for a bad regex or a bad deadline, and never clean', () => {
    const env = setup();
    seedCopies(env);

    for (const regex of ['zq', { source: 'zq' }, null, new RegExp('x'.repeat(2_000))]) {
      expect(hitIds(matchCopies(env.project, regex as RegExp, 5_000, matchDeps()))).toEqual({ ids: [], complete: false });
    }
    for (const budget of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, '5000']) {
      expect(hitIds(matchCopies(env.project, new RegExp(MARKER), budget as number, matchDeps()))).toEqual({ ids: [], complete: false });
    }
  });

  // TP-107
  it('reports incomplete when a path guard fails or the store is refused', () => {
    const env = setup();
    seedCopies(env);
    const refused = { ...archive, guardPath: () => err('UNTRUSTED_FILE') } as const;

    expect(hitIds(matchCopies(env.project, new RegExp(MARKER), 5_000, matchDeps({ archive: refused }))))
      .toEqual({ ids: [], complete: false });
    closeStore(env.store);
    writeFileSync(env.dbPath, Buffer.from('not a database'), { mode: 0o600 });
    expect(hitIds(matchCopies(env.project, new RegExp(MARKER), 5_000, matchDeps()))).toEqual({ ids: [], complete: false });
  });

  // TP-107
  it('reports incomplete when the stage text cannot be read', () => {
    const env = setup();
    seedCopies(env);
    const stages: StagePort = { cleanup: () => ok(undefined), readText: () => err('UNTRUSTED_FILE') };

    expect(hitIds(matchCopies(env.project, new RegExp(MARKER), 5_000, matchDeps({ stages }))))
      .toEqual({ ids: [itemId('grave'), itemId('histo'), itemId('live')], complete: false });
  });

  // TP-107
  it('reports incomplete when the worker errors, answers wrongly or dies', () => {
    const env = setup();
    seedCopies(env);

    for (const name of ['match-worker-error.mjs', 'match-worker-garbage.mjs', 'match-worker-silent.mjs']) {
      const workerUrl = new URL(name, HERE);
      expect(hitIds(matchCopies(env.project, new RegExp(MARKER), 400, matchDeps({ workerUrl }))))
        .toEqual({ ids: [], complete: false });
    }
  });

  // TP-107
  it('stops a catastrophic regex at the deadline and reports incomplete', async () => {
    const env = setup();
    commit(env, { items: [put('slow', 'x', [S1], { fields: { ...fieldsOf('slow', 'x'), title: `${'a'.repeat(40)}!` } })] });
    const budgetMs = 3_000;
    const elapsed = await bestOf(budgetMs, () => {
      const start = performance.now();
      const result = hitIds(matchCopies(env.project, /^(a+)+$/, 300, matchDeps()));
      const wallMs = performance.now() - start;
      expect(result).toEqual({ ids: [], complete: false });
      return wallMs;
    });
    expect(elapsed).toBeLessThan(budgetMs);
  });

  // TP-107
  it('reports incomplete when the deadline is too short for the worker to answer', () => {
    const env = setup();
    seedCopies(env);

    expect(hitIds(matchCopies(env.project, new RegExp(MARKER), 1, matchDeps())).complete).toBe(false);
  });
});

// ---- the forget participant ----

const participantOptions = (over: ForgetOptions = {}): ForgetOptions => ({
  children: childSpy(), newToken: tokens(TOKEN_A, TOKEN_B), now: () => T0 + 100, busyMs: 500, clock: stoppedClock, ...over,
});

/** The caller order of the contract: prepare, then the archive forget, then complete with its outcome. */
function forgetAsCaller(
  participant: ForgetParticipant, env: Env, sessions: readonly number[], archiveForget: () => Result<void>,
): Result<void> {
  const prepared = participant.prepare(env.project, sessions.map(sid));
  if (!prepared.ok) return prepared;
  const archived = archiveForget();
  return participant.complete(env.project, prepared.value.token, { ok: archived.ok });
}

describe('the forget participant', () => {
  // TP-89, TP-92
  it('prepares, completes and matches through the contract slot', () => {
    const env = setup();
    seedWorld(env);
    const participant: ForgetParticipant = createForgetParticipant(participantOptions());

    const prepared = good(participant.prepare(env.project, [sid(S1)]));
    expect(pending(env)).toEqual([{ token: prepared.token, session_id: sid(S1), confirmed: 0 }]);
    expect(good(participant.match(env.project, new RegExp(MARKER), 5_000)).hits.length).toBeGreaterThan(0);
    tombstone(env, 1, S1);
    expect(participant.complete(env.project, prepared.token, { ok: true })).toEqual(ok(undefined));

    expect(pending(env)).toEqual([]);
    expect(good(participant.match(env.project, new RegExp(MARKER), 5_000))).toEqual({ hits: [], complete: true });
    expect(count(env, 'items')).toBe(1);
  });

  // TP-90 (library side)
  it('stops the caller when prepare refuses, so the archive forget never runs and the data stays', () => {
    const env = setup();
    seedWorld(env);
    claimAt(env, T0, 4242);
    const participant = createForgetParticipant(participantOptions({ children: failClosedChildren }));
    let archiveRuns = 0;

    const result = forgetAsCaller(participant, env, [S1], () => { archiveRuns += 1; return ok(undefined); });

    expect(result).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    expect(archiveRuns).toBe(0);
    expect(count(env, 'pending_purges')).toBe(0);
    expect(count(env, 'items')).toBe(3);
  });

  // TP-94
  it('keeps the block after a failed archive forget, and a later forget finishes it', () => {
    const env = setup();
    seedWorld(env);
    const participant = createForgetParticipant(participantOptions());

    expect(forgetAsCaller(participant, env, [S1], () => err('LOCK_BUSY'))).toEqual(ok(undefined));
    expect(pending(env)).toHaveLength(1);
    expect(count(env, 'items')).toBe(3);

    expect(forgetAsCaller(participant, env, [S1], () => { tombstone(env, 1, S1); return ok(undefined); })).toEqual(ok(undefined));
    expect(pending(env)).toEqual([]);
    expect(count(env, 'items')).toBe(1);
  });

  it('tells a blocked retry from a refusal with contract codes only', () => {
    const env = setup();
    seedWorld(env);
    const busy = scripted({ resolveCitation: [err('LOCK_BUSY')] });
    const participant = createForgetParticipant(participantOptions());
    const token = good(participant.prepare(env.project, [sid(S1)])).token;

    expect(createForgetParticipant(participantOptions({ archive: busy.port })).complete(env.project, token, { ok: true }))
      .toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    expect(participant.complete(env.project, token, { ok: true })).toMatchObject({ ok: false, error: { code: 'CONCURRENT_CHANGE' } });
    expect(participant.complete(env.project, TOKEN_B, { ok: true })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(participant.complete(env.project, 'bad', { ok: true })).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(participant.prepare(env.project, [])).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(participant.prepare(env.project, Array.from({ length: 201 }, (_, index) => sid(index + 1))))
      .toMatchObject({ ok: false, error: { code: 'LIMIT_TOO_LARGE' } });
    expect(toContractResult(purgeSessions(env.store, envOf({ stages: failingStages() }), [sid(S3)])))
      .toMatchObject({ ok: false, error: { code: 'IO_ERROR' } });
    expect(pending(env)).toHaveLength(1);
  });

  it('refuses a store that is not a curation store', () => {
    const env = setup();
    closeStore(env.store);
    writeFileSync(env.dbPath, Buffer.from('not a database'), { mode: 0o600 });
    const participant = createForgetParticipant(participantOptions());

    expect(participant.prepare(env.project, [sid(S1)])).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
  });

  it('reports a project without a store as not found for prepare and complete, and clean for match', () => {
    const project = createTestProject();
    const participant = createForgetParticipant(participantOptions());

    expect(participant.prepare(project.project, [sid(S1)])).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(participant.complete(project.project, TOKEN_A, { ok: true })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(participant.match(project.project, /x/, 1_000)).toEqual(ok({ hits: [], complete: true }));
  });

  it('builds the library participant bound to the real archive', () => {
    const project = createTestProject();
    const typed: ForgetParticipant = createForgetParticipant();

    expect(Object.keys(typed).sort()).toEqual(['complete', 'match', 'prepare']);
    expect(typed.prepare(project.project, [sid(S1)])).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});

// ---- the caller order of the contract ----

/** A participant of another package. It records each call in the shared log and answers from a script. */
function scriptedParticipant(name: string, log: string[], prepared: Result<{ token: string }>): ForgetParticipant {
  return {
    prepare: () => {
      log.push(`prepare:${name}:${prepared.ok ? 'ok' : prepared.error.code}`);
      return prepared;
    },
    complete: (_p, token, outcome) => {
      log.push(`complete:${name}:${outcome.ok}`);
      return prepared.ok && prepared.value.token === token ? ok(undefined) : err('NOT_FOUND');
    },
    match: () => ok({ hits: [], complete: true }),
  };
}

/** The curation participant behind a recorder: the calls pass through and the log keeps their order. */
function recordedParticipant(name: string, log: string[], inner: ForgetParticipant): ForgetParticipant {
  return {
    prepare: (p, sessionIds) => {
      const result = inner.prepare(p, sessionIds);
      log.push(`prepare:${name}:${result.ok ? 'ok' : result.error.code}`);
      return result;
    },
    complete: (p, token, outcome) => {
      log.push(`complete:${name}:${outcome.ok}`);
      return inner.complete(p, token, outcome);
    },
    match: (p, regex, deadlineMs) => inner.match(p, regex, deadlineMs),
  };
}

/**
 * A scripted caller of the contract order: `prepare` of every participant, then the archive forget, then
 * `complete` of every participant with the archive outcome. A failed `prepare` stops the caller before the
 * archive forget. A failed archive forget still completes every participant, with `ok: false`.
 */
function forgetAsScriptedCaller(
  env: Env, participants: readonly ForgetParticipant[], sessions: readonly number[], archiveForget: () => Result<void>,
): Result<void> {
  const prepared: { readonly participant: ForgetParticipant; readonly token: string }[] = [];
  for (const participant of participants) {
    const result = participant.prepare(env.project, sessions.map(sid));
    if (!result.ok) return result;
    prepared.push({ participant, token: result.value.token });
  }
  const archived = archiveForget();
  let completion: Result<void> = ok(undefined);
  for (const { participant, token } of prepared) {
    const done = participant.complete(env.project, token, { ok: archived.ok });
    if (!done.ok && completion.ok) completion = done;
  }
  return archived.ok ? completion : archived;
}

describe('the forget caller order', () => {
  const FAKE_TOKEN = 'token-fake-0000000000';

  // TP-89, TP-90
  it('prepares every participant, then runs the archive forget, then completes every participant with its own token', () => {
    const env = setup();
    seedWorld(env);
    const log: string[] = [];
    const participants = [
      scriptedParticipant('other', log, ok({ token: FAKE_TOKEN })),
      recordedParticipant('curation', log, createForgetParticipant(participantOptions())),
    ];

    const result = forgetAsScriptedCaller(env, participants, [S1], () => {
      log.push('archive');
      tombstone(env, 1, S1);
      return ok(undefined);
    });

    expect(result).toEqual(ok(undefined));
    expect(log).toEqual([
      'prepare:other:ok', 'prepare:curation:ok', 'archive', 'complete:other:true', 'complete:curation:true',
    ]);
    expect(pending(env)).toEqual([]);
    expect(count(env, 'items')).toBe(1);
  });

  // TP-90
  it('stops at the first failed prepare: the later participants are not asked and the archive forget never runs', () => {
    const env = setup();
    seedWorld(env);
    const log: string[] = [];
    const participants = [
      scriptedParticipant('other', log, err('LOCK_BUSY')),
      recordedParticipant('curation', log, createForgetParticipant(participantOptions())),
    ];

    const result = forgetAsScriptedCaller(env, participants, [S1], () => {
      log.push('archive');
      return ok(undefined);
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    expect(log).toEqual(['prepare:other:LOCK_BUSY']);
    expect(pending(env)).toEqual([]);
  });

  it('keeps the block of a participant that prepared before another prepare failed, and loses no data', () => {
    const env = setup();
    seedWorld(env);
    const log: string[] = [];
    const participants = [
      recordedParticipant('curation', log, createForgetParticipant(participantOptions())),
      scriptedParticipant('other', log, err('LOCK_BUSY')),
    ];

    const result = forgetAsScriptedCaller(env, participants, [S1], () => {
      log.push('archive');
      return ok(undefined);
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    expect(log).toEqual(['prepare:curation:ok', 'prepare:other:LOCK_BUSY']);
    expect(pending(env)).toEqual([{ token: TOKEN_A, session_id: sid(S1), confirmed: 0 }]);
    expect(count(env, 'items')).toBe(3);
  });

  // TP-91
  it('completes every participant with ok false after a failed archive forget, and the participant keeps its block', () => {
    const env = setup();
    seedWorld(env);
    const log: string[] = [];
    const participants = [
      recordedParticipant('curation', log, createForgetParticipant(participantOptions())),
      scriptedParticipant('other', log, ok({ token: FAKE_TOKEN })),
    ];

    const result = forgetAsScriptedCaller(env, participants, [S1], () => {
      log.push('archive');
      return err('LOCK_BUSY');
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    expect(log).toEqual([
      'prepare:curation:ok', 'prepare:other:ok', 'archive', 'complete:curation:false', 'complete:other:false',
    ]);
    expect(pending(env)).toEqual([{ token: TOKEN_A, session_id: sid(S1), confirmed: 0 }]);
    expect(count(env, 'items')).toBe(3);
  });
});

// ---- the time budget of one call ----

/** A clock that only the test moves. The budget of a call runs down on it and on nothing else. */
function fakeClock() {
  let nowMs = 0;
  return { now: () => nowMs, advance: (ms: number): void => { nowMs += ms; } };
}

type FakeClock = ReturnType<typeof fakeClock>;

/** The archive of a script, where each read of the deletion log takes `stepMs` of the budget. */
function slowFeed(clock: FakeClock, stepMs: number, script: ArchiveScript): PurgeArchive {
  const feed = scripted(script);
  return { ...feed.port, listDeletions: (p, request) => { clock.advance(stepMs); return feed.port.listDeletions(p, request); } };
}

/** The real archive, where each proof of a tombstone takes `stepMs` of the budget. */
function slowProof(clock: FakeClock, stepMs: number, seen: string[] = []): PurgeArchive {
  return { ...archive, resolveCitation: (p, citation) => { seen.push(citation); clock.advance(stepMs); return archive.resolveCitation(p, citation); } };
}

/** The busy timeout that each lock step of one kind held, in call order. */
function lockWaits(calls: readonly BusyCall[], sql: 'BEGIN' | 'BEGIN IMMEDIATE' | 'COMMIT'): readonly unknown[] {
  return calls.filter(([statement]) => statement === sql).map(([, timeout]) => timeout);
}

const retentionPages = (count: number) => [
  ...Array.from({ length: count }, (_, index) => deletionPage([[index + 10, 'retention']], index + 1)), deletionPage([], count),
];

describe('the time budget of one call', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('gives every store step of one drain the time that is left of one deadline', () => {
    const env = setup();
    const clock = fakeClock();
    const feed = slowFeed(clock, 100, { listDeletions: retentionPages(3) });
    const calls = recordBusyTimeouts();

    const report = good(drainDeletions(env.store, depsOf({ archive: feed }), deadlineIn(1_000, clock.now)));

    expect(report).toMatchObject({ complete: true, pages: 4 });
    expect(lockWaits(calls, 'BEGIN IMMEDIATE')).toEqual([900, 800, 700]);
    const waits = calls.filter(([sql]) => sql !== 'ROLLBACK').map(([, timeout]) => Number(timeout));
    expect(waits).toEqual([...waits].sort((a, b) => b - a));
  });

  it('gives the write of a prepare the time of the call, and each read after the wait for the child a new budget', () => {
    const env = setup();
    claimAt(env, T0, 4242);
    const clock = fakeClock();
    const children = childSpy(ok(undefined), () => clock.advance(300));
    const calls = recordBusyTimeouts();

    good(prepareForget(env.store, depsOf({ children, now: () => T0 + 10 }), [sid(S1)], deadlineIn(1_000, clock.now)));

    // The two reads before the write run on the call deadline. The reads of the claim before and after the wait have
    // the budget of one call (500 ms), because the wait for the child takes nothing from the deadline of the write.
    expect(lockWaits(calls, 'BEGIN')).toEqual([1_000, 1_000, 500, 500]);
    expect(lockWaits(calls, 'BEGIN IMMEDIATE')).toEqual([1_000]);
    expect(lockWaits(calls, 'COMMIT')[0]).toBe(1_000);
  });

  it('stops a drain between pages when the deadline is spent, and a later call finishes from the cursor', () => {
    const env = setup();
    const clock = fakeClock();
    const feed = slowFeed(clock, 400, { listDeletions: retentionPages(6) });

    const first = good(drainDeletions(env.store, depsOf({ archive: feed }), deadlineIn(1_000, clock.now)));

    expect(first).toMatchObject({ complete: false, pages: 3 });
    expect(deletionsCursor(env)).toBe(3);
    const second = good(drainDeletions(env.store, depsOf({ archive: feed })));
    expect(second).toMatchObject({ complete: true, pages: 4 });
    expect(deletionsCursor(env)).toBe(6);
  });

  it('reads no page when the deadline is spent before the drain starts', () => {
    const env = setup();
    const feed = scripted({ listDeletions: retentionPages(1) });

    const report = good(drainDeletions(env.store, depsOf({ archive: feed.port }), deadlineIn(0)));

    expect(report).toMatchObject({ complete: false, pages: 0 });
    expect(feed.stub.calls.filter(call => call.name === 'listDeletions')).toEqual([]);
    expect(deletionsCursor(env)).toBeUndefined();
  });

  it('refuses prepare with LOCK_BUSY, stops no child and writes nothing when the deadline is spent', () => {
    const env = setup();
    seedWorld(env);
    claimAt(env, T0, 4242);
    const children = childSpy();
    const before = revisionOf(env);

    const result = prepareForget(env.store, depsOf({ children, now: () => T0 + 10 }), [sid(S1)], deadlineIn(0));

    expect(result).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    expect(children.stopped).toEqual([]);
    expect(pending(env)).toEqual([]);
    expect(revisionOf(env)).toBe(before);
  });

  it('keeps the recorded row when the deadline of the call ends while the child stops: the wait has its own bound', () => {
    const env = setup();
    claimAt(env, T0, 4242);
    const clock = fakeClock();
    const children = childSpy(ok(undefined), () => clock.advance(600));
    const deps = depsOf({ children, now: () => T0 + 10 });

    const prepared = good(prepareForget(env.store, deps, [sid(S1)], deadlineIn(500, clock.now)));

    expect(pending(env)).toEqual([{ token: prepared.token, session_id: sid(S1), confirmed: 0 }]);
  });

  it('withdraws the rows and fails with CLAIM_HELD when the wait for the child gives up', () => {
    const env = setup();
    claimAt(env, T0, 4242);
    const children = childSpy(curationErr('CURATION_CLAIM_HELD'));

    const result = prepareForget(env.store, depsOf({ children, now: () => T0 + 10 }), [sid(S1)]);

    expect(result).toMatchObject({ ok: false, error: { code: 'CURATION_CLAIM_HELD' } });
    expect(pending(env)).toEqual([]);
    expect(good(prepareForget(env.store, depsOf({ children: childSpy(), now: () => T0 + 10 }), [sid(S1)]))).toHaveProperty('token');
  });

  it('refuses complete with LOCK_BUSY and changes nothing when the deadline is spent, and a retry finishes', () => {
    const env = setup();
    seedWorld(env);
    const token = good(prepareForget(env.store, depsOf(), [sid(S1)])).token;
    tombstone(env, 1, S1);
    const before = revisionOf(env);

    const result = completeForget(env.store, depsOf(), token, { ok: true }, deadlineIn(0));

    expect(result).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    expect(pending(env)).toEqual([{ token, session_id: sid(S1), confirmed: 0 }]);
    expect(count(env, 'items')).toBe(3);
    expect(revisionOf(env)).toBe(before);
    expect(completeForget(env.store, depsOf(), token, { ok: true })).toEqual(ok(undefined));
    expect(count(env, 'items')).toBe(1);
  });

  it('keeps the data when the deadline ends between the tombstone proof and the purge, and a retry finishes', () => {
    const env = setup();
    seedWorld(env);
    const token = good(prepareForget(env.store, depsOf(), [sid(S1)])).token;
    tombstone(env, 1, S1);
    const clock = fakeClock();

    const result = completeForget(env.store, depsOf({ archive: slowProof(clock, 600) }), token, { ok: true }, deadlineIn(500, clock.now));

    expect(result).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    expect(pending(env)).toEqual([{ token, session_id: sid(S1), confirmed: 1 }]);
    expect(count(env, 'items')).toBe(3);
    expect(completeForget(env.store, depsOf(), token, { ok: true })).toEqual(ok(undefined));
    expect(count(env, 'items')).toBe(1);
  });

  it('asks the archive for no further tombstone once the deadline is spent', () => {
    const env = setup();
    seedWorld(env);
    const token = good(prepareForget(env.store, depsOf(), [sid(S1), sid(S2)])).token;
    tombstone(env, 1, S1);
    tombstone(env, 2, S2);
    const clock = fakeClock();
    const asked: string[] = [];

    const result = completeForget(
      env.store, depsOf({ archive: slowProof(clock, 600, asked) }), token, { ok: true }, deadlineIn(500, clock.now),
    );

    expect(result).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    expect(asked).toEqual([`${sid(S1)}#1`]);
    expect(count(env, 'items')).toBe(3);
  });

  it('refuses an item purge with LOCK_BUSY and removes nothing when the deadline is spent', () => {
    const env = setup();
    seedWorld(env);
    const before = revisionOf(env);

    const result = purgeItems(env.store, envOf(), [itemId('keep')], deadlineIn(0));

    expect(result).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    expect(count(env, 'items')).toBe(3);
    expect(revisionOf(env)).toBe(before);
  });

  it('spends one budget on the open and the step of a participant call', () => {
    const env = setup();
    seedWorld(env);
    const participant = createForgetParticipant(participantOptions({ busyMs: 0 }));

    expect(participant.prepare(env.project, [sid(S1)])).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });

    expect(pending(env)).toEqual([]);
  });

  it('runs the budget of a participant call on the injected clock', () => {
    const env = setup();
    seedWorld(env);
    // The first read starts the budget. Every later read is past it, so the call stops before its first step.
    let reads = 0;
    const participant = createForgetParticipant(participantOptions({ clock: () => (reads++ === 0 ? 0 : 10_000) }));

    expect(participant.prepare(env.project, [sid(S1)])).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });

    expect(pending(env)).toEqual([]);
  });
});

describe('purge residue in the database file', () => {
  // Many rows of different length, so that the purge moves rows between pages. A moved row can leave an old copy in
  // the free space of a live page, which secure delete alone does not clear.
  function largeItem(n: number, mark: string, session: number, version: number): RuleItem {
    const slug = `row-${String(n).padStart(3, '0')}`;
    const pad = 'x'.repeat(100 + ((n * 37 + version * 101) % 700));
    return ruleItem(slug, mark, [session], {
      state: n % 4 === 0 ? 'active' : 'candidate',
      fields: { type: (['decision', 'pitfall', 'lesson'] as const)[n % 3] ?? 'lesson', title: `Title ${mark} ${version}`, line: `Line ${slug}`, body: `Body ${mark}${n} ${pad}`, why: `Why ${mark}${n}` },
    });
  }

  it('leaves no byte of the purged items in any file after a purge of many rows of mixed length', () => {
    const env = setup();
    // Within the caps of the store: 15 active items of three types and 45 candidates.
    const ROWS = 60;
    for (let version = 0; version < 4; version += 1) {
      const items = Array.from({ length: ROWS }, (_, n) => {
        const purged = n % 2 === 0;
        const item = largeItem(n, purged ? MARKER : KEEP, purged ? S1 : S3, version);
        return { kind: 'put' as const, item, evidence: [cite(purged ? S1 : S3, version + 1)] };
      });
      commit(env, { nowMs: T0 + 10 + version, items });
    }
    expect(readFileSync(env.dbPath).includes(MARKER)).toBe(true);

    good(purgeSessions(env.store, envOf(), [sid(S1)]));

    const files = readdirSync(env.curationDir).filter(name => name.startsWith('curation.db'));
    expect(files).toEqual(['curation.db']);
    for (const name of files) expect(readFileSync(join(env.curationDir, name)).includes(MARKER)).toBe(false);
    expect(readFileSync(env.dbPath).includes(KEEP)).toBe(true);
  });
});

it.each([itemId('alpha'), sid(S1), `${sid(S1)}#1`])('clears failure key %s on session purge', key => {
  const env = setup();
  seedWorld(env);
  commit(env, { budget: { failureKey: key, failureCount: 2, backoffUntilMs: T0 + 1_000 } });

  good(purgeSessions(env.store, envOf(), [sid(S1)]));

  expect(good(readSnapshot(env.store, { deadline: limit })).budgets).toMatchObject({
    failureKey: null, failureCount: 2, backoffUntilMs: T0 + 1_000,
  });
});

it('clears the failure key on explicit note purge', () => {
  const env = setup();
  seedWorld(env);
  commit(env, { budget: { failureKey: itemId('alpha') } });

  good(purgeItems(env.store, envOf(), [itemId('alpha')]));

  expect(good(readSnapshot(env.store, { deadline: limit })).budgets.failureKey).toBeNull();
});

it('keeps a failure key that names a note outside the purge', () => {
  const env = setup();
  seedWorld(env);
  commit(env, { budget: { failureKey: itemId('keep') } });

  good(purgeSessions(env.store, envOf(), [sid(S1)]));

  expect(good(readSnapshot(env.store, { deadline: limit })).budgets.failureKey).toBe(itemId('keep'));
});

it('clears replacement links and attempts that name purged notes and sessions', () => {
  const env = setup();
  seedWorld(env);
  raw(env, db => {
    db.prepare('UPDATE items SET replaces = ? WHERE id = ?').run(itemId('alpha'), itemId('keep'));
    db.prepare(`INSERT INTO graveyard (item_id, type, title, line, body, why, removed_ms, replaces)
      VALUES (?, 'lesson', 't', 'l', 'b', 'w', 1, ?)`).run(itemId('buried-keep'), itemId('alpha'));
    const add = db.prepare('INSERT INTO attempts (mode, key, count, updated_ms) VALUES (?, ?, 1, 1)');
    add.run('check', itemId('alpha'));
    add.run('check', itemId('keep'));
    const ranges = JSON.stringify([{ sessionId: sid(S1), fromSeq: 1, toSeq: 1, userSeqs: [1] }]);
    db.prepare("INSERT INTO attempts (mode, key, count, updated_ms, ranges) VALUES ('extract', ?, 1, 1, ?)")
      .run(`${sid(S1)}#1`, ranges);
  });

  good(purgeSessions(env.store, envOf(), [sid(S1)]));

  expect(rows(env, 'SELECT replaces FROM items')).toEqual([{ replaces: null }]);
  expect(rows(env, 'SELECT replaces FROM graveyard')).toEqual([{ replaces: null }]);
  expect(rows(env, 'SELECT mode, key FROM attempts')).toEqual([{ mode: 'check', key: itemId('keep') }]);
});

it('clears a paid batch when a saved range names a purged session outside its key', () => {
  const env = setup();
  const key = `${sid(S2)}#1`;
  const keep = `${sid(S3)}#1`;
  good(withTx(env.store, { mode: 'write', deadline: limit }, tx => {
    good(addAttempt(tx, 'extract', key, T0, [
      { sessionId: sid(S2), fromSeq: 1, toSeq: 2, userSeqs: [1, 2] },
      { sessionId: sid(S1), fromSeq: 1, toSeq: 2, userSeqs: [1, 2] },
    ]));
    return addAttempt(tx, 'extract', keep, T0, [{ sessionId: sid(S3), fromSeq: 1, toSeq: 2, userSeqs: [1, 2] }]);
  }));

  good(purgeSessions(env.store, envOf(), [sid(S1)]));

  expect(rows(env, 'SELECT key FROM attempts ORDER BY key')).toEqual([{ key: keep }]);
});
