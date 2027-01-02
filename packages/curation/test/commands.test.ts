import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { NAMES, err, ok, parseSessionId } from '@internal/contract';
import type { Citation, SessionId } from '@internal/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as index from '../src/index.js';
import { formatMutation, formatPromote, formatPurge, formatShow, formatStatus } from '../src/core/report.js';
import type { MutationReport, PromoteReport, PurgeCommandReport, ShowReport } from '../src/core/report.js';
import type { ShellResult } from '../src/core/errors.js';
import { INDEX_FILE, parseIndexFile } from '../src/core/hook-files.js';
import { planPromotion } from '../src/core/promote.js';
import type { Sha256, SkillPlan } from '../src/core/promote.js';
import type { RuleItem } from '../src/core/rules.js';
import { parseItemId } from '../src/core/schema.js';
import type { ItemId, ItemType } from '../src/core/schema.js';
import { runCommand } from '../src/shell/cli.js';
import { commands } from '../src/shell/commands.js';
import type { CommandOptions } from '../src/shell/commands.js';
import { closeStore, createStore } from '../src/shell/db.js';
import type { Store } from '../src/shell/db.js';
import { refreshIndexFile } from '../src/shell/index-file.js';
import { purgeItems } from '../src/shell/purge-tx.js';
import type { PurgeEnv } from '../src/shell/purge-tx.js';
import { archive } from '../src/shell/ports.js';
import { commitPlan, setReviewState } from '../src/shell/store.js';
import type { CommitPlan, ItemWrite } from '../src/shell/store.js';
import {
  appendFixtureEvent, appendFixtureTombstone, fixtureState, sessionFixture, writeFixtureHeader, writeFixtureState,
} from '../../../tests/helpers/record-fixture.js';
import { projectBytes, unwrap } from '../../../tests/helpers/archive-project.js';
import { createArchiveStub } from './fixtures/archive-stub.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import type { TestProject } from './fixtures/env.js';
import { stoppedClock } from './fixtures/busy.js';
import { makeFormat1 } from './fixtures/schema-v1.js';


useHomeTrap();

const limit = { remainingMs: () => 2_000 };
const T0 = 1_700_000_000_000;
// A distinctive string that no report or error text can hold by chance.
const MARKER = 'zq-command-marker-4b81e2';
const TOKEN_A = 'token-aaaaaaaaaaaaaaaa';
const TOKEN_B = 'token-bbbbbbbbbbbbbbbb';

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
  const store = good(createStore(project.project, { deadline: limit }));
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

function ruleItem(slug: string, type: ItemType, sessions: readonly number[], over: Partial<RuleItem> = {}): RuleItem {
  return {
    id: itemId(slug), state: 'active',
    fields: { type, title: `Title ${MARKER}`, line: `Line ${slug}`, body: `Body ${MARKER}`, why: `Why ${MARKER}` },
    pinned: false, createdAtMs: T0, activeSinceMs: T0,
    sources: sessions.map(session => ({ sessionId: sid(session), gone: false })), ...over,
  };
}

function put(slug: string, type: ItemType, sessions: readonly number[], over: Partial<RuleItem> = {}): ItemWrite {
  return { kind: 'put', item: ruleItem(slug, type, sessions, over), evidence: sessions.map(session => cite(session)) };
}

function commit(env: Env, over: Partial<CommitPlan>): void {
  good(commitPlan(env.store, { nowMs: T0 + 10, guard: { generation: 1 }, ...over }, limit));
}

function envOf(): PurgeEnv {
  return { archive, stages: { cleanup: () => ok(undefined), readText: () => ok([]) }, now: () => T0 + 100, busyMs: 500, clock: stoppedClock };
}

const options: CommandOptions = { now: () => T0 + 100, busyMs: 500, clock: stoppedClock };

function runStatus(env: Env, over: CommandOptions = {}) {
  return commands.status.run(env.project, good(commands.status.parse([])), { ...options, ...over });
}

