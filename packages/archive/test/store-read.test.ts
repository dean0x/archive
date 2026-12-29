import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok, parseHeader, parseProjectId, parseStagingName } from '@internal/contract';
import type { ArchiveEvent, ArchiveState, ProjectRef, SessionHeader, Tombstone } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, OTHER_ID, unwrap } from '../../../tests/helpers/archive-project.js';
import {
  appendFixtureEvent, appendFixtureTombstone, writeFixtureHeader, writeFixtureState,
} from '../../../tests/helpers/record-fixture.js';
import { archivePath } from '../src/guards.js';
import { checkActiveProject } from '../src/project.js';
import { findHeader, scanHeaders } from '../src/store/headers.js';
import { scanEvents } from '../src/store/jsonl.js';
import { indexPath, indexStagingPath, pathsForHeader, sessionPaths } from '../src/store/paths.js';
import { readPublished, readState, writeState } from '../src/store/state.js';
import { readTombstones } from '../src/store/tombstones.js';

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

it('refuses headers that claim the same capture cursor', () => {
  placeHeader(header(4));
  placeHeader(header(4, 'e8588138-fbf3-4e74-8876-624274cf6003'));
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
