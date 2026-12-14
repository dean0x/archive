import { rmSync } from 'node:fs';
import { err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { fixtureState, sessionFixture, writeFixtureHeader, writeFixtureState } from '../../../tests/helpers/record-fixture.js';
import { createSessionReaders, currentCursor, listRecentSessions, listSessions } from '../src/api.js';
import { checkActiveProject } from '../src/project.js';

const first = 'f7347f14-76b7-40cb-91da-193301d6afe1';
const second = 'f7347f14-76b7-40cb-91da-193301d6afe2';
let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

function publish(published: number) {
  unwrap(writeFixtureState(p, fixtureState({ published })));
}

it('excludes initial and unpublished headers from both cursor lists', () => {
  const pending = sessionFixture(p, second, 1);
  unwrap(writeFixtureHeader(p, sessionFixture(p, first, 0)));
  unwrap(writeFixtureHeader(p, pending));
  publish(0);
  expect(currentCursor(p)).toEqual(ok(0));
  expect(listSessions(p, {})).toEqual(ok({ sessions: [], cursor: 0 }));
  expect(listRecentSessions(p, {})).toEqual(ok({ sessions: [], upperCursor: 0 }));
  publish(1);
  expect(listSessions(p, {})).toEqual(ok({ sessions: [pending], cursor: 1 }));
  expect(listRecentSessions(p, {})).toEqual(ok({ sessions: [pending], upperCursor: 1 }));
});

it.each(['listSessions', 'listRecentSessions'] as const)('rescans %s when publication changes after the scan', (name) => {
  const before = sessionFixture(p, first, 1);
  const added = sessionFixture(p, second, 2);
  unwrap(writeFixtureHeader(p, before));
  publish(1);
  let scans = 0;
  const readers = createSessionReaders(() => {
    scans += 1;
    if (scans !== 1) return;
    unwrap(writeFixtureHeader(p, added));
    publish(2);
  });
  const result = readers[name](p, {});
  expect(scans).toBe(2);
  if (name === 'listSessions') expect(result).toEqual(ok({ sessions: [before, added], cursor: 2 }));
  else expect(result).toEqual(ok({ sessions: [added, before], upperCursor: 2 }));
});

it('returns LOCK_BUSY after five scans with a concurrent publication', () => {
  publish(1);
  let scans = 0;
  const { listSessions } = createSessionReaders(() => {
    scans += 1;
    publish(1 + scans);
  });
  expect(listSessions(p, {})).toEqual(err('LOCK_BUSY'));
  expect(scans).toBe(5);
});
