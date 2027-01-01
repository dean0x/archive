import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok, parseHeader, parseProjectId, parseStagingName } from '@internal/contract';
import type { ArchiveEvent, ArchiveState, ProjectRef, SessionHeader, Tombstone } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializedRoot, OTHER_ID, unwrap } from '../../../tests/helpers/archive-project.js';
import {
  appendFixtureEvent, appendFixtureTombstone, fixtureState, sessionFixture, writeFixtureHeader, writeFixtureState,
} from '../../../tests/helpers/record-fixture.js';
import { listRecentSessions, listSessions } from '../src/api.js';
import { archivePath } from '../src/guards.js';
import { checkActiveProject } from '../src/project.js';
import { findHeader, scanHeaders } from '../src/store/headers.js';
import { scanEvents } from '../src/store/jsonl.js';
import { indexPath, indexStagingPath, pathsForHeader, sessionPaths } from '../src/store/paths.js';
import { readPublished, readState, writeState } from '../src/store/state.js';
import { readTombstones } from '../src/store/tombstones.js';

const sidesRead = vi.hoisted(() => ({ count: 0 }));
vi.mock('../src/store/side-file.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/store/side-file.js')>();
  return {
    ...actual,
    sideOf: (...args: Parameters<typeof actual.sideOf>) => {
      sidesRead.count += 1;
      return actual.sideOf(...args);
    },
  };
});

const ID = 'f7347f14-76b7-40cb-91da-193301d6afe9';
const START = '2026-01-31T23:59:59.999Z';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

function event(seq: number, text = 'fixture'): ArchiveEvent {
  return {
    seq, ts: START, text, kind: 'user', agent: 'main', tool: null, tool_use_id: null,
    head: null, truncated: false, redactions: 0, source_uid: `${ID}:${seq - 1}`,
  };
}

function placeEvents(text: string | Uint8Array): string {
  const dir = archivePath(join(NAMES.sessionsDir, '2026', '01'));
  mkdirSync(join(p.root, dir), { recursive: true, mode: 0o700 });
  const path = join(p.root, dir, `${ID}${NAMES.jsonlSuffix}`);
  writeFileSync(path, text, { mode: 0o600 });
  return path;
}

function events() {
  const seen: ArchiveEvent[] = [];
  const result = scanEvents(p, ID, 2026, 1, value => { seen.push(value); return ok(true); });
  return result.ok ? ok(seen) : result;
}

it('forms root-relative record paths from a session id and numeric date', () => {
  const dir = archivePath(join(NAMES.sessionsDir, '2026', '01'));
  expect(sessionPaths(ID, 2026, 1)).toEqual(ok({
    dir, header: join(dir, `${ID}${NAMES.jsonSuffix}`),
    events: join(dir, `${ID}${NAMES.jsonlSuffix}`), source: join(dir, `${ID}${NAMES.sourceSuffix}`),
    side: join(dir, `${ID}${NAMES.agentSuffix}`),
  }));
});

it.each(['../outside', `${ID}\n`, ID.toUpperCase()])('refuses a non-canonical session id', id => {
  expect(sessionPaths(id, 2026, 1)).toEqual(err('BAD_INPUT'));
});

it.each([[2026, 0], [2026, 13], [2026.5, 1], [10_000, 1]])('refuses an invalid year or month', (year, month) => {
  expect(sessionPaths(ID, year, month)).toEqual(err('BAD_INPUT'));
});

it('forms index and staging paths from a generation number', () => {
  expect(indexPath(12)).toEqual(ok(archivePath(`${NAMES.indexPrefix}12${NAMES.databaseSuffix}`)));
  const stage = unwrap(indexStagingPath(12));
  const base = `${NAMES.indexPrefix}12`;
  expect(stage).toMatch(new RegExp(`^${archivePath(base)}\\.[0-9]+\\.[0-9a-f]+\\.tmp$`));
  expect(parseStagingName(stage.split('/').at(-1)).ok).toBe(true);
});

it.each([-1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1])('refuses an invalid index generation', generation => {
  expect(indexPath(generation)).toEqual(err('BAD_INPUT'));
  expect(indexStagingPath(generation)).toEqual(err('BAD_INPUT'));
});

