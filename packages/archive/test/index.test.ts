import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NAMES, err } from '@internal/contract';
import type { ProjectRef, SessionHeader, Tombstone } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import {
  OTHER_SESSION, SESSION, fixtureBatch, fixtureEvent, fixtureSource,
} from '../../../tests/helpers/capture-batch.js';
import { appendFixtureTombstone, sessionFixture, writeFixtureHeader } from '../../../tests/helpers/record-fixture.js';
import { Deadline } from '../src/deadline.js';
import { inspectPrivate } from '../src/fsx.js';
import { archivePath } from '../src/guards.js';
import { openCurrentIndex } from '../src/index/db.js';
import { createIndexer, deleteSessionRows } from '../src/index/writer.js';
import { checkActiveProject } from '../src/project.js';
import { openDatabase } from '../src/sqlite.js';
import { findHeader } from '../src/store/headers.js';
import { repairAtStart } from '../src/store/repair.js';
import { readState } from '../src/store/state.js';
import { writeBatch } from '../src/store/writer.js';
import type { CaptureBatch, CaptureOptions } from '../src/store/writer.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

const indexer = createIndexer();
const archiveDir = () => join(p.root, archivePath(''));
const indexFile = (generation = 0) => join(archiveDir(), `${NAMES.indexPrefix}${generation}${NAMES.databaseSuffix}`);
const header = (id = SESSION): SessionHeader => unwrap(findHeader(p, id));
const deadline = (ms = 2_000, clock?: () => number) => unwrap(Deadline.start(ms, clock));

function batchOf(id: typeof SESSION, texts: readonly string[], from = 0): CaptureBatch {
  const base = fixtureBatch(id, from, from + texts.length);
  return { ...base, events: texts.map((text, i) => fixtureEvent(from + i, text)), source: fixtureSource(from + texts.length) };
}

const capture = (batch: CaptureBatch, options: CaptureOptions = {}) => unwrap(writeBatch(p, batch, options));

