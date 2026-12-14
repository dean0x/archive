import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ArchiveEvent, HookPayload, ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, OTHER_ID, projectBytes, unwrap } from '../../../tests/helpers/archive-project.js';
import {
  appendFixtureEvent, appendFixtureTombstone, fixtureState, sessionFixture, writeFixtureHeader, writeFixtureState,
} from '../../../tests/helpers/record-fixture.js';
import * as archive from '../src/index.js';
import { checkActiveProject } from '../src/project.js';
import { STATE_PATH, TOMBSTONES_PATH } from '../src/store/paths.js';

const PUBLIC_API = [
  'appendFeedback', 'checkActiveProject', 'checkClaudeDir', 'currentCursor', 'doctor', 'guardPath', 'handlers',
  'install', 'listDeletions', 'listRecentSessions', 'listSessions', 'logHookError', 'readAnchorSibling', 'readEvents',
  'removeAnchorSibling', 'resolveCitation', 'resolveHookProject', 'resolveProject', 'scanSecrets', 'uninstall', 'writeAnchorSibling',
];

const AT = '2026-12-14T00:00:00Z';
const sid = (n: number) => `f7347f14-76b7-40cb-91da-${String(n).padStart(12, '0')}`;
let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

it('exports only the contract API and wraps scan results', () => {
  expect(Object.keys(archive).sort()).toEqual(PUBLIC_API);
  expect(archive.resolveProject(p.root)).toEqual(ok(p));
  expect(archive.guardPath(p, STATE_PATH, 'read')).toEqual(ok(undefined));
  expect(archive.readAnchorSibling(p, 'memory-fixture')).toEqual(err('NO_ANCHOR'));
  expect(archive.scanSecrets('ordinary text')).toEqual(ok({ hits: [] }));
  expect(archive.scanSecrets('x'.repeat(65_537))).toEqual(err('INPUT_TOO_LARGE'));
});

it('returns errors for hostile inputs at the project, guard and anchor entry points', () => {
  const { proxy, revoke } = Proxy.revocable(new Uint8Array(0), {});
  revoke();
  expect(archive.checkActiveProject(proxy as unknown as string)).toEqual(err('BAD_INPUT'));
  expect(archive.checkClaudeDir(proxy as unknown as string)).toEqual(err('BAD_INPUT'));
  expect(archive.guardPath(p, proxy as unknown as string, 'read')).toEqual(err('BAD_INPUT'));
  expect(archive.writeAnchorSibling(p, 'memory-fixture', proxy)).toEqual(err('BAD_INPUT'));
});

it('checks the project identity again before it approves a consumer path', () => {
  writeFileSync(join(p.root, NAMES.dataDir, NAMES.project), projectBytes(OTHER_ID));
  expect(archive.guardPath(p, STATE_PATH, 'read')).toEqual(err('NOT_ACTIVE'));
});

it('stops consumer writes but permits reads when the queue fails its checks', () => {
  const path = join(NAMES.dataDir, NAMES.curationDir, 'fixture');
  symlinkSync('missing', join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.queueDir));
  expect(archive.guardPath(p, path, 'write')).toEqual(err('UNTRUSTED_FILE'));
  expect(archive.guardPath(p, path, 'read')).toEqual(ok(undefined));
});

it('refuses an unreadable source payload without a path lookup', () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  expect(archive.resolveHookProject(undefined, proxy as HookPayload)).toEqual(err('BAD_INPUT'));
});

it('uses the Git project root and round trips bounded anchor bytes', () => {
  const root = initializedRoot(true);
  try {
    const child = join(root, 'subdir');
    mkdirSync(child);
    const project = unwrap(archive.resolveProject(child));
    expect(project.root).toBe(root);
    const bytes = new Uint8Array([1, 2, 3]);
    Object.defineProperty(bytes, 'byteLength', { get: () => { throw new Error('Unexpected accessor'); } });
    const name = 'memory-fixture';
    expect(archive.writeAnchorSibling(project, name, bytes)).toEqual(ok(undefined));
    expect(Array.from(unwrap(archive.readAnchorSibling(project, name)))).toEqual([1, 2, 3]);
    expect(archive.removeAnchorSibling(project, name)).toEqual(ok(undefined));
  } finally {
    rmSync(root, { recursive: true });
  }
});

function event(seq: number, kind: ArchiveEvent['kind']): ArchiveEvent {
  return {
    seq, ts: AT, kind, agent: 'main', tool: null, tool_use_id: null, head: null,
    text: 'fixture', truncated: false, redactions: 0, source_uid: `${sid(1)}:${seq - 1}`,
  };
}