it('reads only lines with a final newline and leaves the file unchanged', () => {
  const body = `${JSON.stringify(event(1))}\n${JSON.stringify(event(2))}`;
  const path = placeEvents(body);
  expect(events()).toEqual(ok([event(1)]));
  expect(readFileSync(path, 'utf8')).toBe(body);
});

it('keeps a UTF-8 character that crosses a read block', () => {
  const text = 'a'.repeat(8_000 - 1) + '雪';
  const line = JSON.stringify(event(1, text));
  const padding = 64 * 1024 - Buffer.byteLength(line.slice(0, line.indexOf('雪'))) - 1;
  placeEvents(`${' '.repeat(padding)}${line}\n`);
  expect(events()).toEqual(ok([event(1, text)]));
});

it('ignores a long incomplete tail but refuses a long complete line', () => {
  const body = `${JSON.stringify(event(1))}\n${'x'.repeat(256 * 1024 + 1)}`;
  placeEvents(body);
  expect(events()).toEqual(ok([event(1)]));
  placeEvents(`${body}\n`);
  expect(events()).toEqual(err('INPUT_TOO_LARGE'));
});

it.each(['{', '', JSON.stringify({ ...event(1), kind: 'unknown' }), JSON.stringify(event(2))])(
  'refuses a complete event line that does not match the record', line => {
    placeEvents(`${line}\n`);
    expect(events()).toEqual(err('IO_ERROR'));
  },
);

it('refuses a record line with malformed UTF-8', () => {
  const bytes = Buffer.from(`${JSON.stringify(event(1))}\n`);
  bytes[bytes.indexOf('fixture')] = 0xff;
  placeEvents(bytes);
  expect(events()).toEqual(err('IO_ERROR'));
});

it('stops an event scan at the visitor limit', () => {
  placeEvents(`${JSON.stringify(event(1))}\n{\n`);
  const seen: ArchiveEvent[] = [];
  expect(scanEvents(p, ID, 2026, 1, value => { seen.push(value); return ok(false); })).toEqual(ok(undefined));
  expect(seen).toEqual([event(1)]);
});

it('refuses an event file with the wrong mode', () => {
  chmodSync(placeEvents(`${JSON.stringify(event(1))}\n`), 0o644);
  expect(events()).toEqual(err('UNTRUSTED_FILE'));
});

it('refuses a link in the path to an events file', () => {
  symlinkSync(p.root, join(p.root, archivePath(NAMES.sessionsDir)));
  expect(events()).toEqual(err('UNTRUSTED_FILE'));
});

function state(): ArchiveState {
  return {
    published: 7, index_gen: 2, gen_record: 11, gen_feedback: 3, strings_redaction_floor: 1,
    hmac_key: randomBytes(32).toString('hex'), last_expiry_at: null, backfill: {}, overflow: null,
  };
}

function header(captureSeq: number, sessionId = ID): SessionHeader {
  return unwrap(parseHeader({
    v: 1, type: 'session', session_id: sessionId, project_id: p.projectId,
    cwd_rel: '.', git_branch: null, head_start: null, head_end: null,
    started_at: START, ended_at: null, last_event_at: START, title: 'fixture',
    event_count: captureSeq === 0 ? 0 : 1, capture_seq: captureSeq, cc_version: null,
    redaction: { rules: 'fixture', version: 1 }, redaction_floor: 1, status: 'open', forked_from: null,
  }));
}

function placeHeader(value: SessionHeader, month = 1, id = value.session_id): void {
  const paths = unwrap(sessionPaths(id, 2026, month));
  mkdirSync(join(p.root, paths.dir), { recursive: true, mode: 0o700 });
  writeFileSync(join(p.root, paths.header), JSON.stringify(value), { mode: 0o600 });
}

it('reads the current cursor and all state generations without the index', () => {
  const value = state();
  writeFileSync(join(p.root, archivePath(NAMES.state)), JSON.stringify(value), { mode: 0o600 });
  for (const path of [unwrap(indexPath(value.index_gen)), archivePath(NAMES.lock)]) {
    symlinkSync(p.root, join(p.root, path));
  }
  const fresh = unwrap(readState(p));
  expect(fresh).toMatchObject({ published: 7, index_gen: 2, gen_record: 11, gen_feedback: 3, strings_redaction_floor: 1 });
  expect(readPublished(p)).toEqual(ok(7));
});

