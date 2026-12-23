import { DatabaseSync } from 'node:sqlite';
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { NAMES, ok } from '@internal/contract';
import type { SessionHeader, SessionId } from '@internal/contract';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShellResult } from '../src/core/errors.js';
import type { RuleItem } from '../src/core/rules.js';
import { parseItemId } from '../src/core/schema.js';
import { closeStore, createStore, openStore, openStoreReadOnly } from '../src/shell/db.js';
import type { Store, StoreOptions } from '../src/shell/db.js';
import { archive, noStages } from '../src/shell/ports.js';
import { createForgetParticipant, drainDeletions, failClosedChildren } from '../src/shell/purge.js';
import type { PurgeDeps } from '../src/shell/purge.js';
import { commitPlan, readActiveIndex } from '../src/shell/store.js';
import type { CommitPlan, ItemWrite } from '../src/shell/store.js';
import { OTHER_ID, unwrap } from '../../../tests/helpers/archive-project.js';
import { runGit } from '../../../tests/helpers/git.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import type { TestProject } from './fixtures/env.js';
import { createRecordWriter, sessionId } from './fixtures/real-archive.js';
import type { RecordWriter } from './fixtures/real-archive.js';
import { stoppedClock } from './fixtures/busy.js';

useHomeTrap();

// These tests read through the public archive API on temporary git projects.
// The archive foundation has no public capture, forget or retention writer yet, so the workspace record
// helpers write the files that the archive writer writes (see fixtures/real-archive.ts).

const limit = { remainingMs: () => 2_000 };
const storeOptions: StoreOptions = { deadline: limit };
const T0 = 1_700_000_000_000;
const MARKER = 'zq-integration-marker-3b7d10';
const KEEP = 'zq-integration-keep-91ac04';
const TOKEN = 'forget-token-0123456789';
const CURATION = join(NAMES.dataDir, NAMES.curationDir);
const DB = join(CURATION, 'curation.db');

type Env = TestProject & { readonly writer: RecordWriter };

const opened: Store[] = [];
afterEach(() => {
  for (const store of opened.splice(0)) closeStore(store);
});