describe('the status command', () => {
  it('counts active notes and candidates that are ready for the second look', () => {
    const env = setup();
    commit(env, { items: [put('ready', 'wish', [1], { state: 'candidate', activeSinceMs: null, look: 'ready' }),
      put('old', 'lesson', [1], { look: 'ready' }), put('wait', 'lesson', [1], { look: 'wait' })] });

    const report = good(runStatus(env));

    expect(formatStatus(report)).toContain('notes ready for the second look: 2');
  });

  // TP-110
  it('reports counts, source loss, promoted notices, parked batches, pending forgets, purge debt and the review state', () => {
    const env = setup();
    commit(env, {
      items: [
        put('alpha', 'lesson', [1]), put('dec', 'decision', [1]),
        put('cand', 'pitfall', [2], { state: 'candidate', activeSinceMs: null }),
        { kind: 'put', item: ruleItem('old', 'lesson', [3], { sources: [{ sessionId: sid(3), gone: true }] }), evidence: [cite(3)] },
        put('promo', 'lesson', [1], { state: 'promoted' }),
      ],
      parked: [{ sessionId: sid(1), fromSeq: 1, toSeq: 3, code: 'CURATION_TEXT' }],
      // Two items that the last review changed (one of them twice), one user operation, and one older review.
      ops: [
        { op: 'review-patch', itemId: itemId('alpha') }, { op: 'review-supersede', itemId: itemId('alpha') },
        { op: 'review-retire', itemId: itemId('dec') }, { op: 'retire', itemId: itemId('cand') },
      ],
    });
    commit(env, { nowMs: T0 + 1, ops: [{ op: 'review-patch', itemId: itemId('old') }] });
    raw(env, db => {
      db.prepare(`INSERT INTO promotion_intents (item_id, slug, folder_dev, folder_ino, item_revision, generation,
        content_sha, created_ms) VALUES (?, 'my-skill', '1', '2', 1, 1, ?, ?)`).run(itemId('promo'), 'a'.repeat(64), T0);
    });
    good(purgeItems(env.store, envOf(), [itemId('promo')]));
    good(setReviewState(env.store, { generation: 1, nowMs: T0 + 20, lastReviewMs: T0 + 5, reviewDue: true }, limit));
    raw(env, db => {
      db.exec('UPDATE identity SET debt = 1');
      db.prepare('INSERT INTO pending_purges (token, session_id, created_ms, confirmed) VALUES (?, ?, ?, 0)').run(TOKEN_A, sid(1), T0);
      db.prepare('INSERT INTO pending_purges (token, session_id, created_ms, confirmed) VALUES (?, ?, ?, 1)').run(TOKEN_B, sid(2), T0);
    });

    const report = good(runStatus(env));

    expect(report).toEqual({
      installed: true, enabled: true, generation: 1, revision: expect.any(Number), curator: { state: 'none' },
      dailyUsage: { calls: 0, tokens: 0 },
      waitingText: { chars: 0, oldestMs: null },
      readyForLook: 0,
      items: {
        total: 4,
        byState: {
          candidate: { wish: 0, decision: 0, pitfall: 1, lesson: 0 }, active: { wish: 0, decision: 1, pitfall: 0, lesson: 2 },
          deprecated: { wish: 0, decision: 0, pitfall: 0, lesson: 0 }, retired: { wish: 0, decision: 0, pitfall: 0, lesson: 0 },
          promoted: { wish: 0, decision: 0, pitfall: 0, lesson: 0 },
        },
      },
      pendingForgets: { total: 2, unconfirmed: 1, sessions: 2 },
      purgeIncomplete: true,
      sourcesGone: 1,
      promotedNotices: { total: 1, paths: ['.claude/skills/my-skill/SKILL.md'] },
      parkedBatches: { total: 1, recent: [{ sessionId: sid(1), fromSeq: 1, toSeq: 3, code: 'CURATION_TEXT' }] },
      review: { lastReviewMs: T0 + 5, due: true, next: { kind: 'due' }, changedItems: { total: 2, ids: [itemId('alpha'), itemId('dec')] } },
    });
    expect(formatStatus(report)).toContain(`items changed by the last review: 2 (${itemId('alpha')}, ${itemId('dec')})`);
  });

  it('reports a project without a store as not installed, in the data and not as an error', () => {
    const project = createTestProject();

    const result = commands.status.run(project.project, good(commands.status.parse([])), options);

    expect(result).toEqual(ok({ installed: false }));
    expect(formatStatus(good(result))).toBe('curation: not installed');
  });

  it('changes no byte and creates no file, and reports a disabled store as data', () => {
    const env = setup();
    commit(env, { items: [put('alpha', 'lesson', [1])] });
    raw(env, db => { db.exec('UPDATE identity SET enabled = 0'); });
    const before = readFileSync(env.dbPath);
    const files = readdirSync(env.curationDir);

    const report = good(runStatus(env));

    expect(report).toMatchObject({ installed: true, enabled: false });
    expect(readFileSync(env.dbPath).equals(before)).toBe(true);
    expect(readdirSync(env.curationDir)).toEqual(files);
  });

  const NONE_COUNTED = {
    stored: 0, waiting: 0, folderGone: 0, noAnswer: 0, held: 0, overLimit: 0, tooLarge: 0, unknownRows: 0,
  };
  const counting = (agents: Readonly<Record<string, typeof NONE_COUNTED>>): CommandOptions => ({
    archive: { ...archive, agentSessionCounts: () => ok(agents) },
  });

  it('sums what waits among the sessions of other agents, names no agent, and changes no byte', () => {
    const env = setup();
    const before = readFileSync(env.dbPath);
    const files = readdirSync(env.curationDir);

    const report = good(runStatus(env, counting({
      codex: { ...NONE_COUNTED, stored: 3, waiting: 40, unknownRows: 2 },
      opencode: { ...NONE_COUNTED, waiting: 1, overLimit: 1, unknownRows: 10 },
    })));

    expect(report).toMatchObject({ otherAgents: { waiting: 41, overLimit: 1, unknownRows: 12 } });
    expect(JSON.stringify(report)).not.toContain('codex');
    expect(formatStatus(report)).toContain('older sessions of other agents: 41 (run archive init to add them)\n');
    expect(readFileSync(env.dbPath).equals(before)).toBe(true);
    expect(readdirSync(env.curationDir)).toEqual(files);
  });

  it('asks for the counts of this project, and has no field when nothing waits', () => {
    const env = setup();
    const asked: unknown[] = [];

    const report = good(runStatus(env, {
      archive: { ...archive, agentSessionCounts: p => { asked.push(p); return ok({ codex: { ...NONE_COUNTED, stored: 4 } }); } },
    }));

    expect(asked).toEqual([env.project]);
    expect(report).not.toHaveProperty('otherAgents');
    expect(formatStatus(report)).not.toContain('other agents');
  });

  it('reports the store with no line of other agents when the counts cannot be read', () => {
    const env = setup();

    const report = good(runStatus(env, { archive: { ...archive, agentSessionCounts: () => err('UNTRUSTED_FILE') } }));

    expect(report).toMatchObject({ installed: true, enabled: true });
    expect(report).not.toHaveProperty('otherAgents');
    expect(formatStatus(report)).not.toContain('other agents');
  });

  it('refuses a file that is not a curation store with a safe code and no stored text', () => {
    const env = setup();
    closeStore(env.store);
    writeFileSync(env.dbPath, Buffer.from(`not a database ${MARKER}`), { mode: 0o600 });

    const result = runStatus(env);

    expect(result).toMatchObject({ ok: false, error: { code: 'CURATION_STORE_FOREIGN' } });
    expect(JSON.stringify(result)).not.toContain(MARKER);
  });

  // TP-32 (status part)
  it('never echoes item text, a pending token or an argument in the report, the text or an error', () => {
    const env = setup();
    commit(env, { items: [put('alpha', 'lesson', [1])] });
    raw(env, db => {
      db.prepare('INSERT INTO pending_purges (token, session_id, created_ms, confirmed) VALUES (?, ?, ?, 0)').run(TOKEN_A, sid(1), T0);
    });

    const report = good(runStatus(env));
    const printed = `${JSON.stringify(report)}\n${formatStatus(report)}`;
    const badArgument = commands.status.parse([MARKER]);

    expect(printed).not.toContain(MARKER);
    expect(printed).not.toContain(TOKEN_A);
    expect(badArgument).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(JSON.stringify(badArgument)).not.toContain(MARKER);
  });
});

// ---- show ----

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const EVENT_MARKER = 'zq-event-text-91c3d7';
const AT = '2026-12-14T00:00:00Z';

function eventAt(seq: number, head: string | null) {
  return {
    seq, ts: AT, kind: 'user', agent: 'main', tool: null, tool_use_id: null, head,
    text: `Event ${EVENT_MARKER}`, truncated: false, redactions: 0, source_uid: `${sid(1)}:${seq - 1}`,
  };
}

/** Session 1 holds two live events, one with a head commit. Session 2 has a tombstone. Session 3 is unknown. */
function seedArchive(env: Env): void {
  const header = sessionFixture(env.project, sid(1), 1, 2);
  unwrap(writeFixtureState(env.project, fixtureState({ published: 1 })));
  unwrap(writeFixtureHeader(env.project, header));
  unwrap(appendFixtureEvent(env.project, header, eventAt(1, HEAD)));
  unwrap(appendFixtureEvent(env.project, header, eventAt(2, null)));
  unwrap(appendFixtureTombstone(env.project, { n: 1, session_id: sid(2), deleted_at: AT, reason: 'forget' }));
}

function runShow(env: Env, id: string, over: CommandOptions = {}): ShellResult<ShowReport> {
  const args = commands.show.parse([id]);
  return args.ok ? commands.show.run(env.project, args.value, { ...options, ...over }) : args;
}