it('does not treat missing or invalid state as a cursor reset', () => {
  expect(readPublished(p)).toEqual(err('NOT_FOUND'));
  const path = join(p.root, archivePath(NAMES.state));
  writeFileSync(path, JSON.stringify({ ...state(), index_gen: '../outside' }), { mode: 0o600 });
  expect(readState(p)).toEqual(err('IO_ERROR'));
});

it('keeps the last readable state if the next state exceeds the read cap', () => {
  const current = state();
  unwrap(writeFixtureState(p, current));
  const progress = { after: null, complete: false };
  const backfill = Object.fromEntries(Array.from({ length: 15_000 }, (_, n) => [`${'x'.repeat(250)}${n}`, progress]));
  expect(writeState(p, { ...current, backfill })).toEqual(err('INPUT_TOO_LARGE'));
  expect(readState(p)).toEqual(ok(current));
});

it('refuses a linked state file', () => {
  symlinkSync(p.root, join(p.root, archivePath(NAMES.state)));
  expect(readPublished(p)).toEqual(err('UNTRUSTED_FILE'));
});

it('returns an empty header scan before the first capture', () => {
  expect(scanHeaders(p)).toEqual(ok([]));
});

it('derives the header path from its UTC start month', () => {
  expect(pathsForHeader(header(1))).toEqual(sessionPaths(ID, 2026, 1));
});

it('does not list an initial header but can find it by its id', () => {
  const initial = header(0);
  const captured = header(9, 'e8588138-fbf3-4e74-8876-624274cf6003');
  placeHeader(initial);
  placeHeader(captured);
  const paths = unwrap(pathsForHeader(captured));
  writeFileSync(join(p.root, paths.source), 'not a header');
  expect(scanHeaders(p)).toEqual(ok([captured]));
  expect(findHeader(p, ID)).toEqual(ok(initial));
});

it('refuses a header that does not belong to its path or project', () => {
  const value = header(1);
  placeHeader(value, 2);
  expect(scanHeaders(p)).toEqual(err('UNTRUSTED_FILE'));
  rmSync(join(p.root, archivePath(NAMES.sessionsDir)), { recursive: true });
  placeHeader({ ...value, project_id: unwrap(parseProjectId(OTHER_ID)) });
  expect(findHeader(p, ID)).toEqual(err('UNTRUSTED_FILE'));
});

it('rejects an invalid lookup id before it checks the record path', () => {
  symlinkSync(p.root, join(p.root, archivePath(NAMES.sessionsDir)));
  expect(findHeader(p, '../outside')).toEqual(err('BAD_INPUT'));
  expect(findHeader(p, ID)).toEqual(err('UNTRUSTED_FILE'));
});

it('reads two sessions that claim the same capture cursor, which the repair sets right', () => {
  placeHeader(header(4));
  placeHeader(header(4, 'e8588138-fbf3-4e74-8876-624274cf6003'));
  expect(unwrap(scanHeaders(p)).map(found => found.capture_seq)).toEqual([4, 4]);
});

it('refuses two headers of one session', () => {
  placeHeader(header(4));
  placeHeader({ ...header(5), started_at: '2026-02-01T00:00:00Z' }, 2);
  expect(scanHeaders(p)).toEqual(err('IO_ERROR'));
});

it('refuses an invalid complete header', () => {
  const value = header(4);
  placeHeader({ ...value, event_count: -1 });
  expect(scanHeaders(p)).toEqual(err('IO_ERROR'));
});

function tombstone(n: number): Tombstone {
  return { n, session_id: header(0).session_id, deleted_at: START, reason: 'retention' };
}

function placeTombstones(text: string): void {
  writeFileSync(join(p.root, archivePath(NAMES.tombstones)), text, { mode: 0o600 });
}

it('returns no deletions if the tombstone file does not exist', () => {
  expect(readTombstones(p)).toEqual(ok([]));
});