function good<T>(result: ShellResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

function setup(): Env {
  const project = createTestProject();
  return { ...project, writer: createRecordWriter(project.project) };
}

function track<T extends Store>(store: T): T {
  opened.push(store);
  return store;
}

function captureAll(env: Env, count: number): readonly SessionId[] {
  const sessions = Array.from({ length: count }, (_, index) => sessionId(index + 1));
  for (const session of sessions) env.writer.capture(session, [`text of ${session}`]);
  return sessions;
}

function seqs(sessions: readonly SessionHeader[]): readonly number[] {
  return sessions.map(session => session.capture_seq);
}

function failure<T>(result: ShellResult<T>): string | undefined {
  return result.ok ? undefined : result.error.code;
}

describe('sessions on a real archive', () => {
  // TP-162
  it('pages listSessions in capture order with the page cursor and ends on an empty page', () => {
    const env = setup();
    captureAll(env, 5);

    const pages: (readonly number[])[] = [];
    let cursor = 0;
    for (let page = 0; page < 8; page += 1) {
      const listed = unwrap(archive.listSessions(env.project, { afterCursor: cursor, limit: 2 }));
      pages.push(seqs(listed.sessions));
      if (listed.sessions.length === 0) break;
      cursor = listed.cursor;
    }

    expect(pages).toEqual([[1, 2], [3, 4], [5], []]);
    expect(cursor).toBe(5);
  });

  // TP-70, TP-162
  it('bootstraps from the ten newest live sessions and keeps the upper cursor that it froze', () => {
    const env = setup();
    captureAll(env, 12);
    env.writer.remove(sessionId(4), 'retention');

    const boot = unwrap(archive.listRecentSessions(env.project, { limit: 10 }));

    expect(seqs(boot.sessions)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 3, 2]);
    expect(boot.upperCursor).toBe(12);
    env.writer.capture(sessionId(13), ['a later session']);
    const later = unwrap(archive.listSessions(env.project, { afterCursor: boot.upperCursor }));
    expect(seqs(later.sessions)).toEqual([13]);
    expect(later.cursor).toBe(13);
    expect(unwrap(archive.listRecentSessions(env.project, { limit: 1 })).upperCursor).toBe(13);
  });

  // TP-70
  it('lists a session that is captured again once, with its newest capture and event count', () => {
    const env = setup();
    const [a, b] = [sessionId(1), sessionId(2)] as const;
    env.writer.capture(a, ['one']);
    env.writer.capture(b, ['b1']);
    env.writer.capture(a, ['two']);
    env.writer.capture(a, ['three', 'four']);

    const listed = unwrap(archive.listSessions(env.project, {}));
    const recent = unwrap(archive.listRecentSessions(env.project, { limit: 10 }));

    expect(listed.sessions.map(session => [session.session_id, session.capture_seq, session.event_count]))
      .toEqual([[b, 2, 1], [a, 4, 4]]);
    expect(recent.sessions.map(session => session.session_id)).toEqual([a, b]);
    expect(unwrap(archive.listSessions(env.project, { afterCursor: 1 })).sessions.map(session => session.session_id))
      .toEqual([b, a]);
    const events = unwrap(archive.readEvents(env.project, a, { afterSeq: 1 }));
    expect(events.events.map(event => event.seq)).toEqual([2, 3, 4]);
    expect(events.lastSeq).toBe(4);
  });

  // TP-70
  it('reports a session id that sits in two month folders as a read error and never as two sessions', () => {
    const env = setup();
    const session = sessionId(1);
    env.writer.capture(session, ['one']);
    const stray = {
      v: 1, type: 'session', session_id: session, project_id: env.project.projectId, cwd_rel: '.', git_branch: null,
      head_start: null, head_end: null, started_at: '2026-11-30T00:00:00Z', ended_at: null,
      last_event_at: '2026-11-30T00:00:00Z', title: '', event_count: 1, capture_seq: 2, cc_version: null,
      redaction: { rules: 'fixture', version: 1 }, redaction_floor: 1, status: 'open', forked_from: null,
    };
    const month = join(env.root, NAMES.dataDir, NAMES.archiveDir, NAMES.sessionsDir, '2026', '11');
    mkdirSync(month, { recursive: true, mode: 0o700 });
    writeFileSync(join(month, `${session}${NAMES.jsonSuffix}`), JSON.stringify(stray), { mode: 0o600 });

    expect(failure(archive.listSessions(env.project, {}))).toBe('IO_ERROR');
    expect(failure(archive.listRecentSessions(env.project, {}))).toBe('IO_ERROR');
  });
});

describe('deleted sessions and the deletion cursor on a real archive', () => {
  // TP-162
  it('pages listDeletions with its own cursor, keeps each reason and ends on an empty page', () => {
    const env = setup();
    const [a, b, c] = captureAll(env, 3) as readonly [SessionId, SessionId, SessionId];
    env.writer.remove(a, 'forget');
    env.writer.remove(b, 'retention');
    env.writer.remove(c, 'forget', false);

    const first = unwrap(archive.listDeletions(env.project, { afterCursor: 0, limit: 2 }));
    const second = unwrap(archive.listDeletions(env.project, { afterCursor: first.cursor, limit: 2 }));
    const third = unwrap(archive.listDeletions(env.project, { afterCursor: second.cursor, limit: 2 }));

    expect(first.deletions).toMatchObject([{ session_id: a, reason: 'forget' }, { session_id: b, reason: 'retention' }]);
    expect(first.cursor).toBe(2);
    expect(second.deletions).toMatchObject([{ session_id: c, reason: 'forget' }]);
    expect(second.cursor).toBe(3);
    expect(third).toEqual({ deletions: [], cursor: 3 });
  });

  // TP-70, TP-162
  it('resolves a deleted session as deleted, hides it from pages and refuses to read its events', () => {
    const env = setup();
    const [a, b, c] = captureAll(env, 3) as readonly [SessionId, SessionId, SessionId];
    env.writer.remove(b, 'forget');
    env.writer.remove(c, 'retention', false);

    expect(unwrap(archive.resolveCitation(env.project, `${b}#1`))).toEqual({ deleted: true });
    expect(unwrap(archive.resolveCitation(env.project, `${c}#1`))).toEqual({ deleted: true });
    expect(unwrap(archive.resolveCitation(env.project, `${a}#1`))).toMatchObject({ seq: 1, kind: 'user', text: `text of ${a}` });
    expect(failure(archive.resolveCitation(env.project, `${a}#9`))).toBe('NOT_FOUND');
    expect(failure(archive.resolveCitation(env.project, `${sessionId(9)}#1`))).toBe('NOT_FOUND');
    expect(failure(archive.readEvents(env.project, b, {}))).toBe('NOT_FOUND');
    expect(failure(archive.readEvents(env.project, c, {}))).toBe('NOT_FOUND');
    expect(unwrap(archive.listSessions(env.project, {})).sessions.map(session => session.session_id)).toEqual([a]);
  });
});