it('pages by capture cursor and preserves that cursor when the index generation changes', () => {
  const { currentCursor, listSessions } = archive;
  const one = sessionFixture(p, sid(3), 1);
  const two = sessionFixture(p, sid(2), 2);
  const three = sessionFixture(p, sid(1), 3);
  for (const header of [three, two, one]) unwrap(writeFixtureHeader(p, header));
  unwrap(writeFixtureState(p, fixtureState({ published: 3 })));
  let cursor = 0;
  for (const header of [one, two, three]) {
    const page = unwrap(listSessions(p, { afterCursor: cursor, limit: 1 }));
    expect(page).toEqual({ sessions: [header], cursor: header.capture_seq });
    cursor = page.cursor;
  }
  unwrap(writeFixtureState(p, fixtureState({ published: 3, index_gen: 2 })));
  expect(currentCursor(p)).toEqual(ok(3));
  expect(listSessions(p, { afterCursor: cursor, limit: 1 })).toEqual(ok({ sessions: [], cursor }));
});

it('uses the default page sizes and returns recent sessions newest first', () => {
  const { listSessions, listRecentSessions } = archive;
  for (let n = 1; n <= 101; n += 1) unwrap(writeFixtureHeader(p, sessionFixture(p, sid(n), n)));
  unwrap(writeFixtureState(p, fixtureState({ published: 102 })));
  expect(unwrap(listSessions(p, {}))).toMatchObject({ cursor: 100 });
  const snapshot = unwrap(listRecentSessions(p, {}));
  expect(snapshot.upperCursor).toBe(102);
  expect(snapshot.sessions.map(session => session.capture_seq)).toEqual([101, 100, 99, 98, 97, 96, 95, 94, 93, 92]);
  expect(unwrap(listRecentSessions(p, { limit: 50 })).sessions).toHaveLength(50);
  expect(listRecentSessions(p, { limit: 51 })).toEqual(err('LIMIT_TOO_LARGE'));
});

it('pages durable events by matching kind up to the header count before publication', () => {
  const { readEvents, resolveCitation } = archive;
  const header = sessionFixture(p, sid(1), 2, 3);
  unwrap(writeFixtureHeader(p, header));
  unwrap(writeFixtureState(p, fixtureState({ published: 1 })));
  const visible = event(3, 'user');
  for (const record of [event(1, 'user'), event(2, 'assistant'), visible, event(4, 'user')]) {
    unwrap(appendFixtureEvent(p, header, record));
  }
  expect(readEvents(p, sid(1), { afterSeq: 1, kinds: ['user'], limit: 1 })).toEqual(ok({ events: [visible], lastSeq: 3 }));
  expect(readEvents(p, sid(1), { afterSeq: 3 })).toEqual(ok({ events: [], lastSeq: 3 }));
  expect(resolveCitation(p, `${sid(1)}#3`)).toEqual(ok(visible));
  expect(resolveCitation(p, `${sid(1)}#4`)).toEqual(err('NOT_FOUND'));
});

it('pages complete tombstones and resolves a removed session as deleted', () => {
  const { currentCursor, listDeletions, listSessions, listRecentSessions, readEvents, resolveCitation } = archive;
  unwrap(writeFixtureState(p, fixtureState({ published: 2 })));
  unwrap(writeFixtureHeader(p, sessionFixture(p, sid(2), 2)));
  const retention = { session_id: sid(1), deleted_at: AT, reason: 'retention' };
  const forget = { session_id: sid(2), deleted_at: AT, reason: 'forget' };
  unwrap(appendFixtureTombstone(p, { n: 1, ...retention }));
  unwrap(appendFixtureTombstone(p, { n: 2, ...forget }));
  expect(listDeletions(p, { limit: 1 })).toEqual(ok({ deletions: [retention], cursor: 1 }));
  expect(listDeletions(p, { afterCursor: 1 })).toEqual(ok({ deletions: [forget], cursor: 2 }));
  expect(listDeletions(p, { afterCursor: 2 })).toEqual(ok({ deletions: [], cursor: 2 }));
  expect(listSessions(p, {})).toEqual(ok({ sessions: [], cursor: 0 }));
  expect(listRecentSessions(p, {})).toEqual(ok({ sessions: [], upperCursor: 2 }));
  expect(resolveCitation(p, `${sid(1)}#1`)).toEqual(ok({ deleted: true }));
  expect(readEvents(p, sid(2), {})).toEqual(err('NOT_FOUND'));
  expect(currentCursor(p)).toEqual(ok(2));
});

it('returns fixed input errors before a guarded path lookup', () => {
  const { currentCursor, listDeletions, listSessions, readEvents, resolveCitation } = archive;
  symlinkSync('missing', join(p.root, STATE_PATH));
  symlinkSync('missing', join(p.root, TOMBSTONES_PATH));
  expect(readEvents(p, '../x', {})).toEqual(err('BAD_INPUT'));
  expect(resolveCitation(p, '../x#1')).toEqual(err('BAD_INPUT'));
  expect(listSessions(p, { limit: 1_001 })).toEqual(err('LIMIT_TOO_LARGE'));
  expect(listDeletions(p, { afterCursor: -1 })).toEqual(err('BAD_INPUT'));
  expect(readEvents(p, sid(1), { limit: 1_001 })).toEqual(err('LIMIT_TOO_LARGE'));
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  expect(listSessions(p, proxy)).toEqual(err('BAD_INPUT'));
  expect(currentCursor({ ...p })).toEqual(err('NOT_ACTIVE'));
  expect(currentCursor(p)).toEqual(err('UNTRUSTED_FILE'));
});