it('keeps tombstone cursors and ignores an incomplete final deletion', () => {
  const first = tombstone(1);
  const second = { ...tombstone(2), reason: 'forget' };
  placeTombstones(`${JSON.stringify(first)}\n${JSON.stringify(second)}\n${JSON.stringify(tombstone(3))}`);
  expect(readTombstones(p)).toEqual(ok([first, second]));
});

it('refuses a malformed deletion or a repeated tombstone cursor', () => {
  const first = JSON.stringify(tombstone(1));
  placeTombstones(`${first}\n${first}\n`);
  expect(readTombstones(p)).toEqual(err('IO_ERROR'));
  placeTombstones(`${JSON.stringify({ ...tombstone(1), reason: 'fixture' })}\n`);
  expect(readTombstones(p)).toEqual(err('IO_ERROR'));
});

it('refuses a linked tombstone file instead of returning no deletions', () => {
  symlinkSync(p.root, join(p.root, archivePath(NAMES.tombstones)));
  expect(readTombstones(p)).toEqual(err('UNTRUSTED_FILE'));
});

it('writes a test record in stages without the capture writer', () => {
  const initial = header(0);
  const captured = header(1);
  const value = state();
  expect(writeFixtureState(p, { ...value, published: 0 })).toEqual(ok(undefined));
  expect(writeFixtureHeader(p, initial)).toEqual(ok(undefined));
  expect(appendFixtureEvent(p, initial, event(1))).toEqual(ok(undefined));
  expect(scanHeaders(p)).toEqual(ok([]));
  expect(writeFixtureHeader(p, captured)).toEqual(ok(undefined));
  expect(writeFixtureState(p, { ...value, published: 1 })).toEqual(ok(undefined));
  expect(appendFixtureEvent(p, captured, event(2))).toEqual(ok(undefined));
  expect(appendFixtureTombstone(p, tombstone(1))).toEqual(ok(undefined));
  expect(scanHeaders(p)).toEqual(ok([captured]));
  expect(events()).toEqual(ok([event(1), event(2)]));
  expect(readState(p)).toEqual(ok({ ...value, published: 1 }));
  expect(readTombstones(p)).toEqual(ok([tombstone(1)]));
});

it('writes fixture files and folders with the record modes', () => {
  const initial = header(0);
  unwrap(writeFixtureHeader(p, initial));
  unwrap(appendFixtureEvent(p, initial, event(1)));
  unwrap(writeFixtureState(p, state()));
  unwrap(appendFixtureTombstone(p, tombstone(1)));
  const paths = unwrap(pathsForHeader(initial));
  for (const path of [paths.header, paths.events, archivePath(NAMES.state), archivePath(NAMES.tombstones)]) {
    expect(statSync(join(p.root, path)).mode & 0o777).toBe(0o600);
  }
  expect(statSync(join(p.root, paths.dir)).mode & 0o777).toBe(0o700);
});

it('does not write a fixture header to a linked folder', () => {
  symlinkSync(p.root, join(p.root, archivePath(NAMES.sessionsDir)));
  expect(writeFixtureHeader(p, header(0))).toEqual(err('UNTRUSTED_FILE'));
});

it('refuses an invalid fixture record before any append', () => {
  expect(appendFixtureTombstone(p, { ...tombstone(1), n: 0 })).toEqual(err('BAD_INPUT'));
  expect(readTombstones(p)).toEqual(ok([]));
});