describe('the published cursor on a real archive', () => {
  // TP-164
  it('reports the published cursor from the archive state when forget and retention remove the newest sessions', () => {
    const env = setup();
    captureAll(env, 5);
    env.writer.remove(sessionId(5), 'retention');
    env.writer.remove(sessionId(4), 'forget');

    expect(archive.currentCursor(env.project)).toEqual(ok(5));
    const recent = unwrap(archive.listRecentSessions(env.project, { limit: 10 }));
    expect(seqs(recent.sessions)).toEqual([3, 2, 1]);
    expect(recent.upperCursor).toBe(5);
    expect(unwrap(archive.listSessions(env.project, { afterCursor: 5 }))).toEqual({ sessions: [], cursor: 5 });
    expect(unwrap(archive.listSessions(env.project, { afterCursor: 3 }))).toEqual({ sessions: [], cursor: 3 });
    // A later capture takes the next value and is the only session after the old cursor.
    expect(env.writer.capture(sessionId(6), ['new'])).toBe(6);
    expect(archive.currentCursor(env.project)).toEqual(ok(6));
    const next = unwrap(archive.listSessions(env.project, { afterCursor: 5 }));
    expect(seqs(next.sessions)).toEqual([6]);
    expect(next.cursor).toBe(6);
  });

  // TP-164
  it('keeps the capture_seq of a status-only header change and leaves it out of the next page', () => {
    const env = setup();
    const [a, b] = captureAll(env, 2) as readonly [SessionId, SessionId];
    const seen = unwrap(archive.listSessions(env.project, {})).cursor;

    env.writer.endSession(a);

    expect(seen).toBe(2);
    expect(archive.currentCursor(env.project)).toEqual(ok(2));
    expect(unwrap(archive.listSessions(env.project, { afterCursor: seen }))).toEqual({ sessions: [], cursor: seen });
    const all = unwrap(archive.listSessions(env.project, {}));
    expect(all.sessions.map(session => [session.session_id, session.capture_seq, session.status])).toEqual([[a, 1, 'ended'], [b, 2, 'open']]);
    expect(unwrap(archive.listRecentSessions(env.project, { limit: 10 })).upperCursor).toBe(2);
    // A capture with a new event takes a new value and does appear.
    env.writer.capture(a, ['more']);
    expect(seqs(unwrap(archive.listSessions(env.project, { afterCursor: seen })).sessions)).toEqual([3]);
  });

  // TP-164
  it('lets a stored header cursor follow the archive upper cursor, which stays after a forget of the newest session', () => {
    const env = setup();
    captureAll(env, 5);
    const store = track(good(createStore(env.project, storeOptions)));
    const boot = unwrap(archive.listRecentSessions(env.project, { limit: 10 }));
    const plan = (position: number, upper: number): CommitPlan => ({
      nowMs: T0, guard: { generation: 1 }, cursors: { header: { position, upper } },
    });
    good(commitPlan(store, plan(0, boot.upperCursor), limit));

    env.writer.remove(sessionId(5), 'forget');
    const again = unwrap(archive.listRecentSessions(env.project, { limit: 10 }));

    expect(again.upperCursor).toBe(boot.upperCursor);
    expect(good(commitPlan(store, plan(3, again.upperCursor), limit)).changed).toBe(true);
    expect(commitPlan(store, plan(3, again.upperCursor - 1), limit)).toMatchObject({ ok: false, error: { code: 'CURATION_CURSOR' } });
    expect(rowsOf(env, 'SELECT position, upper FROM header_scan')).toEqual([{ position: 3, upper: 5 }]);
  });
});

