import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, {
  copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, symlinkSync,
  truncateSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { err, ok } from '@internal/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { itemBody, settle } from '../../../tests/helpers/foreign-writer.js';
import { guardedSql, readDatabasePage } from '../src/agents/database.js';
import type { PageQuery, TableSet } from '../src/agents/database.js';
import { withSourceHandle } from '../src/fsx.js';

const writerPath = fileURLToPath(new URL('../../../tests/helpers/foreign-writer.ts', import.meta.url));
const writerArgs = (path: string, step: string): string[] => ['--disable-warning=ExperimentalWarning', writerPath, path, step];
const CHILD_LIMIT = { timeout: 20_000, killSignal: 'SIGKILL' } as const;

const running = new Set<ReturnType<typeof spawn>>();

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const child of running) child.kill('SIGKILL');
  running.clear();
});

const TABLE = 'CREATE TABLE item (id INTEGER PRIMARY KEY, gen INTEGER NOT NULL, body TEXT NOT NULL);';
const ROWS = (count: number): string => Array.from({ length: count }, (_, at) =>
  `INSERT INTO item VALUES (${at + 1}, 0, '${itemBody(at + 1, 0)}');`).join('');
const SETS: readonly TableSet[] = [{ item: ['id', 'gen', 'body'] }];
const items = (): PageQuery => ({ sql: 'SELECT id, gen, body FROM item ORDER BY id' });
const folder = (name = 'foreign'): string => mkdtempSync(join(homedir(), `${name}-`));