describe('the recent sessions that may give notes', () => {
  const claude = (n: number) => `f7347f14-76b7-40cb-91da-${String(n).padStart(12, '0')}`;
  const codex = (n: number) => `f7347f14-76b7-80cb-91da-${String(n).padStart(12, '0')}`;
  const minute = (n: number, part = '00') => `2026-12-14T00:${String(n).padStart(2, '0')}:${part}Z`;
  const side = (notes: 'yes' | 'skip') => ({
    v: 1, agent: 'codex', way: 'reader', native_id: 'native-1', product_version: null, reader: '1', tools: null,
    copy_of: null, parent: null, imported: [], prompts: [], estimated: [], replaced: [], undone: [], unknown: [],
    dropped: { pictures: 0, encoded: 0, reasoning: 0, results_without_call: 0 }, notes,
  });

  function place(id: string, captureSeq: number, startedAt: string): string {
    const placed = { ...sessionFixture(p, id, captureSeq), started_at: startedAt };
    unwrap(writeFixtureHeader(p, placed));
    return join(p.root, unwrap(pathsForHeader(unwrap(findHeader(p, id)))).side);
  }
  const placeSide = (path: string, notes: 'yes' | 'skip' = 'yes'): void =>
    writeFileSync(path, JSON.stringify(side(notes)), { mode: 0o600 });

  // Ten sessions of Claude Code, captured first, start at the minutes 26 to 35. Thirty sessions of another agent,
  // captured after them, start at the minutes 1 to 30.
  function placeForty(notesOf: (n: number) => 'yes' | 'skip' | 'lost' = () => 'yes'): void {
    for (let n = 1; n <= 10; n += 1) place(claude(n), n, minute(25 + n));
    for (let n = 1; n <= 30; n += 1) {
      const path = place(codex(n), 10 + n, minute(n));
      const notes = notesOf(n);
      if (notes !== 'lost') placeSide(path, notes);
    }
    unwrap(writeFixtureState(p, fixtureState({ published: 40 })));
    sidesRead.count = 0;
  }

  function recent(opts: { limit?: number; forNotes?: boolean }): number[] {
    return unwrap(listRecentSessions(p, opts)).sessions.map(one => one.capture_seq);
  }

  it('are the newest by their start time, and at an equal time the newest capture comes first', () => {
    placeForty();

    expect(recent({ forNotes: true })).toEqual([10, 9, 8, 7, 6, 40, 5, 39, 4, 38]);
    expect(unwrap(listRecentSessions(p, { forNotes: true })).upperCursor).toBe(40);
  });

  it.each([{}, { forNotes: false }])('are the newest captures, with no side file read, with %o', opts => {
    placeForty(() => 'skip');

    expect(recent(opts)).toEqual([40, 39, 38, 37, 36, 35, 34, 33, 32, 31]);
    expect(sidesRead.count).toBe(0);
  });

  it('give no place to a session with skip or with no readable side file', () => {
    placeForty(n => (n === 30 ? 'skip' : n === 29 ? 'lost' : 'yes'));

    expect(recent({ forNotes: true })).toEqual([10, 9, 8, 7, 6, 5, 4, 38, 3, 37]);
  });

  it('read side files in that order, and only until the limit is full', () => {
    placeForty(n => (n === 30 ? 'skip' : 'yes'));

    expect(recent({ forNotes: true, limit: 7 })).toEqual([10, 9, 8, 7, 6, 5, 39]);
    expect(sidesRead.count).toBe(2);
  });

  it('compare times, not the texts of the times', () => {
    place(claude(1), 2, minute(5));
    place(claude(2), 1, minute(5, '00.500'));
    unwrap(writeFixtureState(p, fixtureState({ published: 2 })));

    expect(recent({ forNotes: true })).toEqual([1, 2]);
  });

  function listed(opts: { afterCursor?: number; limit?: number; forNotes?: boolean }) {
    const page = unwrap(listSessions(p, opts));
    return { sessions: page.sessions.map(one => one.capture_seq), cursor: page.cursor };
  }

  it('leave a session with skip out of a page in capture order, and the limit counts what stays', () => {
    placeForty(n => (n <= 20 ? 'skip' : 'yes'));

    expect(listed({ afterCursor: 8, limit: 4, forNotes: true })).toEqual({ sessions: [9, 10, 31, 32], cursor: 32 });
    expect(sidesRead.count).toBe(22);
  });

  it('keep the cursor when every session after it may give no notes', () => {
    placeForty(() => 'skip');

    expect(listed({ afterCursor: 10, forNotes: true })).toEqual({ sessions: [], cursor: 10 });
  });

  it.each([{}, { forNotes: false }])('list every session with no side file read, with %o', opts => {
    placeForty(() => 'skip');

    expect(listed({ afterCursor: 8, limit: 4, ...opts })).toEqual({ sessions: [9, 10, 11, 12], cursor: 12 });
    expect(sidesRead.count).toBe(0);
  });
});
