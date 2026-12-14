import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ok, parseSessionId } from '@internal/contract';
import type { Citation, SessionId } from '@internal/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { formatStatus } from '../src/core/report.js';
import type { ShellResult } from '../src/core/errors.js';
import type { RuleItem } from '../src/core/rules.js';
import { parseItemId } from '../src/core/schema.js';
import type { ItemId, ItemType } from '../src/core/schema.js';
import { commands } from '../src/shell/commands.js';
import type { CommandOptions } from '../src/shell/commands.js';
import { closeStore, createStore } from '../src/shell/db.js';
import type { Store } from '../src/shell/db.js';
import { purgeItems } from '../src/shell/purge-tx.js';
import type { PurgeEnv } from '../src/shell/purge-tx.js';
import { archive } from '../src/shell/ports.js';
import { commitPlan, setReviewState } from '../src/shell/store.js';
import type { CommitPlan, ItemWrite } from '../src/shell/store.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import type { TestProject } from './fixtures/env.js';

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
  return { archive, stages: { cleanup: () => ok(undefined), readText: () => ok([]) }, now: () => T0 + 100, busyMs: 500 };
}

const options: CommandOptions = { now: () => T0 + 100, busyMs: 500 };

function runStatus(env: Env, over: CommandOptions = {}) {
  return commands.status.run(env.project, good(commands.status.parse([])), { ...options, ...over });
}

describe('the status command', () => {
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
    });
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
      installed: true, enabled: true, generation: 1, revision: expect.any(Number),
      items: {
        total: 4,
        byState: {
          candidate: { decision: 0, pitfall: 1, lesson: 0 }, active: { decision: 1, pitfall: 0, lesson: 2 },
          deprecated: { decision: 0, pitfall: 0, lesson: 0 }, retired: { decision: 0, pitfall: 0, lesson: 0 },
          promoted: { decision: 0, pitfall: 0, lesson: 0 },
        },
      },
      pendingForgets: { total: 2, unconfirmed: 1, sessions: 2 },
      purgeIncomplete: true,
      sourcesGone: 1,
      promotedNotices: { total: 1, paths: ['.claude/skills/my-skill/SKILL.md'] },
      parkedBatches: { total: 1, recent: [{ sessionId: sid(1), fromSeq: 1, toSeq: 3, code: 'CURATION_TEXT' }] },
      review: { lastReviewMs: T0 + 5, due: true },
    });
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
