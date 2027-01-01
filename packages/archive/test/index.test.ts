import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NAMES, err } from '@internal/contract';
import type { ProjectRef, SessionHeader, SessionId, Tombstone } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import {
  OTHER_SESSION, SESSION, fixtureBatch, fixtureEvent, fixtureSource,
} from '../../../tests/helpers/capture-batch.js';
import { appendFixtureTombstone, sessionFixture, writeFixtureHeader } from '../../../tests/helpers/record-fixture.js';
import { Deadline } from '../src/deadline.js';
import { inspectPrivate } from '../src/fsx.js';
import { archivePath } from '../src/guards.js';
import { createIndexer } from '../src/index/writer.js';
import { searchRecall } from '../src/lookup.js';
import { checkActiveProject } from '../src/project.js';
import { openDatabase } from '../src/sqlite.js';
import { findHeader, scanAllHeaders, writeHeader } from '../src/store/headers.js';
import { pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';
import type { RepairResult } from '../src/store/repair.js';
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
  expect(unwrap(indexer.indexSessions(p, [header()], deadline()))).toEqual({ complete: true });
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
  const stopped = unwrap(indexer.indexSessions(p, [header()], deadline(2_000, () => readings.shift() ?? 5_000)));
  expect(stopped).toEqual({ complete: false });
  expect(query('SELECT indexed_seq FROM sessions')).toEqual([{ indexed_seq: 1_000 }]);
  expect(query('SELECT count(*) AS n FROM events')).toEqual([{ n: 1_000 }]);

  expect(unwrap(indexer.indexSessions(p, [header()], deadline()))).toEqual({ complete: true });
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
  expect(indexer.indexSessions(p, [header()], deadline())).toEqual(err('UNTRUSTED_FILE'));
  expect(existsSync(indexFile())).toBe(false);
});

it('refuses an index with the wrong mode', () => {
  capture(batchOf(SESSION, ['iota']), { indexer });
  chmodSync(indexFile(), 0o644);
  expect(indexer.indexSessions(p, [header()], deadline())).toEqual(err('UNTRUSTED_FILE'));
});

it('refuses an index file that is in write-ahead log mode, and creates no sidecar', () => {
  const wal = new DatabaseSync(indexFile());
  wal.exec('PRAGMA journal_mode = WAL');
  wal.exec('CREATE TABLE meta (key TEXT, value TEXT)');
  wal.close();
  chmodSync(indexFile(), 0o600);
  capture(batchOf(SESSION, ['kappa']));

  expect(indexer.indexSessions(p, [header()], deadline())).toEqual(err('UNTRUSTED_FILE'));
  expect(readdirSync(archiveDir()).filter(name => /-(?:wal|shm)$/u.test(name))).toEqual([]);
});

it('never writes into a database that is not an index of this tool', () => {
  const foreign = new DatabaseSync(indexFile());
  foreign.exec('CREATE TABLE notes (body TEXT)');
  foreign.close();
  chmodSync(indexFile(), 0o600);
  capture(batchOf(SESSION, ['lambda']));

  expect(indexer.indexSessions(p, [header()], deadline())).toEqual(err('UNTRUSTED_FILE'));
  expect(query('SELECT name FROM sqlite_schema')).toEqual([{ name: 'notes' }]);
});

it('asks for a rebuild instead of writing into an index of another schema version', () => {
  capture(batchOf(SESSION, ['mu']), { indexer });
  const db = new DatabaseSync(indexFile());
  db.exec("UPDATE meta SET value = '0' WHERE key = 'schema_version'");
  db.close();
  capture(batchOf(SESSION, ['nu'], 1));

  expect(unwrap(indexer.indexSessions(p, [header()], deadline()))).toEqual({ complete: false, rebuild: true });
  expect(query('SELECT count(*) AS n FROM events')).toEqual([{ n: 1 }]);
});

it('asks for a rebuild when the index is ahead of the record', () => {
  capture(batchOf(SESSION, ['xi', 'omicron']), { indexer });
  const db = new DatabaseSync(indexFile());
  db.exec("UPDATE sessions SET indexed_seq = 9");
  db.close();
  expect(unwrap(indexer.indexSessions(p, [header()], deadline()))).toEqual({ complete: false, rebuild: true });
});

const tombstone = (n: number, session: typeof SESSION, reason: Tombstone['reason']) => unwrap(appendFixtureTombstone(p, {
  n, session_id: session, deleted_at: '2026-12-14T00:00:00Z', reason,
}));

it('sets the secure-delete option of the full text table when it makes the index', () => {
  capture(batchOf(SESSION, ['mark one']), { indexer });
  expect(query('SELECT v FROM events_fts_config WHERE k = ?', 'secure-delete')).toEqual([{ v: 1 }]);
});

