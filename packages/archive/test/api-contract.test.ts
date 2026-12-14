import { rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok } from '@internal/contract';
import type { ArchiveEvent, ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import {
  appendFixtureEvent, appendFixtureTombstone, fixtureState, sessionFixture, writeFixtureHeader, writeFixtureState,
} from '../../../tests/helpers/record-fixture.js';
import * as api from '../src/api.js';
import { checkActiveProject } from '../src/project.js';
import { STATE_PATH, TOMBSTONES_PATH } from '../src/store/paths.js';

const AT = '2026-12-14T00:00:00Z';
const sid = (n: number) => `f7347f14-76b7-40cb-91da-${String(n).padStart(12, '0')}`;
let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

function event(seq: number, kind: ArchiveEvent['kind']): ArchiveEvent {
  return {
    seq, ts: AT, kind, agent: 'main', tool: null, tool_use_id: null, head: null,
    text: 'fixture', truncated: false, redactions: 0, source_uid: `${sid(1)}:${seq - 1}`,
  };
}

it('pages by capture cursor and preserves that cursor when the index generation changes', () => {
  const { currentCursor, listSessions } = api;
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
  const { listSessions, listRecentSessions } = api;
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
  const { readEvents, resolveCitation } = api;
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
  const { currentCursor, listDeletions, listSessions, listRecentSessions, readEvents, resolveCitation } = api;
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
  const { currentCursor, listDeletions, listSessions, readEvents, resolveCitation } = api;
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