describe('the two project checks on a real archive', () => {
  // TP-162
  it('accepts a project that passes both checks', () => {
    const env = setup();

    const checked = unwrap(archive.checkActiveProject(env.root));

    expect(checked).toEqual({ root: env.root, projectId: env.project.projectId, storeDir: env.project.storeDir });
    expect(archive.checkClaudeDir(env.root)).toEqual(ok(undefined));
  });

  // TP-162
  it('refuses the active check when git tracks a curation file', () => {
    const env = setup();
    track(good(createStore(env.project, storeOptions)));
    runGit(env.root, ['add', '-f', DB]);

    expect(failure(archive.checkActiveProject(env.root))).toBe('TRACKED_FILES');
  });

  // TP-162
  it('refuses the active check when the ignore rule of the data folder is missing', () => {
    const env = setup();
    writeFileSync(join(env.root, NAMES.dataDir, NAMES.ignoreFile), '', { mode: 0o600 });

    expect(failure(archive.checkActiveProject(env.root))).toBe('NOT_IGNORED');
  });

  // TP-162
  it('refuses a project whose anchor changed, also for a reference that was checked before', () => {
    const env = setup();
    track(good(createStore(env.project, storeOptions)));
    writeFileSync(join(env.root, NAMES.gitDir, NAMES.anchor), `${OTHER_ID}\n`, { mode: 0o600 });

    expect(failure(archive.checkActiveProject(env.root))).toBe('NOT_ACTIVE');
    expect(failure(archive.currentCursor(env.project))).toBe('NOT_ACTIVE');
    expect(failure(archive.guardPath(env.project, CURATION, 'read'))).toBe('NOT_ACTIVE');
    expect(failure(openStore(env.project, storeOptions))).toBe('NOT_ACTIVE');
  });

  // TP-162
  it('accepts an absent or private settings folder and refuses a linked or tracked one', () => {
    const env = setup();
    expect(archive.checkClaudeDir(env.root)).toEqual(ok(undefined));
    const claude = join(env.root, NAMES.claudeDir);
    mkdirSync(join(claude, NAMES.claudeSkillsDir), { recursive: true, mode: 0o700 });
    writeFileSync(join(claude, NAMES.settingsLocal), '{}', { mode: 0o600 });
    expect(archive.checkClaudeDir(env.root)).toEqual(ok(undefined));

    runGit(env.root, ['add', '-f', join(NAMES.claudeDir, NAMES.settingsLocal)]);
    expect(failure(archive.checkClaudeDir(env.root))).toBe('SETTINGS_UNTRUSTED');

    const other = setup();
    const elsewhere = mkdtempSync(join(other.root, 'elsewhere-'));
    symlinkSync(elsewhere, join(other.root, NAMES.claudeDir));
    expect(failure(archive.checkClaudeDir(other.root))).toBe('SETTINGS_UNTRUSTED');
    expect(failure(archive.checkClaudeDir('relative/path'))).toBe('BAD_INPUT');
  });
});