it.each(['forget', 'retention'] as const)('leaves the rows of a session with a %s tombstone for a rebuild and asks for one', reason => {
  capture(batchOf(SESSION, ['sigma']), { indexer });
  capture(batchOf(OTHER_SESSION, ['tau']), { indexer });
  tombstone(1, SESSION, reason);

  expect(unwrap(indexer.removeSessions(p, [SESSION], deadline()))).toEqual({ complete: true, rebuild: true });
  expect(hits('sigma')).toBe(1);
  expect(hits('tau')).toBe(1);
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
  expect(unwrap(indexer.indexSessions(p, [header()], deadline()))).toEqual({ complete: true });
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

describe('the index catch-up of a start repair', () => {
  const MAX_ROUNDS = 5;
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}` as SessionId;
  const ids = (count: number) => Array.from({ length: count }, (_, i) => id(i + 1));
  /** Capture `count` more events for a session, in batches of at most 1,000. */
  function record(session: SessionId, count: number, options: CaptureOptions = {}, from = 0): void {
    for (let at = from; at < from + count; at += 1_000) {
      const size = Math.min(1_000, from + count - at);
      capture(batchOf(session, Array.from({ length: size }, (_, i) => `entry ${at + i}`), at), options);
    }
  }
  /** The order in which a repair reads the headers. The folder gives it, not the ids. */
  const scanOrder = () => unwrap(scanAllHeaders(p)).map(one => one.session_id);
  const rows = (session?: SessionId): number => {
    if (!existsSync(indexFile())) return 0;
    const where = session === undefined ? '' : ' WHERE session_id = ?';
    const found = query<{ n: number }>(`SELECT count(*) AS n FROM events${where}`, ...(session === undefined ? [] : [session]));
    return found[0]?.n ?? 0;
  };
  /** A repair whose hold time is over after the first `calls` readings of the clock. */
  const repair = (calls = Number.POSITIVE_INFINITY) => {
    let read = 0;
    return unwrap(repairAtStart(p, { indexer, clock: () => (read++ < calls ? 0 : 60_000) }));
  };
  const late = () => repair(1);
  /** The rows that each round added and its `complete`, up to the round that is complete. */
  function rounds(round: () => RepairResult): [number, boolean][] {
    const seen: [number, boolean][] = [];
    for (let run = 0; run < MAX_ROUNDS; run += 1) {
      const before = rows();
      const { complete } = round();
      seen.push([rows() - before, complete]);
      if (complete) break;
    }
    return seen;
  }

  it('brings in each session where the hold time is over before the index, one transaction for each round', async () => {
    const all = ids(3);
    for (const session of all) record(session, 700);
    const last = scanOrder().at(-1) ?? id(1);
    capture(batchOf(last, ['quokka heron'], 700));

    expect(rounds(late)).toEqual([[1_000, false], [1_000, false], [101, true]]);

    expect(unwrap(await searchRecall(p, { query: 'quokka' })).includes('heron')).toBe(true);
  });

  it('goes on inside one session that is larger than one transaction', () => {
    record(SESSION, 2_500);

    expect(rounds(late)).toEqual([[1_000, false], [1_000, false], [500, true]]);
    expect(query('SELECT indexed_seq FROM sessions')).toEqual([{ indexed_seq: 2_500 }]);
  });

  it('brings in the last session in scan order where all the others are up to date', () => {
    for (const session of ids(21)) record(session, 1, { indexer });
    const last = scanOrder().at(-1) ?? id(1);
    record(last, 2, {}, 1);

    expect(repair(5)).toMatchObject({ complete: true, indexError: null });

    expect(rows(last)).toBe(3);
  });

  it.each([['with time', Number.POSITIVE_INFINITY], ['late', 1]])(
    'keeps the others where one events file can not be read, in a round %s', (_name, calls) => {
      for (const session of ids(3)) record(session, 2);
      const [front = id(1), broken = id(2), behind = id(3)] = scanOrder();
      writeFileSync(join(p.root, unwrap(pathsForHeader(header(broken))).events), 'not a record\n');

      expect(repair(calls)).toMatchObject({ complete: true, indexError: 'IO_ERROR', damaged: 1 });

      expect([rows(front), rows(broken), rows(behind)]).toEqual([2, 0, 2]);
    },
  );

  it('stops at a write of the index that fails, and gives its code', () => {
    record(SESSION, 1, { indexer });
    const db = new DatabaseSync(indexFile());
    db.exec("CREATE TRIGGER refuse BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'invented'); END");
    db.close();
    record(SESSION, 2, {}, 1);

    expect(repair()).toMatchObject({ complete: true, indexError: expect.any(String), rebuild: false });
    expect(rows()).toBe(1);
  });

  it('asks for a rebuild before it writes a row, where the last session is ahead of the record', () => {
    for (const session of ids(3)) record(session, 2);
    const last = scanOrder().at(-1) ?? id(1);
    unwrap(indexer.indexSessions(p, [header(last)], deadline()));
    const db = new DatabaseSync(indexFile());
    db.exec('UPDATE sessions SET indexed_seq = 9');
    db.close();

    expect(repair()).toMatchObject({ complete: true, indexError: null, rebuild: true });

    expect(rows()).toBe(2);
  });

  it('is complete after some rounds where a damaged session stands in front of the others', () => {
    for (const session of ids(3)) record(session, 3);
    const [damaged = id(1), ...others] = scanOrder();
    for (const session of others) record(session, 697, {}, 3);
    unwrap(writeHeader(p, { ...header(damaged), event_count: 9 }));

    expect(rounds(late)).toEqual([[1_000, false], [403, true]]);

    expect([damaged, ...others].map(session => rows(session))).toEqual([3, 700, 700]);
  });
});