const wait = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** A closed database of another program, with a normal file mode. */
function database(journal: 'wal' | 'delete', sql = `${TABLE}${ROWS(3)}`, dir = folder()): string {
  const path = join(dir, 'other.db');
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = ${journal}; ${sql}`);
  db.close();
  settle(path);
  return path;
}

/** A database that has no write-ahead log: the form that is not read. */
const rollbackDatabase = (sql?: string): string => database('delete', sql);

const read = (path: string) => readDatabasePage(path, SETS, items);
const ids = (path: string): number[] => unwrap(read(path)).rows.map(row => Number(row.id));

/** A second process that has the database open until `stop`. */
async function writer(path: string, step: 'hold' | 'churn') {
  const child = spawn(process.execPath, writerArgs(path, step), { stdio: 'pipe', ...CHILD_LIMIT });
  running.add(child);
  let out = '';
  let errors = '';
  child.stdout.on('data', chunk => { out += String(chunk); });
  child.stderr.on('data', chunk => { errors += String(chunk); });
  const closed = once(child, 'close');
  await once(child.stdout, 'data');
  return {
    stop: async () => {
      child.stdin.end();
      const [code] = await closed;
      running.delete(child);
      return { code, errors, out };
    },
  };
}

/** A writer that kills itself and leaves its files. */
function killed(path: string, step: 'crash' | 'crash-journal'): void {
  const child = spawnSync(process.execPath, writerArgs(path, step), { encoding: 'utf8', ...CHILD_LIMIT });
  expect([child.signal, child.stderr]).toEqual(['SIGKILL', '']);
}

/** Name, inode, mtime, size and bytes of each file next to a database. */
function files(path: string) {
  const dir = join(path, '..');
  return readdirSync(dir).sort().map(name => {
    const stat = lstatSync(join(dir, name), { bigint: true });
    const bytes = createHash('sha256').update(readFileSync(join(dir, name))).digest('hex');
    return `${name} ${stat.ino} ${stat.mtimeNs} ${stat.size} ${bytes}`;
  });
}

/** One read, with a check that it made, changed and deleted no file. */
function readWithoutChange(path: string) {
  const before = files(path);
  const result = read(path);
  expect(files(path)).toEqual(before);
  return result;
}

const idsOf = (result: ReturnType<typeof read>): number[] => unwrap(result).rows.map(row => Number(row.id));
const sidecars = (path: string): string[] => readdirSync(join(path, '..')).sort();

describe('only a database with a write-ahead log is read', () => {
  it.each(['delete', 'truncate', 'persist', 'memory', 'off'])('gives no row of the open write in mode %s', mode => {
    const path = rollbackDatabase(`${TABLE}BEGIN;${ROWS(2_000)}COMMIT;`);
    const program = new DatabaseSync(path);
    try {
      program.exec(`PRAGMA journal_mode = ${mode}; PRAGMA cache_size = 1; BEGIN IMMEDIATE`);
      program.exec('UPDATE item SET gen = 1');
      // The program thinks for a moment inside its transaction, so its file is not new any more.
      wait(120);
      const query = vi.fn(items);

      expect(readDatabasePage(path, SETS, query)).toEqual(err('UNTRUSTED_FILE'));

      expect(query).not.toHaveBeenCalled();
    } finally {
      program.close();
    }
  });

  it('gives the rows from before an open write of a database with a log', () => {
    const path = database('wal');
    const program = new DatabaseSync(path);
    try {
      program.exec('PRAGMA cache_size = 1; BEGIN IMMEDIATE; UPDATE item SET gen = 1');
      wait(120);

      expect(unwrap(read(path)).rows.map(row => Number(row.gen))).toEqual([0, 0, 0]);
    } finally {
      program.close();
    }
  });

  it('asks for no lock on a database in another journal mode', () => {
    const path = rollbackDatabase();
    const program = new DatabaseSync(path);
    try {
      program.exec('BEGIN EXCLUSIVE');

      expect(readWithoutChange(path)).toEqual(err('UNTRUSTED_FILE'));
    } finally {
      program.close();
    }
  });

  it.each<readonly [string, number, number]>([
    ['the write version of another mode', 1, 2],
    ['the read version of another mode', 2, 1],
    ['a later version', 3, 3],
  ])('refuses a header with %s', (_name, write, readVersion) => {
    const path = database('wal');
    const bytes = readFileSync(path);
    bytes.set([write, readVersion], 18);
    writeFileSync(path, bytes);
    settle(path);
    expect(read(path)).toEqual(err('UNTRUSTED_FILE'));
  });

  it('gives BAD_INPUT for a header that is cut', () => {
    const path = database('wal');
    truncateSync(path, 19);
    settle(path);
    expect(read(path)).toEqual(err('BAD_INPUT'));
  });

  it('gives no row when the program leaves its log before the open', () => {
    const path = database('wal');
    const program = new DatabaseSync(path);
    program.exec('PRAGMA wal_autocheckpoint = 0; UPDATE item SET gen = 1');
    const real = DatabaseSync.prototype.exec;
    const change = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementationOnce(function (this: DatabaseSync, sql) {
      program.close();
      const other = new DatabaseSync(path);
      other.exec('PRAGMA journal_mode = delete');
      other.close();
      settle(path);
      real.call(this, sql);
    });
    const query = vi.fn(items);

    expect(readDatabasePage(path, SETS, query)).toEqual(err('LOCK_BUSY'));

    expect([change.mock.calls.length > 0, query.mock.calls.length]).toEqual([true, 0]);
  });
});

describe('a read changes no file of the other program', () => {
  it('reads a closed database', () => {
    const path = database('wal');
    expect(idsOf(readWithoutChange(path))).toEqual([1, 2, 3]);
    expect(sidecars(path)).toEqual(['other.db']);
  });

  it('reads all rows of a database that another process has open', async () => {
    const path = database('wal');
    const held = await writer(path, 'hold');
    expect(sidecars(path)).toEqual(['other.db', 'other.db-shm', 'other.db-wal']);
    expect(idsOf(readWithoutChange(path))).toEqual([1, 2, 3, 100]);
    expect((await held.stop()).code).toBe(0);
  });

  it('reads all rows that a killed writer left in its log', () => {
    const path = database('wal');
    killed(path, 'crash');
    expect(sidecars(path)).toEqual(['other.db', 'other.db-shm', 'other.db-wal']);
    expect(idsOf(readWithoutChange(path))).toEqual([1, 2, 3, 100]);
  });

  it('does not open a database with a journal that a killed writer left', () => {
    const path = rollbackDatabase();
    killed(path, 'crash-journal');
    expect(lstatSync(`${path}-journal`).size).toBeGreaterThan(0);
    expect(readWithoutChange(path)).toEqual(err('UNTRUSTED_FILE'));
    const query = vi.fn(items);
    expect(readDatabasePage(path, SETS, query)).toEqual(err('UNTRUSTED_FILE'));
    expect(query).not.toHaveBeenCalled();
  });

  it('does not open a database with a log that has a journal with content', () => {
    const path = database('wal');
    writeFileSync(`${path}-journal`, 'started');
    const query = vi.fn(items);
    expect(readDatabasePage(path, SETS, query)).toEqual(err('LOCK_BUSY'));
    expect(query).not.toHaveBeenCalled();
  });

  it('reads a database whose journal is empty', () => {
    const path = database('wal');
    writeFileSync(`${path}-journal`, '');
    expect(idsOf(readWithoutChange(path))).toEqual([1, 2, 3]);
  });

  it('leaves only an empty log when the program closes between the test of the files and the first read', () => {
    const path = database('wal');
    const program = new DatabaseSync(path);
    program.exec('PRAGMA wal_autocheckpoint = 0; UPDATE item SET gen = 1');
    const real = DatabaseSync.prototype.exec;
    let closed: string[] = [];
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementationOnce(function (this: DatabaseSync, sql) {
      program.close();
      settle(path);
      closed = files(path);
      real.call(this, sql);
    });

    expect(read(path)).toEqual(err('LOCK_BUSY'));

    expect([sidecars(path), lstatSync(`${path}-wal`).size]).toEqual([['other.db', 'other.db-wal'], 0]);
    expect(files(path).filter(line => !line.startsWith('other.db-wal '))).toEqual(closed);
    expect(unwrap(read(path)).rows.map(row => Number(row.gen))).toEqual([1, 1, 1]);
  });

  it('makes no index file for a log that has none', () => {
    const path = database('wal');
    killed(path, 'crash');
    unlinkSync(`${path}-shm`);
    expect(readWithoutChange(path)).toEqual(err('LOCK_BUSY'));
  });

  it('keeps the log of a database whose main file is empty', () => {
    const path = database('wal');
    killed(path, 'crash');
    truncateSync(path, 0);
    expect(readWithoutChange(path)).toEqual(err('LOCK_BUSY'));
  });

  it('opens a database in a folder with the signs of an address in its name', () => {
    const path = database('wal', undefined, folder('a?mode=rw#b%41'));
    expect(idsOf(readWithoutChange(path))).toEqual([1, 2, 3]);
  });
});

describe('a read drops its rows when the files change under it', () => {
  const during = (path: string, change: () => void, query = items) =>
    readDatabasePage(path, SETS, () => { change(); return query(); });

  it.each([
    ['a new time of the main file', (path: string) => utimesSync(path, new Date(), new Date('2001-01-01T00:00:00Z'))],
    ['a new main file', (path: string) => { copyFileSync(path, `${path}.new`); renameSync(`${path}.new`, path); }],
    ['a journal with content', (path: string) => writeFileSync(`${path}-journal`, 'started')],
    ['a log with content', (path: string) => writeFileSync(`${path}-wal`, 'started')],
    ['no main file', (path: string) => renameSync(path, `${path}.gone`)],
  ])('gives LOCK_BUSY for %s', (_, change) => {
    const path = database('wal');
    expect(during(path, () => change(path))).toEqual(err('LOCK_BUSY'));
  });

  it('gives LOCK_BUSY for a fault of a read of a file that changed', () => {
    const path = database('wal');
    const broken = (): PageQuery => ({ sql: 'SELECT nothing FROM item' });
    expect(during(path, () => writeFileSync(`${path}-journal`, 'started'), broken)).toEqual(err('LOCK_BUSY'));
  });

  it('gives LOCK_BUSY when a journal shows next to an open database', async () => {
    const path = database('wal');
    const held = await writer(path, 'hold');
    expect(during(path, () => writeFileSync(`${path}-journal`, 'started'))).toEqual(err('LOCK_BUSY'));
    await held.stop();
  });

  it('gives LOCK_BUSY when another file takes the place of a database with a log', () => {
    const path = database('wal');
    killed(path, 'crash');
    expect(during(path, () => { copyFileSync(path, `${path}.new`); renameSync(`${path}.new`, path); })).toEqual(err('LOCK_BUSY'));
  });

  it('does not read a database with no log that was written just now', () => {
    const path = database('wal');
    utimesSync(path, new Date(), new Date());
    const query = vi.fn(items);
    // Cut to whole milliseconds as the code does; the number stat can round up.
    const written = Number(lstatSync(path, { bigint: true }).mtimeMs);
    vi.spyOn(Date, 'now').mockReturnValue(written + 49);
    expect(readDatabasePage(path, SETS, query)).toEqual(err('LOCK_BUSY'));
    expect(query).not.toHaveBeenCalled();
    vi.spyOn(Date, 'now').mockReturnValue(written + 50);
    expect(ids(path)).toEqual([1, 2, 3]);
  });

  it('gives no wrong row while a second process writes', async () => {
    const count = 60;
    const path = database('wal', `${TABLE}${ROWS(count)}`);
    const churning = await writer(path, 'churn');
    const codes = new Set<string>();
    const writes = new Set<number>();
    let pages = 0;
    let wrong = 0;
    for (let attempt = 0; attempt < 200_000 && pages < 200; attempt += 1) {
      const page = read(path);
      if (!page.ok) {
        codes.add(page.error.code);
        continue;
      }
      pages += 1;
      const gen = Number(page.value.rows[0]?.gen);
      writes.add(gen);
      const right = page.value.rows.length === count && page.value.rows.every((row, at) =>
        Number(row.id) === at + 1 && Number(row.gen) === gen && row.body === itemBody(at + 1, gen));
      if (!right) wrong += 1;
    }
    const end = await churning.stop();
    expect([end.code, end.errors]).toEqual([0, '']);
    expect([pages, wrong]).toEqual([200, 0]);
    expect([...codes].filter(code => code !== 'LOCK_BUSY')).toEqual([]);
    expect(writes.size).toBeGreaterThan(1);
  });
});

describe('the files that a read accepts', () => {
  it('gives NOT_FOUND for a database that is not there', () => {
    expect(read(join(folder(), 'other.db'))).toEqual(err('NOT_FOUND'));
  });

  it('refuses a link to a database', () => {
    const path = database('wal');
    const link = join(folder(), 'other.db');
    symlinkSync(path, link);
    expect(read(link)).toEqual(err('UNTRUSTED_FILE'));
  });

  it('refuses a database with a second hard link', () => {
    const path = database('wal');
    linkSync(path, join(folder(), 'second.db'));
    expect(read(path)).toEqual(err('UNTRUSTED_FILE'));
  });

  it('refuses a database of another user', () => {
    const path = database('wal');
    const real = process.getuid?.() ?? 0;
    vi.spyOn(process, 'getuid').mockReturnValue(real + 1);
    expect(read(path)).toEqual(err('UNTRUSTED_FILE'));
  });

  // macOS can give this state for a file that a writer removes at the moment of the `lstat`.
  it.each(['', '-journal', '-wal'])('gives LOCK_BUSY for a "%s" file that has no link any more', suffix => {
    const path = database('wal');
    if (suffix !== '') writeFileSync(`${path}${suffix}`, '');
    const real = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((name: string, options: { bigint: true }) => {
      const stat = real(name, options);
      return name === `${path}${suffix}` ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { nlink: 0n }) : stat;
    }) as typeof fs.lstatSync);
    syncBuiltinESMExports();
    expect(read(path)).toEqual(err('LOCK_BUSY'));
    // A scan of session files skips such a file and goes on.
    expect(withSourceHandle(`${path}${suffix}`, () => ok(undefined))).toEqual(err('UNTRUSTED_FILE'));
  });

  it.each(['-wal', '-shm', '-journal'])('refuses a link in the place of the %s file', suffix => {
    const path = database('wal');
    const target = join(folder(), 'target');
    writeFileSync(target, '');
    symlinkSync(target, `${path}${suffix}`);
    expect(read(path)).toEqual(err('UNTRUSTED_FILE'));
  });

  it('refuses a folder in the place of the log', () => {
    const path = database('wal');
    mkdirSync(`${path}-wal`);
    expect(read(path)).toEqual(err('UNTRUSTED_FILE'));
  });

  it('gives BAD_INPUT for a file that is no database', () => {
    const path = join(folder(), 'other.db');
    writeFileSync(path, 'no database here '.repeat(500));
    settle(path);
    expect(read(path)).toEqual(err('BAD_INPUT'));
  });

  it('gives BAD_INPUT for a database that was cut', () => {
    const path = database('wal', `${TABLE}${ROWS(100)}`);
    truncateSync(path, 4096);
    settle(path);
    expect(read(path)).toEqual(err('BAD_INPUT'));
  });

  it('finds no table in an empty file', () => {
    const path = join(folder(), 'other.db');
    writeFileSync(path, '');
    settle(path);
    const page = unwrap(readDatabasePage(path, SETS, tables => (tables.has('item') ? items() : undefined)));
    expect([page.tables.size, page.rows.length, page.more]).toEqual([0, 0, false]);
  });
});

describe('the shape of a database', () => {
  const shape = (sql: string, sets: readonly TableSet[] = SETS) =>
    readDatabasePage(database('wal', sql), sets, () => undefined);

  it('refuses a view in the place of a table', () => {
    expect(shape('CREATE TABLE real (id, gen, body); CREATE VIEW item AS SELECT * FROM real;')).toEqual(err('BAD_INPUT'));
  });

  it('refuses a virtual table in the place of a table', () => {
    expect(shape('CREATE VIRTUAL TABLE item USING fts5(id, gen, body);')).toEqual(err('BAD_INPUT'));
  });

  it('refuses a table without a named column', () => {
    expect(shape('CREATE TABLE item (id, gen);')).toEqual(err('BAD_INPUT'));
  });

  it('refuses a generated column in the place of a column', () => {
    expect(shape('CREATE TABLE item (id, gen, body GENERATED ALWAYS AS (gen) VIRTUAL);')).toEqual(err('BAD_INPUT'));
  });

  const pair: readonly TableSet[] = [{ item: ['id'], note: ['id'] }, { entry: ['id'], mark: ['id'] }];

  it('refuses a set that is only half there', () => {
    expect(shape('CREATE TABLE item (id);', pair)).toEqual(err('BAD_INPUT'));
  });

  it('says which of two sets is there', () => {
    const page = unwrap(shape('CREATE TABLE entry (id); CREATE TABLE mark (id);', pair));
    expect([...page.tables].sort()).toEqual(['entry', 'mark']);
  });

  const optional: readonly TableSet[] = [{ item: { columns: ['id'], optional: ['up', 'gen'] } }];

  it.each([
    ['the optional columns that are there', 'CREATE TABLE item (id, up);', ['item.up']],
    ['no optional column that is absent', 'CREATE TABLE item (id);', []],
    ['no generated column as an optional one', 'CREATE TABLE item (id, up GENERATED ALWAYS AS (id) VIRTUAL, gen);', ['item.gen']],
  ])('gives the query %s', (_name, sql, columns) => {
    let given: readonly string[] = [];
    const page = unwrap(readDatabasePage(database('wal', sql), optional, (_tables, there) => {
      given = [...there];
      return undefined;
    }));
    expect([given, [...page.columns]]).toEqual([columns, columns]);
  });

  it('refuses a table without a required column that has optional columns', () => {
    expect(shape('CREATE TABLE item (up, gen);', optional)).toEqual(err('BAD_INPUT'));
  });
});

describe('one page', () => {
  const all = (path: string, query: PageQuery) => readDatabasePage(path, SETS, () => query);

  it('gives a fixed code for a bad value and goes on with the next row', () => {
    const path = database('wal', `${TABLE}
      INSERT INTO item VALUES (1, 0, '{"a":1}');
      INSERT INTO item VALUES (2, 0, '{"a":');
      INSERT INTO item VALUES (3, 0, '"' || hex(zeroblob(4 * 1024 * 1024)) || '"');
      INSERT INTO item VALUES (4, 0, x'7b7d');
      INSERT INTO item VALUES (5, 0, 'plain');`);
    const page = unwrap(all(path, { sql: `SELECT id, ${guardedSql('body', 'body', 'json')} FROM item ORDER BY id` }));
    expect(page.rows.map(row => [Number(row.id), row.body_fault, row.body])).toEqual([
      [1, null, '{"a":1}'], [2, 'bad_json', null], [3, 'too_large', null], [4, 'not_text', null], [5, 'bad_json', null],
    ]);
    const text = unwrap(all(path, { sql: `SELECT ${guardedSql('body', 'said', 'text')} FROM item WHERE id >= ? ORDER BY id`, params: [3] }));
    expect(text.rows.map(row => [row.said_fault, row.said === null])).toEqual([
      ['too_large', true], ['not_text', true], [null, false],
    ]);
  });

  it('gives more than 500 rows to a query that asks for them, and no more than it asks', () => {
    const path = database('wal', `${TABLE}${ROWS(700)}`);
    const sql = 'SELECT id FROM item ORDER BY id';
    const whole = unwrap(all(path, { sql, most: 1_000 }));
    const part = unwrap(all(path, { sql, most: 600 }));
    expect([whole.rows.length, whole.more, part.rows.length, part.more]).toEqual([700, false, 600, true]);
  });

  it('has at most 500 rows', () => {
    const path = database('wal', `${TABLE}${ROWS(501)}`);
    const page = unwrap(read(path));
    expect([page.rows.length, page.more]).toEqual([500, true]);
    const rest = unwrap(all(path, { sql: 'SELECT id FROM item WHERE id > ? ORDER BY id', params: [500] }));
    expect([rest.rows.length, rest.more]).toEqual([1, false]);
  });

  it('adds no row above the byte limit of a page', () => {
    const big = 'hex(zeroblob(7 * 512 * 1024))';
    const path = database('wal', `${TABLE}
      INSERT INTO item VALUES (1, 0, ${big}); INSERT INTO item VALUES (2, 0, ${big}); INSERT INTO item VALUES (3, 0, ${big});`);
    const page = unwrap(read(path));
    expect([page.rows.length, page.more]).toEqual([2, true]);
  });

  it('gives a large whole number without a fault', () => {
    const path = database('wal', `${TABLE} INSERT INTO item VALUES (1, 1152921504606846976, 'x');`);
    expect(unwrap(read(path)).rows[0]?.gen).toBe(2n ** 60n);
  });

  it('reads with the safe settings and loads no extension', () => {
    const path = database('wal');
    const setting = (name: string): number =>
      Number(Object.values(unwrap(all(path, { sql: `SELECT * FROM pragma_${name}` })).rows[0] ?? {})[0]);
    expect([setting('query_only'), setting('trusted_schema'), setting('temp_store'), setting('busy_timeout')])
      .toEqual([1, 0, 2, 200]);
    expect(all(path, { sql: "SELECT load_extension('none')" })).toEqual(err('BAD_INPUT'));
  });

  it('holds nothing open between two pages, also after a fault', () => {
    const path = database('wal');
    const close = vi.spyOn(DatabaseSync.prototype, 'close');
    expect(ids(path)).toEqual([1, 2, 3]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(all(path, { sql: 'SELECT nothing FROM item' })).toEqual(err('BAD_INPUT'));
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('gives the new rows after a write', () => {
    const path = database('wal');
    expect(ids(path)).toEqual([1, 2, 3]);
    const db = new DatabaseSync(path);
    db.exec('DELETE FROM item WHERE id = 1');
    db.close();
    settle(path);
    expect(ids(path)).toEqual([2, 3]);
  });
});