describe('the path guard for curation paths on a real archive', () => {
  const FILES = ['curation.db', 'curation.db-journal', 'curation.db-wal', 'curation.db-shm'].map(name => join(CURATION, name));

  function withFolder(): Env {
    const env = setup();
    mkdirSync(join(env.root, CURATION), { mode: 0o700 });
    return env;
  }

  // TP-162
  it.each([CURATION, ...FILES])('accepts an absent path for reading and writing: %s', rel => {
    const env = setup();

    expect(archive.guardPath(env.project, rel, 'read')).toEqual(ok(undefined));
    expect(archive.guardPath(env.project, rel, 'write')).toEqual(ok(undefined));
  });

  // TP-162
  it.each(FILES)('accepts a private regular file and refuses wrong modes, links and a second hard link: %s', rel => {
    const env = withFolder();
    const path = join(env.root, rel);
    writeFileSync(path, 'x', { mode: 0o600 });
    expect(archive.guardPath(env.project, rel, 'read')).toEqual(ok(undefined));

    chmodSync(path, 0o640);
    expect(failure(archive.guardPath(env.project, rel, 'read'))).toBe('UNTRUSTED_FILE');
    expect(failure(archive.guardPath(env.project, rel, 'write'))).toBe('UNTRUSTED_FILE');
    chmodSync(path, 0o600);

    linkSync(path, `${path}.second`);
    expect(failure(archive.guardPath(env.project, rel, 'read'))).toBe('UNTRUSTED_FILE');
  });

  // TP-162
  it.each(FILES)('refuses a symbolic link in place of the file: %s', rel => {
    const env = withFolder();
    const target = join(mkdtempSync(join(env.root, 'target-')), 'file');
    writeFileSync(target, 'x', { mode: 0o600 });
    symlinkSync(target, join(env.root, rel));

    expect(failure(archive.guardPath(env.project, rel, 'read'))).toBe('UNTRUSTED_FILE');
    expect(failure(archive.guardPath(env.project, rel, 'write'))).toBe('UNTRUSTED_FILE');
  });

  // TP-162
  it('refuses a curation folder with a wrong mode or a link, and a path that leaves the project', () => {
    const env = setup();
    mkdirSync(join(env.root, CURATION), { mode: 0o755 });
    chmodSync(join(env.root, CURATION), 0o755);
    expect(failure(archive.guardPath(env.project, CURATION, 'read'))).toBe('UNTRUSTED_FILE');
    expect(failure(archive.guardPath(env.project, DB, 'read'))).toBe('UNTRUSTED_FILE');

    const linked = setup();
    symlinkSync(mkdtempSync(join(linked.root, 'elsewhere-')), join(linked.root, CURATION));
    expect(failure(archive.guardPath(linked.project, CURATION, 'read'))).toBe('UNTRUSTED_FILE');
    expect(failure(archive.guardPath(linked.project, DB, 'write'))).toBe('UNTRUSTED_FILE');

    for (const rel of ['../outside', '/etc/hostname', join(CURATION, '..', '..', 'outside'), `${CURATION}/a\\b`, '']) {
      expect(failure(archive.guardPath(linked.project, rel, 'read')), rel).toBe('UNTRUSTED_FILE');
    }
  });

  // TP-162
  it('stops createStore and openStore on a linked folder or an unsafe file and changes nothing', () => {
    const linked = setup();
    const elsewhere = mkdtempSync(join(linked.root, 'elsewhere-'));
    symlinkSync(elsewhere, join(linked.root, CURATION));
    expect(failure(createStore(linked.project, storeOptions))).toBe('UNTRUSTED_FILE');
    expect(readdirSync(elsewhere)).toEqual([]);

    const env = setup();
    closeStore(good(createStore(env.project, storeOptions)));
    const path = join(env.root, DB);
    const before = readFileSync(path);
    chmodSync(path, 0o644);
    expect(failure(openStore(env.project, storeOptions))).toBe('UNTRUSTED_FILE');
    expect(failure(openStoreReadOnly(env.project, storeOptions))).toBe('UNTRUSTED_FILE');
    chmodSync(path, 0o600);
    symlinkSync(join(elsewhere, 'journal'), `${path}-journal`);
    expect(failure(openStore(env.project, storeOptions))).toBe('UNTRUSTED_FILE');
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  // TP-162
  it('refuses a private -wal file as foreign, because the store uses a rollback journal', () => {
    const env = setup();
    const store = good(createStore(env.project, storeOptions));
    closeStore(store);
    writeFileSync(join(env.root, `${DB}-wal`), 'x', { mode: 0o600 });

    expect(archive.guardPath(env.project, `${DB}-wal`, 'read')).toEqual(ok(undefined));
    expect(openStore(env.project, storeOptions)).toMatchObject({ ok: false, error: { code: 'CURATION_STORE_FOREIGN' } });
  });
});

// ---- the forget path of the library on a real archive ----

function rowsOf(env: Env, sql: string, ...params: readonly string[]): readonly Record<string, unknown>[] {
  const db = new DatabaseSync(join(env.root, DB));
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

function itemIds(env: Env): readonly unknown[] {
  return rowsOf(env, 'SELECT id FROM items ORDER BY id').map(row => row.id);
}

function putItem(slug: string, mark: string, sessions: readonly SessionId[], over: Partial<RuleItem> = {}): ItemWrite {
  const id = good(parseItemId(`${slug}-abc123def456`));
  const item: RuleItem = {
    id, state: 'active', pinned: false, createdAtMs: T0, activeSinceMs: T0,
    fields: { type: 'lesson', title: `Title ${mark}`, line: `Line ${slug}`, body: `Body ${mark}`, why: `Why ${mark}` },
    sources: sessions.map(sessionId => ({ sessionId, gone: false })), ...over,
  };
  return { kind: 'put', item, evidence: sessions.map(sessionId => ({ sessionId, seq: 1 })) };
}

function withItems(items: readonly ItemWrite[]): { readonly env: Env; readonly store: Store; readonly sessions: readonly SessionId[] } {
  const env = setup();
  const sessions = captureAll(env, 3);
  const store = track(good(createStore(env.project, storeOptions)));
  good(commitPlan(store, { nowMs: T0 + 10, guard: { generation: 1 }, items }, limit));
  return { env, store, sessions };
}

function realDeps(): PurgeDeps {
  return { archive, stages: noStages, now: () => T0 + 100, busyMs: 500, clock: stoppedClock, children: failClosedChildren, newToken: () => TOKEN };
}

describe('the forget participant on a real archive', () => {
  const participant = () => createForgetParticipant({ newToken: () => TOKEN, now: () => T0 + 100, busyMs: 500 });

  // TP-92, TP-162
  it('purges only after prepare, the archive forget and a complete call, and the tombstone proof comes from the real archive', () => {
    const [s1, s2, s3] = [sessionId(1), sessionId(2), sessionId(3)] as const;
    const { env } = withItems([putItem('alpha', MARKER, [s1, s2]), putItem('keep', KEEP, [s3])]);
    const forget = participant();

    const prepared = unwrap(forget.prepare(env.project, [s1]));
    expect(prepared).toEqual({ token: TOKEN });
    const reader = track(good(openStoreReadOnly(env.project, storeOptions)));
    expect(readActiveIndex(reader, limit)).toMatchObject({ ok: false, error: { code: 'CURATION_PURGE_PENDING' } });
    // The archive forget did not run: the session is live, so the completion keeps the block and the data.
    expect(failure(forget.complete(env.project, TOKEN, { ok: true }))).toBe('CONCURRENT_CHANGE');
    expect(itemIds(env)).toHaveLength(2);
    expect(rowsOf(env, 'SELECT confirmed FROM pending_purges')).toEqual([{ confirmed: 1 }]);

    env.writer.remove(s1, 'forget');
    expect(forget.complete(env.project, TOKEN, { ok: true })).toEqual(ok(undefined));

    expect(itemIds(env)).toEqual([expect.stringMatching(/^keep-/u)]);
    expect(rowsOf(env, 'SELECT token FROM pending_purges')).toEqual([]);
    expect(rowsOf(env, 'SELECT debt FROM identity')).toEqual([{ debt: 0 }]);
    expect(unwrap(forget.match(env.project, new RegExp(MARKER), 5_000))).toEqual({ hits: [], complete: true });
    expect(unwrap(forget.match(env.project, new RegExp(KEEP), 5_000)).hits).toHaveLength(1);
    const after = track(good(openStoreReadOnly(env.project, storeOptions)));
    expect(good(readActiveIndex(after, limit)).map(entry => entry.title)).toEqual([`Title ${KEEP}`]);
  });

  // TP-91, TP-94
  it('keeps the block and the data after a failed archive forget until the real tombstone exists', () => {
    const [s1, s2, s3] = [sessionId(1), sessionId(2), sessionId(3)] as const;
    const { env } = withItems([putItem('alpha', MARKER, [s1, s2]), putItem('keep', KEEP, [s3])]);
    const forget = participant();
    unwrap(forget.prepare(env.project, [s1]));

    expect(forget.complete(env.project, TOKEN, { ok: false })).toEqual(ok(undefined));

    expect(itemIds(env)).toHaveLength(2);
    expect(rowsOf(env, 'SELECT confirmed FROM pending_purges')).toEqual([{ confirmed: 0 }]);
    expect(unwrap(archive.readEvents(env.project, s1, {})).events).toHaveLength(1);
    expect(failure(forget.complete(env.project, 'forget-token-other-0000', { ok: true }))).toBe('NOT_FOUND');
    expect(itemIds(env)).toHaveLength(2);

    env.writer.remove(s1, 'forget');
    expect(forget.complete(env.project, TOKEN, { ok: true })).toEqual(ok(undefined));
    expect(itemIds(env)).toEqual([expect.stringMatching(/^keep-/u)]);
  });

  // TP-89, TP-162
  it('refuses prepare for a project with no store and a store of another project', () => {
    const env = setup();
    const forget = participant();
    expect(failure(forget.prepare(env.project, [sessionId(1)]))).toBe('NOT_FOUND');
    expect(unwrap(forget.match(env.project, /x/u, 1_000))).toEqual({ hits: [], complete: true });

    const foreign = createTestProject({ projectId: OTHER_ID });
    expect(foreign.project.projectId).toBe(OTHER_ID);
    const store = good(createStore(env.project, storeOptions));
    closeStore(store);
    mkdirSync(join(foreign.root, CURATION), { mode: 0o700 });
    writeFileSync(join(foreign.root, DB), readFileSync(join(env.root, DB)), { mode: 0o600 });
    expect(failure(forget.prepare(foreign.project, [sessionId(1)]))).toBe('UNTRUSTED_FILE');
  });
});

describe('the deletion drain on a real archive', () => {
  // TP-105, TP-162
  it('marks the sources of a retention tombstone as gone, expires a candidate with no live source and moves the cursor', () => {
    const [s1, s2, s3] = [sessionId(1), sessionId(2), sessionId(3)] as const;
    const { env, store } = withItems([
      putItem('alpha', MARKER, [s1, s2]), putItem('lonely', MARKER, [s2], { state: 'candidate', activeSinceMs: null }),
      putItem('keep', KEEP, [s3]),
    ]);
    env.writer.remove(s2, 'retention');

    const report = good(drainDeletions(store, realDeps()));

    expect(report).toMatchObject({ complete: true, pending: false, purgeDebt: false, markedItems: 2, purgedSessions: 0 });
    const states = Object.fromEntries(rowsOf(env, 'SELECT id, state FROM items').map(row => [String(row.id).split('-')[0], row.state]));
    expect(states).toEqual({ alpha: 'active', lonely: 'retired', keep: 'active' });
    expect(rowsOf(env, 'SELECT DISTINCT gone FROM item_sources WHERE session_id = ?', s2)).toEqual([{ gone: 1 }]);
    expect(rowsOf(env, 'SELECT DISTINCT gone FROM item_sources WHERE session_id = ?', s1)).toEqual([{ gone: 0 }]);
    expect(rowsOf(env, `SELECT position FROM cursors WHERE name = 'deletions'`)).toEqual([{ position: 1 }]);
  });

  // TP-104, TP-162
  it('purges the copies of a forgotten session that no pending forget owns, then ends on an empty page', () => {
    const [s1, s2, s3] = [sessionId(1), sessionId(2), sessionId(3)] as const;
    const { env, store } = withItems([putItem('alpha', MARKER, [s1, s2]), putItem('keep', KEEP, [s3])]);
    env.writer.remove(s1, 'forget');

    const report = good(drainDeletions(store, realDeps()));

    expect(report).toMatchObject({ complete: true, pending: false, purgedSessions: 1 });
    expect(report.pages).toBe(2);
    expect(itemIds(env)).toEqual([expect.stringMatching(/^keep-/u)]);
    expect(rowsOf(env, `SELECT position FROM cursors WHERE name = 'deletions'`)).toEqual([{ position: 1 }]);
    expect(good(drainDeletions(store, realDeps()))).toMatchObject({ complete: true, pages: 1, purgedSessions: 0 });
  });
});