describe('the show command', () => {
  // TP-111
  it('prints the item text, each citation and the head commit of each event that the archive holds', () => {
    const env = setup();
    seedArchive(env);
    commit(env, {
      items: [{
        kind: 'put',
        item: ruleItem('alpha', 'lesson', [1, 2, 3, 4], {
          pinned: true, sources: [1, 2, 3, 4].map(session => ({ sessionId: sid(session), gone: session === 4 })),
        }),
        evidence: [cite(1, 1), cite(1, 2), cite(2), cite(3), cite(4)],
      }],
    });

    const report = good(runShow(env, itemId('alpha')));

    expect(report.item).toMatchObject({
      id: itemId('alpha'), state: 'active', type: 'lesson', pinned: true, title: `Title ${MARKER}`,
      line: 'Line alpha', body: `Body ${MARKER}`, why: `Why ${MARKER}`,
    });
    expect(report.citations).toEqual([
      { citation: `${sid(1)}#1`, source: { status: 'available', head: HEAD } },
      { citation: `${sid(1)}#2`, source: { status: 'available', head: null } },
      { citation: `${sid(2)}#1`, source: { status: 'deleted' } },
      { citation: `${sid(3)}#1`, source: { status: 'unavailable', code: 'NOT_FOUND' } },
      { citation: `${sid(4)}#1`, source: { status: 'deleted' } },
    ]);
    expect(report.moreCitations).toBe(0);
    const printed = `${JSON.stringify(report)}\n${formatShow(report)}`;
    expect(printed).toContain(MARKER);
    expect(printed).toContain(HEAD);
    expect(printed).not.toContain(EVENT_MARKER);
  });

  it('asks the archive nothing for a source that retention marked gone, and prints an archive failure as a code', () => {
    const env = setup();
    commit(env, {
      items: [{
        kind: 'put',
        item: ruleItem('alpha', 'lesson', [1, 2], { sources: [{ sessionId: sid(1), gone: false }, { sessionId: sid(2), gone: true }] }),
        evidence: [cite(1), cite(2)],
      }],
    });
    const stub = createArchiveStub({ resolveCitation: [err('LOCK_BUSY')] });

    const report = good(runShow(env, itemId('alpha'), { archive: { ...archive, resolveCitation: stub.port.resolveCitation } }));

    expect(stub.calls.map(call => call.args[1])).toEqual([`${sid(1)}#1`]);
    expect(report.citations.map(entry => entry.source)).toEqual([{ status: 'unavailable', code: 'LOCK_BUSY' }, { status: 'deleted' }]);
  });

  it('resolves at most 60 citations and counts the rest', () => {
    const env = setup();
    const evidence = Array.from({ length: 70 }, (_, index) => cite(1, index + 1));
    commit(env, { items: [{ kind: 'put', item: ruleItem('alpha', 'lesson', [1]), evidence }] });
    const stub = createArchiveStub({ resolveCitation: Array.from({ length: 60 }, () => ok({ deleted: true } as const)) });

    const report = good(runShow(env, itemId('alpha'), { archive: { ...archive, resolveCitation: stub.port.resolveCitation } }));

    expect(report.citations).toHaveLength(60);
    expect(report.moreCitations).toBe(10);
    expect(stub.calls).toHaveLength(60);
  });

  // TP-114 (show)
  it('returns an error for an unknown item id and changes nothing', () => {
    const env = setup();
    commit(env, { items: [put('alpha', 'lesson', [1])] });
    const before = readFileSync(env.dbPath);

    expect(runShow(env, itemId('missing'))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(readFileSync(env.dbPath).equals(before)).toBe(true);
  });

  it('refuses a malformed id, a wrong argument count and a project without a store, and echoes no argument', () => {
    const env = setup();
    const empty = createTestProject();
    const malformed = commands.show.parse([`Not An Id ${MARKER}`]);

    expect(malformed).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(JSON.stringify(malformed)).not.toContain(MARKER);
    expect(commands.show.parse([])).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(commands.show.parse([itemId('alpha'), itemId('beta')])).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(commands.show.parse([7])).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(runShow({ ...env, project: empty.project }, itemId('alpha'))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  // TP-32 (show part)
  it('puts no event text and no store text into an error', () => {
    const env = setup();
    commit(env, { items: [put('alpha', 'lesson', [1])] });
    closeStore(env.store);
    writeFileSync(env.dbPath, Buffer.from(`not a database ${MARKER}`), { mode: 0o600 });

    const failed = runShow(env, itemId('alpha'));

    expect(failed).toMatchObject({ ok: false, error: { code: 'CURATION_STORE_FOREIGN' } });
    expect(JSON.stringify(failed)).not.toContain(MARKER);
  });
});

// ---- purge ----

function runPurge(env: Env, id: string, over: CommandOptions = {}): ShellResult<PurgeCommandReport> {
  const args = commands.purge.parse([id]);
  return args.ok ? commands.purge.run(env.project, args.value, { ...options, ...over }) : args;
}

function pendingRow(env: Env, token: string, session: number, confirmed: 0 | 1): void {
  raw(env, db => {
    db.prepare('INSERT INTO pending_purges (token, session_id, created_ms, confirmed) VALUES (?, ?, ?, ?)')
      .run(token, sid(session), T0, confirmed);
  });
}

function revisionOf(env: Env): number {
  return Number(rows(env, 'SELECT store_revision AS revision FROM identity')[0]?.revision);
}

/** Item `alpha` cites S1 and has a history version. Item `keep` cites S3. Item `promo` cites S1 and is promoted. */
function seedItems(env: Env): void {
  commit(env, { items: [put('alpha', 'lesson', [1]), put('keep', 'lesson', [3]), put('promo', 'lesson', [1], { state: 'promoted' })] });
  commit(env, {
    items: [{
      kind: 'put',
      item: { ...ruleItem('alpha', 'lesson', [1]), fields: { ...ruleItem('alpha', 'lesson', [1]).fields, title: `Changed ${MARKER}` } },
    }],
  });
  raw(env, db => {
    db.prepare(`INSERT INTO promotion_intents (item_id, slug, folder_dev, folder_ino, item_revision, generation,
      content_sha, created_ms) VALUES (?, 'my-skill', '1', '2', 1, 1, ?, ?)`).run(itemId('promo'), 'a'.repeat(64), T0);
  });
}

describe('the purge command', () => {
  // TP-112 (purge part)
  it('removes the item and its copies and records one operation row without text', () => {
    const env = setup();
    seedItems(env);
    const revision = revisionOf(env);

    const report = good(runPurge(env, itemId('alpha')));

    expect(report).toMatchObject({ itemId: itemId('alpha'), removed: { items: 1, history: 1, graveyard: 0, notices: 0 } });
    expect(count(env, 'items', `id = '${itemId('alpha')}'`)).toBe(0);
    expect(count(env, 'history')).toBe(0);
    expect(count(env, 'items')).toBe(2);
    expect(revisionOf(env)).toBeGreaterThan(revision);
    expect(rows(env, 'SELECT op, item_id, from_state, to_state FROM ops')).toEqual([
      { op: 'purge', item_id: 'purged-79708ccaa8482274', from_state: 'active', to_state: null },
    ]);
    expect(JSON.stringify(rows(env, 'SELECT * FROM ops'))).not.toContain(MARKER);
  });

  it('records one operation row for an item that only has a graveyard copy, and removes the copy', () => {
    const env = setup();
    seedItems(env);
    commit(env, { items: [{ kind: 'bury', itemId: itemId('keep'), reason: `Reason ${MARKER}` }] });

    const report = good(runPurge(env, itemId('keep')));

    expect(report.removed).toEqual({ items: 0, history: 0, graveyard: 1, notices: 0 });
    expect(count(env, 'graveyard')).toBe(0);
    expect(rows(env, `SELECT op, item_id, from_state, to_state FROM ops WHERE op = 'purge'`)).toEqual([
      { op: 'purge', item_id: 'purged-1c3ab5674942c1ae', from_state: null, to_state: null },
    ]);
    expect(JSON.stringify(rows(env, 'SELECT * FROM ops'))).not.toContain(MARKER);
  });

  it('keeps a promoted-skill notice with the skill path, and never touches the skill file', () => {
    const env = setup();
    seedItems(env);

    const report = good(runPurge(env, itemId('promo')));
    const status = good(runStatus(env));

    expect(report.removed).toMatchObject({ items: 1, notices: 1 });
    expect(status).toMatchObject({ promotedNotices: { total: 1, paths: ['.claude/skills/my-skill/SKILL.md'] } });
  });

  it('stops with LOCK_BUSY and removes nothing when the time budget of the command is spent, and a retry purges', () => {
    const env = setup();
    seedItems(env);
    const revision = revisionOf(env);

    expect(runPurge(env, itemId('alpha'), { busyMs: 0 })).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });

    expect(count(env, 'items')).toBe(3);
    expect(revisionOf(env)).toBe(revision);
    expect(good(runPurge(env, itemId('alpha'))).removed.items).toBe(1);
  });

  it('runs the time budget of the command on the injected clock', () => {
    const env = setup();
    seedItems(env);
    // The first read starts the budget. Every later read is past it, so the command stops before its first step.
    let reads = 0;
    const jumping = (): number => (reads++ === 0 ? 0 : 10_000);

    expect(runPurge(env, itemId('alpha'), { clock: jumping })).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });

    expect(count(env, 'items')).toBe(3);
  });

  it('runs while the identity is disabled', () => {
    const env = setup();
    seedItems(env);
    raw(env, db => { db.exec('UPDATE identity SET enabled = 0'); });

    expect(good(runPurge(env, itemId('alpha'))).removed.items).toBe(1);
    expect(count(env, 'items', `id = '${itemId('alpha')}'`)).toBe(0);
  });

  // TP-114 (purge)
  it('returns an error for an unknown item id and changes nothing, not even a recorded forget', () => {
    const env = setup();
    seedItems(env);
    pendingRow(env, TOKEN_A, 3, 1);
    const stub = createArchiveStub({});
    const before = readFileSync(env.dbPath);

    const result = runPurge(env, itemId('missing'), { archive: { ...archive, resolveCitation: stub.port.resolveCitation } });

    expect(result).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(readFileSync(env.dbPath).equals(before)).toBe(true);
    expect(stub.calls).toEqual([]);
  });

  it('refuses a malformed id and an absent store, and echoes no argument', () => {
    const empty = createTestProject();
    const malformed = commands.purge.parse([`Not An Id ${MARKER}`]);

    expect(malformed).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(JSON.stringify(malformed)).not.toContain(MARKER);
    expect(commands.purge.parse([])).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    const absent = commands.purge.run(empty.project, { itemId: itemId('alpha') }, options);
    expect(absent).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  it('reports the purge as incomplete when the cleanup fails, with the data already gone', () => {
    const env = setup();
    seedItems(env);
    const stages = { cleanup: () => err('UNTRUSTED_FILE' as const), readText: () => ok([]) };

    const result = runPurge(env, itemId('alpha'), { stages });

    expect(result).toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_INCOMPLETE' } });
    expect(count(env, 'items', `id = '${itemId('alpha')}'`)).toBe(0);
    expect(good(runStatus(env))).toMatchObject({ purgeIncomplete: true });
  });

  it('finishes a forget whose successful outcome is recorded once the tombstone exists', () => {
    const env = setup();
    seedItems(env);
    unwrap(writeFixtureState(env.project, fixtureState({ published: 1 })));
    unwrap(appendFixtureTombstone(env.project, { n: 1, session_id: sid(1), deleted_at: AT, reason: 'forget' }));
    pendingRow(env, TOKEN_A, 1, 1);

    const report = good(runPurge(env, itemId('keep')));

    expect(report.forgets).toEqual({ resumedSessions: 1, pending: { total: 0, unconfirmed: 0, sessions: 0 }, blockedBy: null });
    expect(count(env, 'items')).toBe(0);
    expect(count(env, 'pending_purges')).toBe(0);
  });

  it('keeps the block and reports a retry for a recorded forget with no tombstone yet', () => {
    const env = setup();
    seedItems(env);
    unwrap(writeFixtureState(env.project, fixtureState({ published: 1 })));
    pendingRow(env, TOKEN_A, 1, 1);

    const report = good(runPurge(env, itemId('keep')));

    expect(report.forgets).toEqual({ resumedSessions: 0, pending: { total: 1, unconfirmed: 0, sessions: 1 }, blockedBy: null });
    expect(formatPurge(report)).toContain('recorded forgets waiting: 1 (run purge again later)');
    expect(count(env, 'items', `id = '${itemId('alpha')}'`)).toBe(1);
    expect(count(env, 'pending_purges')).toBe(1);
  });

  it('never resumes a forget that has no recorded success: it keeps the block and asks no archive question', () => {
    const env = setup();
    seedItems(env);
    pendingRow(env, TOKEN_B, 1, 0);
    const stub = createArchiveStub({});

    const report = good(runPurge(env, itemId('keep'), { archive: { ...archive, resolveCitation: stub.port.resolveCitation } }));

    expect(report.forgets).toEqual({ resumedSessions: 0, pending: { total: 1, unconfirmed: 1, sessions: 1 }, blockedBy: null });
    expect(formatPurge(report)).toContain('unconfirmed forgets: 1 (run the archive forget again)');
    expect(stub.calls).toEqual([]);
    expect(count(env, 'items', `id = '${itemId('alpha')}'`)).toBe(1);
  });

  it('still purges the item and reports a busy archive as the reason that a recorded forget waits', () => {
    const env = setup();
    seedItems(env);
    pendingRow(env, TOKEN_A, 1, 1);
    const stub = createArchiveStub({ resolveCitation: [err('LOCK_BUSY')] });

    const report = good(runPurge(env, itemId('keep'), { archive: { ...archive, resolveCitation: stub.port.resolveCitation } }));

    expect(report.removed.items).toBe(1);
    expect(report.forgets).toEqual({ resumedSessions: 0, pending: { total: 1, unconfirmed: 0, sessions: 1 }, blockedBy: 'LOCK_BUSY' });
    expect(count(env, 'pending_purges')).toBe(1);
  });

  // TP-32 (purge part)
  it('puts no item text or token into the report, the text or an error', () => {
    const env = setup();
    seedItems(env);
    pendingRow(env, TOKEN_B, 1, 0);

    const report = good(runPurge(env, itemId('keep')));
    const failed = runPurge(env, itemId('missing'));

    const printed = `${JSON.stringify(report)}\n${formatPurge(report)}\n${JSON.stringify(failed)}`;
    expect(printed).not.toContain(MARKER);
    expect(printed).not.toContain(TOKEN_B);
  });
});

// ---- item mutations ----

type MutationName = 'pin' | 'unpin' | 'retire' | 'accept' | 'restore';

function runMutation(env: Env, name: MutationName, id: string, over: CommandOptions = {}): ShellResult<MutationReport> {
  const descriptor = commands[name];
  const args = descriptor.parse([id]);
  return args.ok ? descriptor.run(env.project, args.value, { ...options, ...over }) : args;
}

function itemRow(env: Env, slug: string): Record<string, unknown> | undefined {
  return rows(env, `SELECT state, pinned, title, revision FROM items WHERE id = '${itemId(slug)}'`)[0];
}

function opRows(env: Env): readonly Record<string, unknown>[] {
  return rows(env, 'SELECT op, item_id, from_state, to_state FROM ops ORDER BY id');
}

describe('the item mutation commands', () => {
  const FROM_TO = { from: 'active', to: 'active' } as const;
  // TP-112
  it.each([
    { name: 'pin', slug: 'alpha', arrange: {}, expected: { state: 'active', pinned: true }, ...FROM_TO },
    { name: 'unpin', slug: 'alpha', arrange: { pinned: true }, expected: { state: 'active', pinned: false }, ...FROM_TO },
    { name: 'retire', slug: 'alpha', arrange: {}, expected: { state: 'retired', pinned: false }, from: 'active', to: 'retired' },
    {
      name: 'accept', slug: 'alpha', arrange: { state: 'candidate', activeSinceMs: null }, expected: { state: 'active', pinned: false },
      from: 'candidate', to: 'active',
    },
    { name: 'restore', slug: 'alpha', arrange: { state: 'retired' }, expected: { state: 'active', pinned: false }, from: 'retired', to: 'active' },
  ] as const)('$name commits one transaction and one text-free operation row', ({ name, slug, arrange, expected, from, to }) => {
    const env = setup();
    commit(env, { items: [put(slug, 'lesson', [1], arrange as Partial<RuleItem>), put('other', 'lesson', [2])] });
    const revision = revisionOf(env);

    const report = good(runMutation(env, name, itemId(slug)));

    expect(report).toEqual({ itemId: itemId(slug), mutation: name, ...expected, changed: true, revision: revision + 1 });
    expect(itemRow(env, slug)).toMatchObject({ state: expected.state, pinned: expected.pinned ? 1 : 0 });
    expect(revisionOf(env)).toBe(revision + 1);
    expect(opRows(env)).toEqual([{ op: name, item_id: itemId(slug), from_state: from, to_state: to }]);
    expect(itemRow(env, 'other')).toMatchObject({ state: 'active', pinned: 0 });
    const printed = `${JSON.stringify(report)}\n${formatMutation(report)}\n${JSON.stringify(rows(env, 'SELECT * FROM ops'))}`;
    expect(printed).not.toContain(MARKER);
  });

  it('changes nothing and records no operation when a pin already holds or an unpin has nothing to do', () => {
    const env = setup();
    commit(env, { items: [put('alpha', 'lesson', [1], { pinned: true, look: 'kept' }), put('beta', 'lesson', [2])] });
    const revision = revisionOf(env);
    const before = readFileSync(env.dbPath);

    expect(good(runMutation(env, 'pin', itemId('alpha')))).toMatchObject({ changed: false, revision });
    expect(good(runMutation(env, 'unpin', itemId('beta')))).toMatchObject({ changed: false, revision });

    expect(readFileSync(env.dbPath).equals(before)).toBe(true);
    expect(opRows(env)).toEqual([]);
    expect(formatMutation(good(runMutation(env, 'pin', itemId('alpha'))))).toContain('no change');
  });

  // TP-113
  it('restores the last history version of an item that a patch changed, and keeps the patched text as a version', () => {
    const env = setup();
    commit(env, { items: [put('alpha', 'lesson', [1])] });
    const patched = { ...ruleItem('alpha', 'lesson', [1]).fields, title: `Patched ${MARKER}`, body: 'Patched body' };
    commit(env, { nowMs: T0 + 20, items: [{ kind: 'put', item: { ...ruleItem('alpha', 'lesson', [1]), fields: patched } }] });
    expect(itemRow(env, 'alpha')).toMatchObject({ title: `Patched ${MARKER}` });

    const report = good(runMutation(env, 'restore', itemId('alpha')));

    expect(report).toMatchObject({ mutation: 'restore', state: 'active', changed: true });
    expect(itemRow(env, 'alpha')).toMatchObject({ title: `Title ${MARKER}`, state: 'active' });
    expect(rows(env, `SELECT version, title FROM history WHERE item_id = '${itemId('alpha')}' ORDER BY version`))
      .toEqual([{ version: 1, title: `Title ${MARKER}` }, { version: 2, title: `Patched ${MARKER}` }]);
    expect(opRows(env)).toEqual([{ op: 'restore', item_id: itemId('alpha'), from_state: 'active', to_state: 'active' }]);
  });

  // TP-113
  it('restores a buried item from its graveyard copy with its source links, and removes the copy', () => {
    const env = setup();
    commit(env, { items: [put('alpha', 'decision', [1, 2])] });
    commit(env, { items: [{ kind: 'bury', itemId: itemId('alpha'), reason: 'superseded' }] });
    expect(count(env, 'items')).toBe(0);
    expect(count(env, 'graveyard')).toBe(1);

    const report = good(runMutation(env, 'restore', itemId('alpha')));

    expect(report).toMatchObject({ itemId: itemId('alpha'), mutation: 'restore', state: 'active', pinned: false, changed: true });
    expect(itemRow(env, 'alpha')).toMatchObject({ state: 'active', title: `Title ${MARKER}` });
    expect(rows(env, `SELECT session_id FROM item_sources WHERE item_id = '${itemId('alpha')}' ORDER BY session_id`))
      .toEqual([{ session_id: sid(1) }, { session_id: sid(2) }]);
    expect(count(env, 'graveyard')).toBe(0);
    expect(count(env, 'graveyard_sources')).toBe(0);
    expect(opRows(env)).toEqual([{ op: 'restore', item_id: itemId('alpha'), from_state: null, to_state: 'active' }]);
  });

  it('refuses a graveyard restore at the active cap, without eviction and without a change', () => {
    const env = setup();
    const full = Array.from({ length: 10 }, (_, index) => put(`fill-${String.fromCharCode(97 + index)}`, 'decision', [1]));
    commit(env, { items: [put('alpha', 'decision', [1])] });
    commit(env, { items: [{ kind: 'bury', itemId: itemId('alpha'), reason: 'superseded' }] });
    commit(env, { items: full });
    const before = readFileSync(env.dbPath);

    expect(runMutation(env, 'restore', itemId('alpha'))).toMatchObject({ ok: false, error: { code: 'CURATION_LIMIT' } });

    expect(readFileSync(env.dbPath).equals(before)).toBe(true);
  });

  // TP-114
  it.each(['pin', 'unpin', 'retire', 'accept', 'restore'] as const)('%s refuses an unknown item id and changes nothing', name => {
    const env = setup();
    commit(env, { items: [put('alpha', 'lesson', [1])] });
    const before = readFileSync(env.dbPath);

    expect(runMutation(env, name, itemId('missing'))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });

    expect(readFileSync(env.dbPath).equals(before)).toBe(true);
  });

  it.each([
    { name: 'accept', arrange: {}, code: 'CURATION_TRANSITION' },
    { name: 'restore', arrange: { state: 'promoted' }, code: 'CURATION_TRANSITION' },
    { name: 'restore', arrange: {}, code: 'CURATION_TRANSITION' },
    { name: 'pin', arrange: { state: 'retired' }, code: 'CURATION_TRANSITION' },
    { name: 'retire', arrange: { state: 'promoted' }, code: 'CURATION_TRANSITION' },
  ] as const)('$name refuses an item that the state does not allow ($code) and changes nothing', ({ name, arrange, code }) => {
    const env = setup();
    commit(env, { items: [put('alpha', 'lesson', [1], arrange as Partial<RuleItem>)] });
    const before = readFileSync(env.dbPath);

    expect(runMutation(env, name, itemId('alpha'))).toMatchObject({ ok: false, error: { code } });

    expect(readFileSync(env.dbPath).equals(before)).toBe(true);
  });

  it('refuses a disabled identity and changes nothing', () => {
    const env = setup();
    commit(env, { items: [put('alpha', 'lesson', [1])] });
    raw(env, db => { db.exec('UPDATE identity SET enabled = 0'); });
    const before = readFileSync(env.dbPath);

    expect(runMutation(env, 'pin', itemId('alpha'))).toMatchObject({ ok: false, error: { code: 'NOT_ACTIVE' } });
    expect(readFileSync(env.dbPath).equals(before)).toBe(true);
  });

  it('refuses a malformed id, a wrong argument count and an absent store, and echoes no argument', () => {
    const empty = createTestProject();
    const malformed = commands.pin.parse([`Not An Id ${MARKER}`]);

    expect(malformed).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(JSON.stringify(malformed)).not.toContain(MARKER);
    for (const name of ['pin', 'unpin', 'retire', 'accept', 'restore'] as const) {
      expect(commands[name].parse([])).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
      expect(commands[name].parse([itemId('a'), itemId('b')])).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    }
    expect(runMutation({ ...setup(), project: empty.project }, 'pin', itemId('alpha'))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});

// ---- promote ----

const sha256: Sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function runPromote(env: Env, id: string, over: CommandOptions = {}): ShellResult<PromoteReport> {
  const args = commands.promote.parse([id]);
  return args.ok ? commands.promote.run(env.project, args.value, { ...options, ...over }) : args;
}

describe('the second skill file of a purged promoted skill', () => {
  /** A promoted skill whose item is purged: the notice stays, and both files. */
  function purged(): { readonly env: Env; readonly first: string; readonly second: string; readonly file: string } {
    const env = setup();
    commit(env, { items: [put('alpha', 'lesson', [1])] });
    const { plan } = skillOfAlpha(env);
    good(runPromote(env, itemId('alpha')));
    good(runPurge(env, itemId('alpha')));
    const second = `.agents/skills/${plan.slug}/SKILL.md`;
    return { env, first: `.claude/skills/${plan.slug}/SKILL.md`, second, file: join(env.root, second) };
  }

  const noticeRow = (env: Env, path: string): void => raw(env, db => {
    db.prepare(`INSERT INTO notices (kind, item_id, skill_path, source_ids, created_ms) VALUES ('promoted', ?, ?, ?, ?)`)
      .run(itemId('old'), path, sid(1), T0);
  });

  const noticesOf = (env: Env): unknown => {
    const report = good(runStatus(env));
    return report.installed ? report.promotedNotices : undefined;
  };

  it('is named in its own field and line, and both files stay', () => {
    const { env, first, second, file } = purged();
    const bytes = readFileSync(file);

    const report = good(runStatus(env));

    expect(noticesOf(env)).toEqual({ total: 1, paths: [first], alsoIn: [second] });
    expect(formatStatus(report)).toContain(`promoted skills: ${first}\npromoted skills also in: ${second}\n`);
    expect([readFileSync(file).equals(bytes), readFileSync(join(env.root, first)).equals(bytes)]).toEqual([true, true]);
  });

  it('is not named when there is no file', () => {
    const { env, first, file } = purged();
    rmSync(file);

    expect(noticesOf(env)).toEqual({ total: 1, paths: [first] });
    expect(formatStatus(good(runStatus(env)))).not.toContain('also in');
  });

  it.each(['SKILL.md', 'skill folder', 'skills folder', '.agents folder'])('is not named behind a link: %s', part => {
    const { env, first, file } = purged();
    const folder = dirname(file);
    const path = { 'SKILL.md': file, 'skill folder': folder, 'skills folder': dirname(folder), '.agents folder': dirname(dirname(folder)) }[part]!;
    renameSync(path, join(env.root, 'moved'));
    symlinkSync(join(env.root, 'moved'), path);
    expect(existsSync(file)).toBe(true);

    expect(noticesOf(env)).toEqual({ total: 1, paths: [first] });
  });

  it('is named one time for two notices of one path, and not for a kept path of another form', () => {
    const { env, first, second } = purged();
    const others = [
      first.replace('.claude', 'claude'), first.replace('SKILL.md', 'notes.md'), `old/${first}`, '.claude/skills/../SKILL.md',
    ];
    for (const path of others) noticeRow(env, path);
    noticeRow(env, first);

    expect(noticesOf(env)).toEqual({ total: 6, paths: [first, ...others.toReversed(), first], alsoIn: [second] });
  });
});

/** The skill that the item `alpha` gives: its folder and its intended bytes. */
function skillOfAlpha(env: Env): { readonly folder: string; readonly file: string; readonly plan: SkillPlan } {
  const plan = good(planPromotion({ state: 'active', fields: ruleItem('alpha', 'lesson', [1]).fields }, archive.scanSecrets, sha256));
  const folder = join(env.root, '.claude', 'skills', plan.slug);
  return { folder, file: join(folder, 'SKILL.md'), plan };
}

/** A promotion that stopped after its first lock hold: the folder exists, it is empty, and its intent is recorded. */
function strandPromotion(env: Env): ReturnType<typeof skillOfAlpha> {
  const skill = skillOfAlpha(env);
  mkdirSync(skill.folder, { recursive: true, mode: 0o755 });
  const folder = statSync(skill.folder, { bigint: true });
  const revision = Number(rows(env, `SELECT revision FROM items WHERE id = '${itemId('alpha')}'`)[0]?.revision);
  raw(env, db => {
    db.prepare(`INSERT INTO promotion_intents (item_id, slug, folder_dev, folder_ino, item_revision, generation,
      content_sha, created_ms) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`)
      .run(itemId('alpha'), skill.plan.slug, folder.dev.toString(), folder.ino.toString(), revision, skill.plan.sha256, T0);
  });
  return skill;
}

function intents(env: Env): readonly Record<string, unknown>[] {
  return rows(env, 'SELECT item_id, slug FROM promotion_intents');
}

describe('the promote command', () => {
  function promotable(): Env {
    const env = setup();
    commit(env, { items: [put('alpha', 'lesson', [1])] });
    return env;
  }

  it('prints the full skill, creates the file, commits promoted and records one operation row', () => {
    const env = promotable();
    const skill = skillOfAlpha(env);

    const report = good(runPromote(env, itemId('alpha')));

    expect(report).toEqual({
      kind: 'promoted', itemId: itemId('alpha'), slug: skill.plan.slug, path: `.claude/skills/${skill.plan.slug}/SKILL.md`,
      text: skill.plan.text, second: { state: 'written', path: `.agents/skills/${skill.plan.slug}/SKILL.md` },
    });
    expect(formatPromote(report).split('\n').slice(0, 3)).toEqual([
      `promoted ${itemId('alpha')} as .claude/skills/${skill.plan.slug}/SKILL.md`,
      `also as .agents/skills/${skill.plan.slug}/SKILL.md`,
      '',
    ]);
    expect(formatPromote(report).split(skill.plan.text)).toHaveLength(2);
    expect(readFileSync(skill.file, 'utf8')).toBe(skill.plan.text);
    expect(formatPromote(report)).toContain(skill.plan.text);
    expect(itemRow(env, 'alpha')).toMatchObject({ state: 'promoted' });
    expect(opRows(env)).toEqual([{ op: 'promote', item_id: itemId('alpha'), from_state: 'active', to_state: 'promoted' }]);
    expect(JSON.stringify(rows(env, 'SELECT * FROM ops'))).not.toContain(MARKER);
  });

  it('first finishes a recorded promotion that stopped after the folder was made', () => {
    const env = promotable();
    const skill = strandPromotion(env);
    const folder = statSync(skill.folder, { bigint: true });

    const report = good(runPromote(env, itemId('alpha')));

    expect(report).toMatchObject({ kind: 'promoted', slug: skill.plan.slug });
    expect(readFileSync(skill.file, 'utf8')).toBe(skill.plan.text);
    expect(statSync(skill.folder, { bigint: true }).ino).toBe(folder.ino);
    expect(itemRow(env, 'alpha')).toMatchObject({ state: 'promoted' });
  });

  it('drops a recorded intent whose folder is gone, reports it, touches no file, and a later promote publishes', () => {
    const env = promotable();
    const skill = strandPromotion(env);
    rmSync(skill.folder, { recursive: true });
    const skills = join(env.root, '.claude', 'skills');

    const report = good(runPromote(env, itemId('alpha')));

    expect(report).toEqual({ kind: 'intent-dropped', itemId: itemId('alpha'), path: `.claude/skills/${skill.plan.slug}/SKILL.md` });
    expect(formatPromote(report)).toContain('promote again');
    expect(intents(env)).toEqual([]);
    expect(readdirSync(skills)).toEqual([]);
    expect(itemRow(env, 'alpha')).toMatchObject({ state: 'active' });
    expect(opRows(env)).toEqual([]);

    expect(good(runPromote(env, itemId('alpha')))).toMatchObject({ kind: 'promoted' });
    expect(readFileSync(skill.file, 'utf8')).toBe(skill.plan.text);
  });

  it('drops the intent of an absent folder also when the item changed after the intent', () => {
    const env = promotable();
    const skill = strandPromotion(env);
    rmSync(skill.folder, { recursive: true });
    good(runMutation(env, 'pin', itemId('alpha')));

    expect(good(runPromote(env, itemId('alpha')))).toMatchObject({ kind: 'intent-dropped' });
    expect(intents(env)).toEqual([]);
  });

  it.each([
    {
      reason: 'foreign',
      arrange: (skill: ReturnType<typeof skillOfAlpha>) => { writeFileSync(join(skill.folder, 'other.txt'), 'user file', { mode: 0o644 }); },
    },
    {
      reason: 'identity',
      arrange: (skill: ReturnType<typeof skillOfAlpha>) => {
        renameSync(skill.folder, `${skill.folder}-moved`);
        mkdirSync(skill.folder, { mode: 0o755 });
      },
    },
  ] as const)('keeps a $reason conflict as a report, changes no file and no row', ({ reason, arrange }) => {
    const env = promotable();
    const skill = strandPromotion(env);
    arrange(skill);
    const before = readFileSync(env.dbPath);
    const tree = readdirSync(join(env.root, '.claude', 'skills')).sort();

    const report = good(runPromote(env, itemId('alpha')));

    expect(report).toEqual({
      kind: 'conflict', itemId: itemId('alpha'), reason, path: `.claude/skills/${skill.plan.slug}/SKILL.md`,
    });
    expect(formatPromote(report)).toContain(reason);
    expect(readFileSync(env.dbPath).equals(before)).toBe(true);
    expect(readdirSync(join(env.root, '.claude', 'skills')).sort()).toEqual(tree);
    expect(intents(env)).toHaveLength(1);
  });

  it('keeps a stale conflict as a report while the recorded folder still exists', () => {
    const env = promotable();
    strandPromotion(env);
    good(runMutation(env, 'pin', itemId('alpha')));

    expect(good(runPromote(env, itemId('alpha')))).toMatchObject({ kind: 'conflict', reason: 'stale' });
    expect(intents(env)).toHaveLength(1);
  });

  it('never drops the intent of a promoted item, whose skill notice needs its slug', () => {
    const env = promotable();
    const skill = skillOfAlpha(env);
    good(runPromote(env, itemId('alpha')));
    rmSync(skill.folder, { recursive: true });

    expect(runPromote(env, itemId('alpha'))).toMatchObject({ ok: false, error: { code: 'CURATION_TRANSITION' } });
    expect(intents(env)).toHaveLength(1);
  });

  it.each([
    { title: 'an unknown item', slug: 'missing', arrange: () => undefined, code: 'NOT_FOUND' },
    { title: 'an item that is not active', slug: 'cand', arrange: () => undefined, code: 'CURATION_TRANSITION' },
    { title: 'a pending purge', slug: 'alpha', arrange: (env: Env) => pendingRow(env, TOKEN_A, 1, 0), code: 'CURATION_PURGE_PENDING' },
    {
      title: 'a disabled identity', slug: 'alpha', arrange: (env: Env) => raw(env, db => { db.exec('UPDATE identity SET enabled = 0'); }),
      code: 'NOT_ACTIVE',
    },
  ])('refuses $title and changes nothing', ({ slug, arrange, code }) => {
    const env = setup();
    commit(env, { items: [put('alpha', 'lesson', [1]), put('cand', 'lesson', [2], { state: 'candidate', activeSinceMs: null })] });
    arrange(env);
    const before = readFileSync(env.dbPath);

    expect(runPromote(env, itemId(slug))).toMatchObject({ ok: false, error: { code } });

    expect(readFileSync(env.dbPath).equals(before)).toBe(true);
    expect(existsSync(join(env.root, '.claude'))).toBe(false);
  });

  it('refuses a malformed id and a wrong argument count, and echoes no argument', () => {
    const malformed = commands.promote.parse([`Not An Id ${MARKER}`]);

    expect(malformed).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(JSON.stringify(malformed)).not.toContain(MARKER);
    expect(commands.promote.parse([])).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
  });
});

// ---- the index file that the hook path loads ----

const indexPath = (env: Env): string => join(env.curationDir, INDEX_FILE);

/** The index text that the loader would inject, or undefined when no index file exists. */
function indexText(env: Env): string | undefined {
  return existsSync(indexPath(env)) ? good(parseIndexFile(readFileSync(indexPath(env)))).text : undefined;
}

const indexLines = (env: Env): readonly string[] => (indexText(env) ?? '').split('\n').slice(1);

describe('the index file after a command', () => {
  function seedIndex(): Env {
    const env = setup();
    commit(env, { items: [put('alpha', 'lesson', [1]), put('beta', 'lesson', [2]), put('cand', 'lesson', [2], { state: 'candidate', activeSinceMs: null })] });
    good(refreshIndexFile(env.store, { archive }, limit));
    return env;
  }

  // TP-45
  it('shows a pin on the next session start: the pinned item comes first', () => {
    const env = seedIndex();
    expect(indexLines(env)).toEqual(['lesson: Line alpha', 'lesson: Line beta']);

    good(runMutation(env, 'pin', itemId('beta')));

    expect(indexLines(env)).toEqual(['lesson: Line beta', 'lesson: Line alpha']);
  });

  // TP-45
  it('shows a retire, an accept and a restore on the next session start', () => {
    const env = seedIndex();

    good(runMutation(env, 'retire', itemId('alpha')));
    expect(indexLines(env)).toEqual(['lesson: Line beta']);
    good(runMutation(env, 'accept', itemId('cand')));
    expect(indexLines(env)).toEqual(expect.arrayContaining(['lesson: Line beta', 'lesson: Line cand']));
    expect(indexLines(env)).toHaveLength(2);
    good(runMutation(env, 'restore', itemId('alpha')));
    expect(indexLines(env)).toHaveLength(3);
  });

  // TP-45
  it('shows a purge on the next session start: the purged text and, for the last item, the file are gone', () => {
    const env = seedIndex();

    good(runPurge(env, itemId('alpha')));
    expect(indexLines(env)).toEqual(['lesson: Line beta']);
    expect(readFileSync(indexPath(env), 'utf8')).not.toContain('Line alpha');
    good(runPurge(env, itemId('beta')));
    expect(existsSync(indexPath(env))).toBe(false);
  });

  it('removes a promoted item from the index', () => {
    const env = seedIndex();

    expect(good(runPromote(env, itemId('alpha'))).kind).toBe('promoted');

    expect(indexLines(env)).toEqual(['lesson: Line beta']);
  });

  it('brings the file in line also when the mutation finds nothing to change, so that a retry repairs it', () => {
    const env = seedIndex();
    good(runMutation(env, 'pin', itemId('alpha')));
    rmSync(indexPath(env));

    expect(good(runMutation(env, 'pin', itemId('alpha')))).toMatchObject({ changed: false });

    expect(indexLines(env)).toEqual(['lesson: Line alpha', 'lesson: Line beta']);
  });

  it('writes the identity, the generation and the revision of the store into the file', () => {
    const env = seedIndex();

    good(runMutation(env, 'pin', itemId('alpha')));

    expect(good(parseIndexFile(readFileSync(indexPath(env))))).toMatchObject({
      project: env.project.projectId, generation: 1, revision: revisionOf(env),
    });
  });

  it('fails the command, and leaves no stale index, when the file cannot be written after the commit', () => {
    const env = seedIndex();
    const refusing = { ...archive, guardPath: (p: Parameters<typeof archive.guardPath>[0], rel: string, mode: 'read' | 'write') =>
      rel.endsWith('.tmp') ? err('UNTRUSTED_FILE') : archive.guardPath(p, rel, mode) };

    const result = runMutation(env, 'pin', itemId('beta'), { archive: refusing });

    expect(result).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(itemRow(env, 'beta')).toMatchObject({ pinned: 1 });
    expect(existsSync(indexPath(env))).toBe(false);
    expect(good(runMutation(env, 'pin', itemId('beta')))).toMatchObject({ changed: false });
    expect(indexLines(env)).toEqual(['lesson: Line beta', 'lesson: Line alpha']);
  });

  it('removes the file when the purge of an item reports an open cleanup, because the item is gone', () => {
    const env = seedIndex();
    const failing = { ...options, stages: { cleanup: () => err('IO_ERROR' as const), readText: () => ok([]) } };

    const result = commands.purge.run(env.project, good(commands.purge.parse([itemId('alpha')])), failing);

    expect(result).toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_INCOMPLETE' } });
    expect(readFileSync(indexPath(env), 'utf8')).not.toContain('Line alpha');
  });
});

// ---- the library surface ----

describe('the package exports', () => {
  it('exports the light entry, the lifecycle slots and the command doors', () => {
    expect(Object.keys(index).sort()).toEqual([
      // `init` takes a curator by name, and names the program that writes the lessons.
      'checkUpgrade', 'chooseCurator', 'createHandlers', 'curatorNames', 'doctor', 'findCurator', 'forget', 'install',
      'loadCuration', 'missingRunnerNote', 'notesStoreVersion', 'openRunnerNote', 'parseCuratorModel', 'purge', 'runCurationCommand',
      'runCurationWorker', 'runNotesCommand', 'sessionLessons', 'setCuratorModel', 'triggerNoteJob', 'uninstall', 'writerNote',
    ]);
  });

  it('holds the command descriptors in their own module, each with a name, a parse step and a run step', () => {
    expect(Object.keys(commands).sort()).toEqual([
      'accept', 'list', 'pin', 'promote', 'purge', 'restore', 'retire', 'show', 'status', 'unpin',
    ]);
    for (const [name, descriptor] of Object.entries(commands)) {
      expect(descriptor.name).toBe(name);
      expect(Object.keys(descriptor).sort()).toEqual(['name', 'parse', 'run']);
    }
  });

  it('runs a descriptor with a boundary parse', () => {
    const project = createTestProject();
    const args = commands.status.parse([]);

    expect(args.ok && commands.status.run(project.project, args.value, options)).toEqual(ok({ installed: false }));
    expect(commands.show.parse(['not an id'])).toMatchObject({ ok: false });
  });
});

it('reports status from format 1 with and without a live claim, without a write', async () => {
  const { SCHEMA_SQL } = await import('./fixtures/schema-v1.js');
  const { APPLICATION_ID } = await import('../src/shell/db.js');
  const env = createTestProject();
  mkdirSync(env.curationDir, { mode: 0o700 });
  const dbPath = join(env.curationDir, 'curation.db');
  writeFileSync(dbPath, '', { mode: 0o600 });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`${SCHEMA_SQL}; PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = 1;
      INSERT INTO budgets (id) VALUES (1); INSERT INTO header_scan (id) VALUES (1);`);
    db.prepare('INSERT INTO identity VALUES (1, ?, 1, 1, 0, 0)').run(env.project.projectId);
    db.prepare('INSERT INTO claims VALUES (1, ?, 1, 42, ?, ?, 0)').run('old-worker-token', T0, T0);
    const run = () => commands.status.run(env.project, {}, options);
    const held = readFileSync(dbPath);
    expect(run()).toMatchObject({ ok: true, value: { installed: true } });
    expect(readFileSync(dbPath).equals(held)).toBe(true);
    db.exec('DELETE FROM claims');
    const idle = readFileSync(dbPath);
    expect(run()).toMatchObject({ ok: true, value: { installed: true } });
    expect(readFileSync(dbPath).equals(idle)).toBe(true);
  } finally {
    db.close();
  }
});

it.each(['show', 'doctor'])('runs %s on format 1 without a write', async sub => {
  const env = createTestProject();
  makeFormat1(env.curationDir, env.project.projectId);
  const dbPath = join(env.curationDir, 'curation.db');
  const id = itemId('box');
  const db = new DatabaseSync(dbPath);
  db.prepare(`INSERT INTO items (id, type, state, title, line, body, why, created_ms, updated_ms)
    VALUES (?, 'lesson', 'active', 'A box', 'Use a small box.', 'On a shelf.', 'Save space.', ?, ?)`).run(id, T0, T0);
  db.close();
  const before = readFileSync(dbPath);

  const result = await runCommand(sub === 'show' ? [sub, id] : [sub], { cwd: env.root });

  expect(result).toMatchObject({ exitCode: 0, stdout: [expect.stringContaining(sub === 'show' ? 'Use a small box.' : 'curation: ')] });
  expect(readFileSync(dbPath).equals(before)).toBe(true);
});

it('refuses a stand-alone write on a managed format 1 store', async () => {
  const env = createTestProject();
  writeFileSync(join(env.root, NAMES.dataDir, NAMES.project), JSON.stringify({
    ...JSON.parse(projectBytes()), managed: true,
  }));
  makeFormat1(env.curationDir, env.project.projectId);
  const dbPath = join(env.curationDir, 'curation.db');
  const before = readFileSync(dbPath);
  vi.stubEnv(NAMES.consentFileEnv, undefined);
  try {
    const result = await runCommand(['pin', itemId('box')], { cwd: env.root });

    expect.soft(result).toMatchObject({ exitCode: 1, stdout: [], stderr: [expect.stringMatching(
      /^UPGRADE_MANAGED: .*devflow archive .*archive init --stand-alone/u,
    )] });
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(readdirSync(env.curationDir)).toEqual(['curation.db']);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('upgrades a managed store in a DevFlow run and permits later writes on format 2', async () => {
  const env = createTestProject();
  writeFileSync(join(env.root, NAMES.dataDir, NAMES.project), JSON.stringify({
    ...JSON.parse(projectBytes()), managed: true,
  }));
  makeFormat1(env.curationDir, env.project.projectId);
  const dbPath = join(env.curationDir, 'curation.db');
  const id = itemId('box');
  const db = new DatabaseSync(dbPath);
  db.prepare(`INSERT INTO items (id, type, state, title, line, body, why, created_ms, updated_ms)
    VALUES (?, 'lesson', 'active', 'A box', 'Use a small box.', 'On a shelf.', 'Save space.', ?, ?)`).run(id, T0, T0);
  db.close();
  const run = (...args: string[]) => runCommand(args, { cwd: env.root });
  vi.stubEnv(NAMES.consentFileEnv, join(env.root, 'fixture-consent.json'));
  try {
    expect(await run('pin', id)).toMatchObject({ exitCode: 0, stderr: [] });
    vi.stubEnv(NAMES.consentFileEnv, undefined);
    expect(await run('unpin', id)).toMatchObject({ exitCode: 0, stderr: [] });
    const current = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(current.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 });
      expect(current.prepare('SELECT pinned FROM items').get()).toEqual({ pinned: 0 });
    } finally {
      current.close();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