/** Read the index file with a plain connection, so the check does not depend on the code under test. */
function query<T>(sql: string, ...params: (string | number)[]): T[] {
  const db = new DatabaseSync(indexFile(), { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}
const hits = (word: string) => query<{ rowid: number }>('SELECT rowid FROM events_fts WHERE events_fts MATCH ?', word).length;

it('indexes a published capture into index-<gen>.db in rollback mode with a schema version', () => {
  const result = capture(batchOf(SESSION, ['alpha one', 'alpha two', 'beta three']), { indexer });

  expect(result).toMatchObject({ outcome: 'published', indexed: true, indexError: null });
  expect(statSync(indexFile()).mode & 0o777).toBe(0o600);
  expect(readdirSync(archiveDir()).filter(name => /-(?:wal|shm|journal)$/u.test(name))).toEqual([]);
  expect(query<{ journal_mode: string }>('PRAGMA journal_mode')).toEqual([{ journal_mode: 'delete' }]);
  expect(query('SELECT value FROM meta WHERE key = ?', 'schema_version')).toEqual([{ value: '2' }]);
  expect(query('SELECT session_id, indexed_seq FROM sessions')).toEqual([{ session_id: SESSION, indexed_seq: 3 }]);
  expect(hits('alpha')).toBe(2);
  expect(hits('beta')).toBe(1);
  expect(query('SELECT seq, kind, agent FROM events ORDER BY seq')).toEqual([
    { seq: 1, kind: 'user', agent: 'main' }, { seq: 2, kind: 'user', agent: 'main' }, { seq: 3, kind: 'user', agent: 'main' },
  ]);
});

it('matches words without their accents (unicode61 with remove_diacritics 2)', () => {
  capture(batchOf(SESSION, ['le café ouvre tôt']), { indexer });
  expect(hits('cafe')).toBe(1);
  expect(hits('tot')).toBe(1);
});

it('indexes only the range above the watermark of the session', () => {
  capture(batchOf(SESSION, ['one', 'two']), { indexer });
  capture(batchOf(SESSION, ['three', 'four', 'five'], 2), { indexer });

  expect(query('SELECT seq FROM events ORDER BY seq').map(row => (row as { seq: number }).seq)).toEqual([1, 2, 3, 4, 5]);
  expect(query('SELECT indexed_seq FROM sessions')).toEqual([{ indexed_seq: 5 }]);
  expect(unwrap(indexer.indexSession(p, header(), deadline()))).toEqual({ complete: true });
  expect(query('SELECT count(*) AS n FROM events')).toEqual([{ n: 5 }]);
});

it('catches up from the record, never from the batch, after a capture that was not indexed', () => {
  capture(batchOf(SESSION, ['gamma one', 'gamma two']));
  expect(existsSync(indexFile())).toBe(false);

  capture(batchOf(SESSION, ['gamma three'], 2), { indexer });
  expect(query('SELECT seq FROM events ORDER BY seq').map(row => (row as { seq: number }).seq)).toEqual([1, 2, 3]);
});

it('commits at most 1,000 rows in one transaction and checks the deadline between transactions', () => {
  capture(batchOf(SESSION, Array.from({ length: 1_000 }, (_, i) => `delta ${i}`)));
  capture(batchOf(SESSION, Array.from({ length: 1_000 }, (_, i) => `delta ${1_000 + i}`), 1_000));
  capture(batchOf(SESSION, Array.from({ length: 500 }, (_, i) => `delta ${2_000 + i}`), 2_000));

  // The first clock reading starts the deadline. The next one, after the first transaction, is past the end.
  const readings = [0, 5_000];
  const stopped = unwrap(indexer.indexSession(p, header(), deadline(2_000, () => readings.shift() ?? 5_000)));
  expect(stopped).toEqual({ complete: false });
  expect(query('SELECT indexed_seq FROM sessions')).toEqual([{ indexed_seq: 1_000 }]);
  expect(query('SELECT count(*) AS n FROM events')).toEqual([{ n: 1_000 }]);

  expect(unwrap(indexer.indexSession(p, header(), deadline()))).toEqual({ complete: true });
  expect(query('SELECT indexed_seq FROM sessions')).toEqual([{ indexed_seq: 2_500 }]);
  expect(query('SELECT count(*) AS n FROM events')).toEqual([{ n: 2_500 }]);
  expect(query('SELECT count(*) AS n FROM events_fts WHERE events_fts MATCH ?', 'delta')).toEqual([{ n: 2_500 }]);
});

it('keeps the full text index consistent with its content table', () => {
  capture(batchOf(SESSION, ['epsilon', 'zeta']), { indexer });
  const db = new DatabaseSync(indexFile());
  try {
    expect(() => db.exec("INSERT INTO events_fts(events_fts, rank) VALUES('integrity-check', 1)")).not.toThrow();
  } finally {
    db.close();
  }
});

it('does not open an index that fails a guard, and capture goes on', () => {
  const planted = join(p.root, NAMES.dataDir, NAMES.project);
  symlinkSync(planted, indexFile());
  const before = readFileSync(planted, 'utf8');

  const result = capture(batchOf(SESSION, ['eta']), { indexer });

  expect(result).toMatchObject({ outcome: 'published', indexed: false, indexError: 'UNTRUSTED_FILE' });
  expect(readFileSync(planted, 'utf8')).toBe(before);
  expect(header().event_count).toBe(1);
});

it.each([
  ['a journal link', `${NAMES.indexPrefix}0${NAMES.databaseSuffix}${NAMES.journalSuffix}`],
  ['a wal link', `${NAMES.indexPrefix}0${NAMES.databaseSuffix}${NAMES.walSuffix}`],
  ['a shm link', `${NAMES.indexPrefix}0${NAMES.databaseSuffix}${NAMES.shmSuffix}`],
])('refuses %s next to the index and writes no index file', (_label, name) => {
  symlinkSync(join(p.root, NAMES.dataDir, NAMES.project), join(archiveDir(), name));
  capture(batchOf(SESSION, ['theta']));
  expect(indexer.indexSession(p, header(), deadline())).toEqual(err('UNTRUSTED_FILE'));
  expect(existsSync(indexFile())).toBe(false);
});

it('refuses an index with the wrong mode', () => {
  capture(batchOf(SESSION, ['iota']), { indexer });
  chmodSync(indexFile(), 0o644);
  expect(indexer.indexSession(p, header(), deadline())).toEqual(err('UNTRUSTED_FILE'));
});

it('refuses an index file that is in write-ahead log mode, and creates no sidecar', () => {
  const wal = new DatabaseSync(indexFile());
  wal.exec('PRAGMA journal_mode = WAL');
  wal.exec('CREATE TABLE meta (key TEXT, value TEXT)');
  wal.close();
  chmodSync(indexFile(), 0o600);
  capture(batchOf(SESSION, ['kappa']));

  expect(indexer.indexSession(p, header(), deadline())).toEqual(err('UNTRUSTED_FILE'));
  expect(readdirSync(archiveDir()).filter(name => /-(?:wal|shm)$/u.test(name))).toEqual([]);
});

it('never writes into a database that is not an index of this tool', () => {
  const foreign = new DatabaseSync(indexFile());
  foreign.exec('CREATE TABLE notes (body TEXT)');
  foreign.close();
  chmodSync(indexFile(), 0o600);
  capture(batchOf(SESSION, ['lambda']));

  expect(indexer.indexSession(p, header(), deadline())).toEqual(err('UNTRUSTED_FILE'));
  expect(query('SELECT name FROM sqlite_schema')).toEqual([{ name: 'notes' }]);
});

it('asks for a rebuild instead of writing into an index of another schema version', () => {
  capture(batchOf(SESSION, ['mu']), { indexer });
  const db = new DatabaseSync(indexFile());
  db.exec("UPDATE meta SET value = '0' WHERE key = 'schema_version'");
  db.close();
  capture(batchOf(SESSION, ['nu'], 1));

  expect(unwrap(indexer.indexSession(p, header(), deadline()))).toEqual({ complete: false, rebuild: true });
  expect(query('SELECT count(*) AS n FROM events')).toEqual([{ n: 1 }]);
});

it('asks for a rebuild when the index is ahead of the record', () => {
  capture(batchOf(SESSION, ['xi', 'omicron']), { indexer });
  const db = new DatabaseSync(indexFile());
  db.exec("UPDATE sessions SET indexed_seq = 9");
  db.close();
  expect(unwrap(indexer.indexSession(p, header(), deadline()))).toEqual({ complete: false, rebuild: true });
});

const tombstone = (n: number, session: typeof SESSION, reason: Tombstone['reason']) => unwrap(appendFixtureTombstone(p, {
  n, session_id: session, deleted_at: '2026-12-14T00:00:00Z', reason,
}));

it('removes the rows of a session that a retention tombstone names, with no word of it left in the file', () => {
  capture(batchOf(SESSION, ['unique-pi-word one', 'shared text']), { indexer });
  capture(batchOf(OTHER_SESSION, ['unique-rho-word two', 'shared text']), { indexer });
  tombstone(1, SESSION, 'retention');

  expect(unwrap(indexer.removeSessions(p, [SESSION], deadline()))).toEqual({ complete: true });

  expect(query('SELECT session_id FROM sessions')).toEqual([{ session_id: OTHER_SESSION }]);
  expect(query('SELECT session_id FROM events GROUP BY session_id')).toEqual([{ session_id: OTHER_SESSION }]);
  expect(hits('shared')).toBe(1);
  expect(readFileSync(indexFile()).includes('pi-word')).toBe(false);
  expect(readFileSync(indexFile()).includes('rho-word')).toBe(true);
  const db = new DatabaseSync(indexFile());
  try {
    expect(() => db.exec("INSERT INTO events_fts(events_fts, rank) VALUES('integrity-check', 1)")).not.toThrow();
  } finally {
    db.close();
  }
});

it('sets the secure-delete option of the full text table when it makes the index', () => {
  capture(batchOf(SESSION, ['mark one']), { indexer });
  expect(query('SELECT v FROM events_fts_config WHERE k = ?', 'secure-delete')).toEqual([{ v: 1 }]);
});

/** One session of 1,500 events: 1,000 of `alphamark`, which one delete batch takes, then 500 of `omegamark`. */
function captureTwoBatches(): void {
  capture(batchOf(SESSION, Array.from({ length: 1_000 }, (_, i) => `alphamark ${i}`)), { indexer });
  capture(batchOf(SESSION, Array.from({ length: 500 }, (_, i) => `omegamark ${i}`), 1_000), { indexer });
}

/** True if the word is in a data page or a term of the full text table. The content table is not read. */
const indexHolds = (word: string): boolean => [
  ...query<{ part: Uint8Array }>('SELECT block AS part FROM events_fts_data'),
  ...query<{ part: Uint8Array }>('SELECT term AS part FROM events_fts_idx'),
].some(row => Buffer.from(row.part).includes(word));

it('leaves no word of a deleted batch in the full text index once that batch commits, with no merge after it', () => {
  captureTwoBatches();
  const opened = unwrap(openCurrentIndex(p, { create: false }));
  try {
    // The first clock reading starts the deadline. The next one, after the first batch, is past the end.
    const readings = [0, 5_000];
    const stopped = unwrap(deleteSessionRows(opened.db, SESSION, deadline(2_000, () => readings.shift() ?? 5_000)));
    expect(stopped).toEqual({ complete: false });
  } finally {
    opened.db.close();
  }

  expect(indexHolds('alphamark')).toBe(false);
  expect(indexHolds('omegamark')).toBe(true);
  expect(query('SELECT count(*) AS n FROM events')).toEqual([{ n: 500 }]);
  expect(hits('omegamark')).toBe(500);
});

it('keeps the rows of a batch that fails, and the next run deletes them with their words', () => {
  captureTwoBatches();
  tombstone(1, SESSION, 'retention');
  const trap = new DatabaseSync(indexFile());
  trap.exec("CREATE TRIGGER stop_delete BEFORE DELETE ON events WHEN old.seq = 1200 BEGIN SELECT RAISE(ABORT, 'stop'); END");
  trap.close();

  expect(indexer.removeSessions(p, [SESSION], deadline())).toEqual(err('IO_ERROR'));
  expect(query('SELECT count(*) AS n FROM events')).toEqual([{ n: 500 }]);
  expect(hits('omegamark')).toBe(500);
  expect(indexHolds('alphamark')).toBe(false);

  const free = new DatabaseSync(indexFile());
  free.exec('DROP TRIGGER stop_delete');
  free.close();
  expect(unwrap(indexer.removeSessions(p, [SESSION], deadline()))).toEqual({ complete: true });
  expect(query('SELECT count(*) AS n FROM events')).toEqual([{ n: 0 }]);
  expect(query('SELECT count(*) AS n FROM sessions')).toEqual([{ n: 0 }]);
  expect(indexHolds('omegamark')).toBe(false);
});

it('leaves the rows of a forgotten session for a rebuild and asks for one', () => {
  capture(batchOf(SESSION, ['sigma']), { indexer });
  tombstone(1, SESSION, 'forget');

  expect(unwrap(indexer.removeSessions(p, [SESSION], deadline()))).toEqual({ complete: true, rebuild: true });
  expect(hits('sigma')).toBe(1);
});

it('finds nothing to remove when no index file exists or the session has no rows', () => {
  expect(unwrap(indexer.removeSessions(p, [SESSION], deadline()))).toEqual({ complete: true });
  expect(existsSync(indexFile())).toBe(false);
  capture(batchOf(OTHER_SESSION, ['tau']), { indexer });
  tombstone(1, SESSION, 'forget');
  expect(unwrap(indexer.removeSessions(p, [SESSION], deadline()))).toEqual({ complete: true });
});

it('indexes the sessions that repair finds, from the record, and reports a clean start', () => {
  capture(batchOf(SESSION, ['upsilon']));
  capture(batchOf(OTHER_SESSION, ['phi']));
  expect(unwrap(repairAtStart(p, { indexer }))).toMatchObject({ complete: true, indexError: null, rebuild: false });
  expect(query('SELECT session_id, indexed_seq FROM sessions ORDER BY session_id')).toEqual([
    { session_id: OTHER_SESSION, indexed_seq: 1 }, { session_id: SESSION, indexed_seq: 1 },
  ]);
  expect(unwrap(readState(p)).index_gen).toBe(0);
});

it('creates no index for a session that has no events yet', () => {
  unwrap(writeFixtureHeader(p, sessionFixture(p, SESSION, 0, 0)));
  expect(unwrap(indexer.indexSession(p, header(), deadline()))).toEqual({ complete: true });
  expect(existsSync(indexFile())).toBe(false);
});

it('refuses a connection whose file is not the one that the guard checked', () => {
  capture(batchOf(SESSION, ['omega']), { indexer });
  const other = join(archiveDir(), 'other-fixture.db');
  writeFileSync(other, '', { mode: 0o600 });
  const checked = unwrap(inspectPrivate(other, 'file'));
  if (checked === undefined) throw new Error('fixture file missing');

  expect(openDatabase(indexFile(), checked, { readOnly: true, waitMs: 10 })).toEqual(err('UNTRUSTED_FILE'));
});
