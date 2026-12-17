import { chmodSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NAMES, err } from '@internal/contract';
import type { ProjectRef, Tombstone } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import {
  OTHER_SESSION, SESSION, fixtureBatch, fixtureEvent, fixtureSource,
} from '../../../tests/helpers/capture-batch.js';
import { appendFixtureEvent, appendFixtureTombstone } from '../../../tests/helpers/record-fixture.js';
import { archivePath } from '../src/guards.js';
import { withMaintenance } from '../src/index/generation.js';
import { buildStagingIndex } from '../src/index/rebuild.js';
import { checkActiveProject } from '../src/project.js';
import { findHeader } from '../src/store/headers.js';
import { pathsForHeader } from '../src/store/paths.js';
import { readState } from '../src/store/state.js';
import { writeBatch } from '../src/store/writer.js';
import type { CaptureBatch } from '../src/store/writer.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

const archiveDir = () => join(p.root, archivePath(''));
const names = () => readdirSync(archiveDir());

function capture(id: typeof SESSION, texts: readonly string[], from = 0): void {
  const base = fixtureBatch(id, from, from + texts.length);
  const batch: CaptureBatch = {
    ...base, events: texts.map((text, i) => fixtureEvent(from + i, text)), source: fixtureSource(from + texts.length),
  };
  unwrap(writeBatch(p, batch));
}

const stage = (options: { exclude?: ReadonlySet<string> } = {}) => withMaintenance(p, hold => buildStagingIndex(p, hold, { generation: 1, ...options }));

function query<T>(relPath: string, sql: string, ...params: string[]): T[] {
  const db = new DatabaseSync(join(p.root, relPath), { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

it('builds a private staging index from the record, with each visible event and the watermark of each session', () => {
  capture(SESSION, ['one alpha', 'two alpha', 'three']);
  capture(OTHER_SESSION, ['four beta', 'five']);

  const staged = unwrap(stage());

  expect(staged).toMatchObject({ generation: 1, sessions: 2, events: 5 });
  expect(staged.relPath).toMatch(new RegExp(`^${NAMES.dataDir}/${NAMES.archiveDir}/index-1\\.\\d+\\.[0-9a-f]+${NAMES.stagingSuffix}$`, 'u'));
  expect(statSync(join(p.root, staged.relPath)).mode & 0o777).toBe(0o600);
  expect(query(staged.relPath, 'SELECT session_id, indexed_seq FROM sessions ORDER BY session_id')).toEqual([
    { session_id: OTHER_SESSION, indexed_seq: 2 }, { session_id: SESSION, indexed_seq: 3 },
  ]);
  expect(query(staged.relPath, 'SELECT count(*) AS n FROM events_fts WHERE events_fts MATCH ?', 'alpha')).toEqual([{ n: 2 }]);
  expect(query(staged.relPath, 'PRAGMA journal_mode')).toEqual([{ journal_mode: 'delete' }]);
});

it('changes nothing else: no current index, the same generation and the same cursor', () => {
  capture(SESSION, ['one']);
  const before = unwrap(readState(p));

  unwrap(stage());

  expect(unwrap(readState(p))).toEqual(before);
  expect(names().filter(name => name.startsWith(NAMES.indexPrefix) && name.endsWith(NAMES.databaseSuffix))).toEqual([]);
  expect(names().filter(name => /-(?:journal|wal|shm)$/u.test(name))).toEqual([]);
});

it('leaves out the sessions that a tombstone names and the sessions that the caller excludes', () => {
  capture(SESSION, ['gone gamma']);
  capture(OTHER_SESSION, ['kept gamma']);
  const third = '3a9c1d52-7f7b-4d2e-8f07-1d6f2b9a4c11' as typeof SESSION;
  capture(third, ['excluded gamma']);
  const tombstone: Tombstone = { n: 1, session_id: SESSION, deleted_at: '2026-12-14T00:00:00Z', reason: 'forget' };
  unwrap(appendFixtureTombstone(p, tombstone));

  const staged = unwrap(stage({ exclude: new Set([third]) }));

  expect(query(staged.relPath, 'SELECT session_id FROM sessions')).toEqual([{ session_id: OTHER_SESSION }]);
  expect(readFileSync(join(p.root, staged.relPath)).includes('excluded gamma')).toBe(false);
  expect(readFileSync(join(p.root, staged.relPath)).includes('gone gamma')).toBe(false);
});

it('indexes only the visible range, not a line above event_count that a crash left', () => {
  capture(SESSION, ['one', 'two']);
  const header = unwrap(findHeader(p, SESSION));
  unwrap(appendFixtureEvent(p, header, { ...fixtureEvent(2, 'unpublished'), seq: 3 }));

  const staged = unwrap(stage());

  expect(staged.events).toBe(2);
  expect(query(staged.relPath, 'SELECT seq FROM events ORDER BY seq')).toEqual([{ seq: 1 }, { seq: 2 }]);
});

it('builds a long session in transactions and keeps every row', () => {
  for (const from of [0, 1_000, 2_000]) {
    capture(SESSION, Array.from({ length: from === 2_000 ? 500 : 1_000 }, (_, i) => `epsilon ${from + i}`), from);
  }
  const staged = unwrap(stage());
  expect(staged.events).toBe(2_500);
  expect(query(staged.relPath, 'SELECT indexed_seq FROM sessions')).toEqual([{ indexed_seq: 2_500 }]);
  expect(query(staged.relPath, 'SELECT count(*) AS n FROM events_fts WHERE events_fts MATCH ?', 'epsilon')).toEqual([{ n: 2_500 }]);
});

it('removes its staging file when the record is damaged', () => {
  capture(SESSION, ['one', 'two']);
  const paths = unwrap(pathsForHeader(unwrap(findHeader(p, SESSION))));
  const file = join(p.root, paths.events);
  const lines = readFileSync(file, 'utf8').split('\n');
  writeFileSync(file, `${lines[0] ?? ''}\n{"broken":\n${lines[1] ?? ''}\n`);
  chmodSync(file, 0o600);

  expect(stage()).toEqual(err('IO_ERROR'));
  expect(names().filter(name => name.endsWith(NAMES.stagingSuffix))).toEqual([]);
});

it('skips a session whose events file is gone and builds the rest', () => {
  capture(SESSION, ['lost']);
  capture(OTHER_SESSION, ['kept delta']);
  const paths = unwrap(pathsForHeader(unwrap(findHeader(p, SESSION))));
  rmSync(join(p.root, paths.events));

  const staged = unwrap(stage());

  expect(query(staged.relPath, 'SELECT session_id FROM sessions')).toEqual([{ session_id: OTHER_SESSION }]);
});

