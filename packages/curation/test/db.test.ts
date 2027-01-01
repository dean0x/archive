import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { NAMES, err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INDEX_FILE, parseIndexFile } from '../src/core/hook-files.js';
import { MAX_ACTIVE_PER_TYPE, MAX_CANDIDATES, MAX_GRAVEYARD_ROWS, MAX_HISTORY_VERSIONS, MAX_SOURCE_SESSIONS } from '../src/core/rules.js';
import { runCommand } from '../src/shell/cli.js';
import { refreshIndexFile } from '../src/shell/index-file.js';
import { archive } from '../src/shell/ports.js';
import { MAX_SNAPSHOT_ITEMS } from '../src/shell/store.js';
import {
  APPLICATION_ID, JOURNAL_MODE, closeStore, createStore, deadlineIn, openStore,
  openStoreReadOnly, withTx,
} from '../src/shell/db.js';
import type { ReadTx, Store, StoreDeadline, StoreOptions, WriteTx } from '../src/shell/db.js';
import { curationErr } from '../src/core/errors.js';
import type { ShellResult } from '../src/core/errors.js';
import { isPrivateStat, newFileMatches, openFileIdentities } from '../src/shell/fsguard.js';
import { OTHER_ID, projectBytes } from '../../../tests/helpers/archive-project.js';
import { recordBusyTimeouts } from './fixtures/busy.js';
import { SCHEMA_SQL as SCHEMA_1, makeFormat1 } from './fixtures/schema-v1.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import type { TestProject } from './fixtures/env.js';

useHomeTrap();

afterEach(() => {
  vi.restoreAllMocks();
});

// A fixed remaining time: the module-level options must not expire during a long run.
const deadline = () => ({ remainingMs: () => 2_000 });
const options: StoreOptions = { deadline: deadline() };

/** A deadline whose remaining time never changes, so that a recorded busy timeout is exact. */
const remaining = (ms: number): StoreDeadline => ({ remainingMs: () => ms });
const DB = 'curation.db';

function sha(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function unwrapStore(result: { readonly ok: boolean }): Store {
  const typed = result as Result<Store>;
  if (!typed.ok) throw new Error(typed.error.code);
  return typed.value;
}

function fresh(projectId?: string): TestProject & { readonly dbPath: string } {
  const project = createTestProject(projectId === undefined ? {} : { projectId });
  return { ...project, dbPath: join(project.curationDir, DB) };
}

function rawRead<T>(path: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return run(db); } finally { db.close(); }
}

describe('createStore', () => {
  it('creates a private store with the rollback journal mode, version and no sidecar files', () => {
    const { project, curationDir, dbPath } = fresh();
    const store = unwrapStore(createStore(project, options));
    expect(closeStore(store)).toEqual(ok(undefined));

    expect(JOURNAL_MODE).toBe('delete');
    expect(lstatSync(curationDir).mode & 0o7777).toBe(0o700);
    expect(lstatSync(dbPath).mode & 0o7777).toBe(0o600);
    expect(readdirSync(curationDir)).toEqual([DB]);
    rawRead(dbPath, db => {
      expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: JOURNAL_MODE });
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 });
      expect(db.prepare('SELECT project, enabled, generation, store_revision AS revision, debt FROM identity').all()).toEqual([
        { project: project.projectId, enabled: 1, generation: 1, revision: 0, debt: 0 },
      ]);
    });
  });

  it('gives a new store a null last review time and no review due, as the schema needs', () => {
    const { project, dbPath } = fresh();
    closeStore(unwrapStore(createStore(project, options)));
    rawRead(dbPath, db => {
      expect(db.prepare('SELECT last_review_ms, review_due FROM budgets').all())
        .toEqual([{ last_review_ms: null, review_due: 0 }]);
    });
  });

  it('keeps retained history and graveyard sources when the item row is deleted', () => {
    const { project, dbPath } = fresh();
    closeStore(unwrapStore(createStore(project, options)));
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA foreign_keys = ON');
      const session = '00000000-0000-4000-8000-000000000001';
      db.exec(`INSERT INTO items (id, type, state, title, line, body, why, created_ms, updated_ms)
        VALUES ('a-lesson-abc123def456', 'lesson', 'active', 't', 'l', 'b', 'w', 1, 1)`);
      db.exec(`INSERT INTO item_sources (item_id, session_id, seq) VALUES ('a-lesson-abc123def456', '${session}', 1)`);
      db.exec(`INSERT INTO history (id, item_id, version, type, title, line, body, why, saved_ms)
        VALUES (1, 'a-lesson-abc123def456', 1, 'lesson', 't', 'l', 'b', 'w', 1)`);
      db.exec(`INSERT INTO history_sources (history_id, session_id, seq) VALUES (1, '${session}', 1)`);
      db.exec(`INSERT INTO graveyard (id, item_id, type, title, line, body, why, removed_ms)
        VALUES (1, 'a-lesson-abc123def456', 'lesson', 't', 'l', 'b', 'w', 1)`);
      db.exec(`INSERT INTO graveyard_sources (graveyard_id, session_id, seq) VALUES (1, '${session}', 1)`);
      db.exec(`DELETE FROM items WHERE id = 'a-lesson-abc123def456'`);
      expect(db.prepare('SELECT count(*) AS n FROM item_sources').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT count(*) AS n FROM history_sources').get()).toEqual({ n: 1 });
      expect(db.prepare('SELECT count(*) AS n FROM graveyard_sources').get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  it('produces safe modes under umask 022 and restores the caller umask', () => {
    const { project, curationDir, dbPath } = fresh();
    const previous = process.umask(0o022);
    try {
      const store = unwrapStore(createStore(project, options));
      closeStore(store);
      const after = process.umask(0o022);
      expect(after).toBe(0o022);
      expect(lstatSync(curationDir).mode & 0o7777).toBe(0o700);
      expect(lstatSync(dbPath).mode & 0o7777).toBe(0o600);
    } finally {
      process.umask(previous);
    }
  });

  it('refuses a second creator without changing the first store', () => {
    const { project, dbPath } = fresh();
    closeStore(unwrapStore(createStore(project, options)));
    const before = sha(dbPath);
    const inode = lstatSync(dbPath).ino;

    expect(createStore(project, options)).toMatchObject({ ok: false, error: { code: 'CURATION_STORE_EXISTS' } });
    expect(sha(dbPath)).toBe(before);
    expect(lstatSync(dbPath).ino).toBe(inode);
  });

  it('never adopts an existing empty file as a new store', () => {
    const { project, curationDir, dbPath } = fresh();
    mkdirSync(curationDir, { mode: 0o700 });
    writeFileSync(dbPath, '', { mode: 0o600 });
    const inode = lstatSync(dbPath).ino;

    expect(createStore(project, options)).toMatchObject({ ok: false, error: { code: 'CURATION_STORE_EXISTS' } });
    expect(lstatSync(dbPath).size).toBe(0);
    expect(lstatSync(dbPath).ino).toBe(inode);
    expect(readdirSync(curationDir)).toEqual([DB]);
  });

  it.each(['-wal', '-shm', '-journal'])('refuses a leftover %s file and creates no store', suffix => {
    const { project, curationDir, dbPath } = fresh();
    mkdirSync(curationDir, { mode: 0o700 });
    writeFileSync(`${dbPath}${suffix}`, 'x', { mode: 0o600 });

    expect(createStore(project, options)).toMatchObject({ ok: false, error: { code: 'CURATION_STORE_FOREIGN' } });
    expect(existsSync(dbPath)).toBe(false);
  });

  it('reports an existing store when a concurrent creator makes the database after the first database read', () => {
    const { project, curationDir, dbPath } = fresh();
    mkdirSync(curationDir, { mode: 0o700 });
    // The other creator adds the database and its journal while this call guards the journal path.
    const racing = {
      guardPath: (...args: Parameters<typeof archive.guardPath>): Result<void> => {
        if (args[1].endsWith('-journal') && !existsSync(dbPath)) {
          writeFileSync(dbPath, '', { mode: 0o600 });
          writeFileSync(`${dbPath}-journal`, 'x', { mode: 0o600 });
        }
        return archive.guardPath(...args);
      },
    };

    expect(createStore(project, { deadline: deadline(), archive: racing }))
      .toMatchObject({ ok: false, error: { code: 'CURATION_STORE_EXISTS' } });
    expect(lstatSync(dbPath).size).toBe(0);
  });

  it('reads the database path once more, and only once, when a sidecar exists and no database does', () => {
    const { project, curationDir, dbPath } = fresh();
    mkdirSync(curationDir, { mode: 0o700 });
    writeFileSync(`${dbPath}-journal`, 'x', { mode: 0o600 });
    const databaseReads: string[] = [];
    const recording = {
      guardPath: (...args: Parameters<typeof archive.guardPath>) => {
        if (args[1].endsWith(DB)) databaseReads.push(args[1]);
        return archive.guardPath(...args);
      },
    };

    expect(createStore(project, { deadline: deadline(), archive: recording }))
      .toMatchObject({ ok: false, error: { code: 'CURATION_STORE_FOREIGN' } });
    expect(databaseReads).toHaveLength(2);
    expect(existsSync(dbPath)).toBe(false);
  });

  it('guards the project, the curation directory, then the database and each sidecar, in that order', () => {
    const { project, curationDir } = fresh();
    mkdirSync(curationDir, { mode: 0o700 });
    const calls: string[] = [];
    const recording = {
      guardPath: (...args: Parameters<typeof archive.guardPath>) => {
        calls.push(`${args[1]}:${args[2]}`);
        return archive.guardPath(...args);
      },
    };
    closeStore(unwrapStore(createStore(project, { deadline: deadline(), archive: recording })));
    const base = join(NAMES.dataDir, NAMES.curationDir);
    expect(calls).toEqual([
      `${base}:write`, `${base}/${DB}:write`, `${base}/${DB}-wal:write`, `${base}/${DB}-shm:write`,
      `${base}/${DB}-journal:write`,
    ]);
  });

  it('creates nothing when a guard refuses a sidecar path', () => {
    const { project, curationDir, dbPath } = fresh();
    mkdirSync(curationDir, { mode: 0o700 });
    const refusing = {
      guardPath: (...args: Parameters<typeof archive.guardPath>): Result<void> =>
        args[1].endsWith('-shm') ? err('UNTRUSTED_FILE') : archive.guardPath(...args),
    };

    expect(createStore(project, { deadline: deadline(), archive: refusing }))
      .toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(existsSync(dbPath)).toBe(false);
  });

  it('refuses a linked curation directory and writes nothing through it', () => {
    const { project, root, curationDir } = fresh();
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere, { mode: 0o700 });
    symlinkSync(elsewhere, curationDir);

    expect(createStore(project, options)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it('refuses a curation directory with the wrong mode', () => {
    const { project, curationDir } = fresh();
    mkdirSync(curationDir, { mode: 0o700 });
    chmodSync(curationDir, 0o755);

    expect(createStore(project, options)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(readdirSync(curationDir)).toEqual([]);
  });
});

describe('isPrivateStat', () => {
  type FakeStat = Parameters<typeof isPrivateStat>[0];
  const uid = 501;
  const stat = (over: Partial<{ uid: bigint; mode: bigint; nlink: bigint; file: boolean; dir: boolean }> = {}): FakeStat => {
    const { uid: owner = BigInt(uid), mode = 0o100600n, nlink = 1n, file = true, dir = false } = over;
    return { uid: owner, mode, nlink, isFile: () => file, isDirectory: () => dir };
  };

  it('accepts an owned regular file with mode 0600 and one link', () => {
    expect(isPrivateStat(stat(), uid, 'file')).toBe(true);
  });

  it('accepts an owned directory with mode 0700', () => {
    expect(isPrivateStat(stat({ mode: 0o40700n, file: false, dir: true }), uid, 'directory')).toBe(true);
  });

  it.each([
    ['a foreign owner', stat({ uid: 0n })],
    ['a group-readable mode', stat({ mode: 0o100640n })],
    ['a second hard link', stat({ nlink: 2n })],
    ['a symbolic link', stat({ file: false })],
    ['a directory', stat({ file: false, dir: true, mode: 0o40600n })],
  ])('refuses a file with %s', (_name, value) => {
    expect(isPrivateStat(value, uid, 'file')).toBe(false);
  });

  it('refuses a directory with a foreign owner or an open mode', () => {
    expect(isPrivateStat(stat({ uid: 0n, mode: 0o40700n, file: false, dir: true }), uid, 'directory')).toBe(false);
    expect(isPrivateStat(stat({ mode: 0o40755n, file: false, dir: true }), uid, 'directory')).toBe(false);
  });
});

function entries(dir: string): string {
  return JSON.stringify(readdirSync(dir).sort().map(name => {
    const stat = lstatSync(join(dir, name));
    return [name, stat.size, stat.mtimeMs, stat.ino];
  }));
}

function snapshot(dir: string): { readonly files: string; readonly dirTime: number; readonly bytes: string } {
  return {
    files: entries(dir),
    dirTime: lstatSync(dir).mtimeMs,
    bytes: existsSync(join(dir, DB)) ? sha(join(dir, DB)) : '',
  };
}

function storeWith(prepare: (dbPath: string, curationDir: string, root: string) => void): ReturnType<typeof fresh> {
  const env = fresh();
  closeStore(unwrapStore(createStore(env.project, options)));
  prepare(env.dbPath, env.curationDir, env.root);
  return env;
}

function raw(dbPath: string, sql: string): void {
  const db = new DatabaseSync(dbPath);
  try { db.exec(sql); } finally { db.close(); }
}

const SESSION = '00000000-0000-4000-8000-000000000001';
const OLD_ITEM = 'lantern-lesson-123456';
const NOW = 1_800_000_000_000;
const migrationOptions = { ...options, now: () => NOW };

function legacy(): ReturnType<typeof fresh> {
  const env = fresh();
  makeFormat1(env.curationDir, env.project.projectId, 7);
  return env;
}

const schemaOf = (db: DatabaseSync) => db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name').all();

function seedLegacy(dbPath: string): void {
  raw(dbPath, `INSERT INTO items (id, type, state, title, line, body, why, pinned, created_ms, updated_ms) VALUES
    ('${OLD_ITEM}', 'lesson', 'active', 't', 'l', 'b', 'w', 0, 1, 2),
    ('signal-lesson-123456', 'lesson', 'active', 't', 'l', 'b', 'w', 1, 1, 2),
    ('handle-lesson-123456', 'lesson', 'candidate', 't', 'l', 'b', 'w', 0, 1, 2),
    ('switch-lesson-123456', 'lesson', 'deprecated', 't', 'l', 'b', 'w', 0, 1, 2);
    INSERT INTO history VALUES (4, '${OLD_ITEM}', 1, 'lesson', 'h', 'l', 'b', 'w', 3);
    INSERT INTO graveyard VALUES (9, '${OLD_ITEM}', 'lesson', 'g', 'l', 'b', 'w', 'kept', 4);
    INSERT INTO item_sources VALUES ('${OLD_ITEM}', '${SESSION}', 2, 0);
    INSERT INTO history_sources VALUES (4, '${SESSION}', 3, 1);
    INSERT INTO graveyard_sources VALUES (9, '${SESSION}', 4, 0);
    INSERT INTO signals VALUES ('${OLD_ITEM}', '${SESSION}', 'applied', 2);
    INSERT INTO session_scan VALUES ('${SESSION}', 9, 5, 2, 10);`);
}

function legacyRows(db: DatabaseSync) {
  return ['item_sources', 'history_sources', 'graveyard_sources', 'signals', 'history', 'graveyard'].map(table =>
    db.prepare(`SELECT * FROM ${table}`).all().map(({ replaces: _replaces, ...row }) => row));
}

const userVersion = (db: DatabaseSync) => db.prepare('PRAGMA user_version').get()?.user_version;
const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;

type LegacyTable = { readonly name: string; readonly columns: readonly string[] };

function legacyTables(db: DatabaseSync): readonly LegacyTable[] {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all();
  return tables.map(({ name }) => {
    if (typeof name !== 'string') throw new Error('Missing format 1 table name');
    const columns = db.prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid').all(name).map(column => {
      if (typeof column.name !== 'string') throw new Error('Missing format 1 column name');
      return column.name;
    });
    return { name, columns };
  });
}

function oldRowsDigest(db: DatabaseSync, tables: readonly LegacyTable[]): string {
  const digest = createHash('sha256');
  const upgraded = userVersion(db) === 2;
  for (const { name, columns } of tables) {
    const names = columns.map(identifier).join(', ');
    const select = columns.map(column => upgraded && name === 'identity' && column === 'revision'
      ? 'store_revision AS revision' : identifier(column)).join(', ');
    digest.update(name).update('\n');
    const query = `SELECT ${select} FROM ${identifier(name)} ORDER BY ${names}`;
    for (const row of db.prepare(query).iterate()) digest.update(JSON.stringify(row)).update('\n');
  }
  return digest.digest('hex');
}

function upgradeAndReadIndex(env: ReturnType<typeof fresh>) {
  const opened = openStore(env.project, migrationOptions);
  expect(opened.ok).toBe(true);
  const store = unwrapStore(opened);
  try {
    expect(refreshIndexFile(store, { archive }, migrationOptions.deadline)).toEqual(ok('written'));
  } finally {
    expect(closeStore(store)).toEqual(ok(undefined));
  }
  const index = value(parseIndexFile(readFileSync(join(env.curationDir, INDEX_FILE))));
  expect(index.v).toBe(3);
  return index.v === 1 ? [] : index.items.map(item => item.id).sort();
}

async function expectLegacyReads(env: ReturnType<typeof fresh>, version: 1 | 2): Promise<void> {
  const before = snapshot(env.curationDir);
  const context = { cwd: env.root };
  for (const [args, text] of [
    [['status'], 'curation: enabled, generation 1, revision 3'],
    [['list'], 'Check the compass.'],
    [['show', 'lantern-abc123def456'], 'Carry a paper trail map.'],
  ] as const) {
    expect(await runCommand(args, context)).toMatchObject({ exitCode: 0, stdout: [expect.stringContaining(text)] });
  }
  expect(rawRead(env.dbPath, userVersion)).toBe(version);
  expect(snapshot(env.curationDir)).toEqual(before);
}

function fillLegacyLimits(dbPath: string): void {
  const legacyActive = 3 * MAX_ACTIVE_PER_TYPE;
  raw(dbPath, `BEGIN;
    CREATE TEMP TABLE numbers (n INTEGER PRIMARY KEY);
    INSERT INTO numbers WITH RECURSIVE series(n) AS (
      VALUES (1) UNION ALL SELECT n + 1 FROM series WHERE n < ${MAX_SNAPSHOT_ITEMS}
    ) SELECT n FROM series;
    INSERT INTO items (id, type, state, title, line, body, why, created_ms, updated_ms)
      SELECT printf('note%03d-abc123def456', n),
        CASE n % 3 WHEN 0 THEN 'lesson' WHEN 1 THEN 'pitfall' ELSE 'decision' END,
        CASE WHEN n <= ${legacyActive} THEN 'active' WHEN n <= ${legacyActive + MAX_CANDIDATES} THEN 'candidate' ELSE 'retired' END,
        'Box', 'Use a small box.', 'On a shelf.', 'Save space.', 1, 2 FROM numbers;
    INSERT INTO history (item_id, version, type, title, line, body, why, saved_ms)
      SELECT id, n, type, title, line, body, why, n FROM items CROSS JOIN numbers WHERE n <= ${MAX_HISTORY_VERSIONS};
    INSERT INTO graveyard (item_id, type, title, line, body, why, removed_ms)
      SELECT printf('grave%03d-abc123def456', n), 'lesson', 'Box', 'Use a small box.', 'On a shelf.', 'Save space.', n
        FROM numbers WHERE n <= ${MAX_GRAVEYARD_ROWS};
    INSERT INTO item_sources SELECT id, printf('00000000-0000-4000-8000-%012d', n), 1, n % 2
      FROM items CROSS JOIN numbers WHERE n <= ${MAX_SOURCE_SESSIONS};
    INSERT INTO history_sources SELECT history.id, session_id, seq, gone
      FROM history JOIN item_sources USING (item_id);
    INSERT INTO graveyard_sources SELECT id, printf('00000000-0000-4000-8000-%012d', n), 1, n % 2
      FROM graveyard CROSS JOIN numbers WHERE n <= ${MAX_SOURCE_SESSIONS};
    COMMIT;`);
}

function countLegacyNotesAndLinks(db: DatabaseSync) {
  return db.prepare(`SELECT
    (SELECT count(*) FROM items) AS items, (SELECT count(*) FROM history) AS history,
    (SELECT count(*) FROM graveyard) AS graves, (SELECT count(*) FROM item_sources) AS itemLinks,
    (SELECT count(*) FROM history_sources) AS historyLinks, (SELECT count(*) FROM graveyard_sources) AS graveLinks`).get();
}

describe('format 1 upgrade', () => {
  it.each([
    { mode: 'now managed', record: JSON.stringify({ ...JSON.parse(projectBytes()), managed: true }), code: 'UPGRADE_MANAGED' },
    { mode: 'unreadable', record: '{', code: 'NOT_ACTIVE' },
  ] as const)('does not upgrade when the project record is $mode', ({ record, code }) => {
    const { project, dbPath } = legacy();
    const now = () => {
      writeFileSync(join(project.storeDir, NAMES.project), record);
      return NOW;
    };

    const result = openStore(project, { ...migrationOptions, env: {}, now });
    if (result.ok) closeStore(result.value);

    expect.soft(result).toEqual(err(code));
    expect(rawRead(dbPath, userVersion)).toBe(1);
  });

  it('preserves every row from 0.3.1 and writes all active notes to the next index', async () => {
    const env = fresh();
    mkdirSync(env.curationDir, { mode: 0o700 });
    writeFileSync(env.dbPath, '', { mode: 0o600, flag: 'wx' });
    raw(env.dbPath, readFileSync(new URL('./fixtures/store-0.3.1.sql', import.meta.url), 'utf8'));
    const tables = rawRead(env.dbPath, legacyTables);
    const before = rawRead(env.dbPath, db => oldRowsDigest(db, tables));

    await expectLegacyReads(env, 1);
    expect(upgradeAndReadIndex(env)).toEqual(['compass-abc123def456', 'lantern-abc123def456']);
    await expectLegacyReads(env, 2);

    expect(rawRead(env.dbPath, db => oldRowsDigest(db, tables))).toBe(before);
    expect(rawRead(env.dbPath, db => db.prepare('SELECT review_clock_ms = last_review_ms AS kept FROM budgets').get()))
      .toEqual({ kept: 1 });
  });

  it('keeps the shortest and longest valid item IDs in the upgraded index', () => {
    const env = legacy();
    const ids = ['a-abc123def456', `${'z'.repeat(64)}-abc123def456`];
    raw(env.dbPath, `INSERT INTO items (id, type, state, title, line, body, why, created_ms, updated_ms)
      VALUES ('${ids[0]}', 'lesson', 'active', 'Short ID', 'Use a short label.', 'A small box.', 'It fits.', 1, 2),
        ('${ids[1]}', 'lesson', 'active', 'Long ID', 'Use a long label.', 'A large box.', 'It stays clear.', 1, 2)`);

    expect(upgradeAndReadIndex(env)).toEqual(ids);
    expect(rawRead(env.dbPath, userVersion)).toBe(2);
  });

  it('upgrades at the format 1 limits for items, history, graves and links', () => {
    const env = legacy();
    fillLegacyLimits(env.dbPath);
    const tables = rawRead(env.dbPath, legacyTables);
    const before = rawRead(env.dbPath, db => oldRowsDigest(db, tables));

    const opened = openStore(env.project, migrationOptions);
    expect(opened.ok).toBe(true);
    closeStore(unwrapStore(opened));

    const history = MAX_SNAPSHOT_ITEMS * MAX_HISTORY_VERSIONS;
    expect(rawRead(env.dbPath, countLegacyNotesAndLinks)).toEqual({
      items: MAX_SNAPSHOT_ITEMS, history, graves: MAX_GRAVEYARD_ROWS, itemLinks: MAX_SNAPSHOT_ITEMS * MAX_SOURCE_SESSIONS,
      historyLinks: history * MAX_SOURCE_SESSIONS, graveLinks: MAX_GRAVEYARD_ROWS * MAX_SOURCE_SESSIONS,
    });
    expect(rawRead(env.dbPath, db => oldRowsDigest(db, tables))).toBe(before);
    expect(rawRead(env.dbPath, userVersion)).toBe(2);
  });

  it('upgrades with the exact new schema and preserves old rows and source links', () => {
    const env = legacy();
    seedLegacy(env.dbPath);
    const before = rawRead(env.dbPath, legacyRows);
    const newStore = storeWith(() => undefined);
    const upgraded = openStore(env.project, migrationOptions);
    expect(upgraded.ok).toBe(true);
    closeStore(unwrapStore(upgraded));

    expect(readdirSync(env.curationDir)).toEqual([DB]);
    rawRead(env.dbPath, db => {
      expect(schemaOf(db)).toEqual(rawRead(newStore.dbPath, schemaOf));
      expect(legacyRows(db)).toEqual(before);
      expect(db.prepare('SELECT id, look, replaces FROM items ORDER BY id').all()).toEqual([
        { id: 'handle-lesson-123456', look: 'none', replaces: null },
        { id: OLD_ITEM, look: 'ready', replaces: null },
        { id: 'signal-lesson-123456', look: 'kept', replaces: null },
        { id: 'switch-lesson-123456', look: 'none', replaces: null },
      ]);
      expect(db.prepare('SELECT chars, oldest_ms FROM session_scan').get()).toEqual({ chars: 0, oldest_ms: 10 });
      expect(db.prepare('SELECT side_runs, review_clock_ms, review_new FROM budgets').get())
        .toEqual({ side_runs: 0, review_clock_ms: NOW, review_new: 0 });
      expect(db.prepare('SELECT count(*) AS n FROM attempts').get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT type FROM pragma_table_info('attempts') WHERE name = 'ranges'").get()).toEqual({ type: 'TEXT' });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });
  });

  it.each([null, 20])('does not start a review clock for an empty old store with last review %s', lastReview => {
    const env = legacy();
    raw(env.dbPath, 'UPDATE budgets SET maintenance_ms = 10');
    if (lastReview !== null) raw(env.dbPath, 'UPDATE budgets SET last_review_ms = 20');
    const upgraded = openStore(env.project, migrationOptions);
    expect(upgraded.ok).toBe(true);
    closeStore(unwrapStore(upgraded));
    expect(rawRead(env.dbPath, db => db.prepare('SELECT review_clock_ms, last_review_ms FROM budgets').get()))
      .toEqual({ review_clock_ms: null, last_review_ms: lastReview });
  });

  it('opens a format 1 store read-only and changes no file', () => {
    const env = legacy();
    const before = snapshot(env.curationDir);
    const opened = openStoreReadOnly(env.project, options);
    expect(opened.ok).toBe(true);
    closeStore(unwrapStore(opened));
    expect(snapshot(env.curationDir)).toEqual(before);
  });

  it('waits for an old reader and leaves the original bytes when the lock is busy', () => {
    const env = legacy();
    const old = new DatabaseSync(env.dbPath);
    const before = snapshot(env.curationDir);
    try {
      old.exec('BEGIN; SELECT project FROM identity');
      expect(openStore(env.project, { deadline: remaining(0) })).toEqual(err('LOCK_BUSY'));
      expect(snapshot(env.curationDir)).toEqual(before);
    } finally {
      old.close();
    }
  });

  it('refuses a live old claim, then upgrades when the same lease expires', () => {
    const env = legacy();
    const old = new DatabaseSync(env.dbPath);
    try {
      old.prepare('INSERT INTO claims VALUES (1, ?, 1, 42, ?, ?, 7)').run('old-worker-token', NOW, NOW);
      const before = snapshot(env.curationDir);
      expect(openStore(env.project, migrationOptions)).toEqual(curationErr('CURATION_CLAIM_HELD'));
      expect(snapshot(env.curationDir)).toEqual(before);
      const upgraded = openStore(env.project, { ...options, now: () => NOW + 900_000 });
      expect(upgraded.ok).toBe(true);
      closeStore(unwrapStore(upgraded));
    } finally {
      old.close();
    }
  });

  it('refuses a stale format 1 writer at its identity check and preserves the note', () => {
    const env = legacy();
    seedLegacy(env.dbPath);
    const old = new DatabaseSync(env.dbPath);
    try {
      expect(old.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
      const opened = openStore(env.project, migrationOptions);
      expect(opened.ok).toBe(true);
      closeStore(unwrapStore(opened));
      expect(old.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 });
      old.exec('BEGIN IMMEDIATE');
      expect(() => old.prepare('SELECT project, enabled, generation, revision, debt FROM identity WHERE id = 1').get())
        .toThrow(/no such column/);
      old.exec('ROLLBACK');
      expect(old.prepare('SELECT look FROM items WHERE id = ?').get(OLD_ITEM)).toEqual({ look: 'ready' });
    } finally {
      old.close();
    }
  });

  it('rolls back when the check finds a broken source link', () => {
    const env = legacy();
    raw(env.dbPath, `PRAGMA foreign_keys = OFF; INSERT INTO history_sources VALUES (999, '${SESSION}', 0, 0)`);
    const before = sha(env.dbPath);
    expect(openStore(env.project, migrationOptions)).toEqual(curationErr('CURATION_STORE_FOREIGN'));
    expect(sha(env.dbPath)).toBe(before);
    expect(readdirSync(env.curationDir)).toEqual([DB]);
  });

  it('refuses a format 1 store with an extra schema object without a write', () => {
    const env = legacy();
    raw(env.dbPath, 'CREATE TABLE extra (x)');
    const before = snapshot(env.curationDir);
    expect(openStore(env.project, migrationOptions)).toEqual(curationErr('CURATION_STORE_FOREIGN'));
    expect(snapshot(env.curationDir)).toEqual(before);
  });
});

const JOURNAL_MAGIC = [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7];

describe.each([['openStore', openStore, 'write'], ['openStoreReadOnly', openStoreReadOnly, 'read']] as const)(
  '%s',
  (_name, open, mode) => {
    it('opens a verified store of the project without changing any file', () => {
      const { project, curationDir } = storeWith(() => undefined);
      const before = snapshot(curationDir);

      const store = unwrapStore(open(project, options));
      expect(store.mode).toBe(mode);
      expect(store.project).toBe(project);
      expect(closeStore(store)).toEqual(ok(undefined));
      expect(snapshot(curationDir)).toEqual(before);
    });

    it('reports a missing curation directory or database as absent and creates nothing', () => {
      const { project, root, curationDir } = fresh();
      expect(open(project, options)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      expect(existsSync(curationDir)).toBe(false);
      mkdirSync(curationDir, { mode: 0o700 });
      expect(open(project, options)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      expect(readdirSync(curationDir)).toEqual([]);
      expect(existsSync(join(root, NAMES.dataDir, 'curation', DB))).toBe(false);
    });

    describe('path guards refuse before SQLite opens a file', () => {
      it('refuses a linked database even when the target is a valid store', () => {
        const { project, curationDir, dbPath } = storeWith((db, dir) => {
          renameSync(db, join(dir, 'real.db'));
          symlinkSync(join(dir, 'real.db'), db);
        });
        const before = snapshot(curationDir);
        expect(open(project, options)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
        expect(snapshot(curationDir)).toEqual(before);
        expect(lstatSync(dbPath).isSymbolicLink()).toBe(true);
      });

      it('refuses a database with a second hard link', () => {
        const { project, curationDir } = storeWith((db, dir) => linkSync(db, join(dir, 'other.db')));
        const before = snapshot(curationDir);
        expect(open(project, options)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
        expect(snapshot(curationDir)).toEqual(before);
      });

      it('refuses a database with the wrong mode', () => {
        const { project, curationDir } = storeWith(db => chmodSync(db, 0o644));
        const before = snapshot(curationDir);
        expect(open(project, options)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
        expect(snapshot(curationDir)).toEqual(before);
      });

      it('refuses a curation directory with the wrong mode', () => {
        const { project } = storeWith((_db, dir) => chmodSync(dir, 0o750));
        expect(open(project, options)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
      });

      it.each(['-wal', '-shm', '-journal'])('refuses a linked %s path', suffix => {
        const { project, curationDir } = storeWith((db, dir) => {
          writeFileSync(join(dir, 'target'), 'x', { mode: 0o600 });
          symlinkSync(join(dir, 'target'), `${db}${suffix}`);
        });
        const before = snapshot(curationDir);
        expect(open(project, options)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
        expect(snapshot(curationDir)).toEqual(before);
      });

      it.each(['-wal', '-shm', '-journal'])('refuses a %s file with the wrong mode', suffix => {
        const { project, curationDir } = storeWith(db => {
          writeFileSync(`${db}${suffix}`, 'x', { mode: 0o600 });
          chmodSync(`${db}${suffix}`, 0o644);
        });
        const before = snapshot(curationDir);
        expect(open(project, options)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
        expect(snapshot(curationDir)).toEqual(before);
      });

      it('runs the guards in order and stops at the first refusal', () => {
        const { project } = storeWith(() => undefined);
        const calls: string[] = [];
        const scripted = {
          guardPath: (...args: Parameters<typeof archive.guardPath>): Result<void> => {
            calls.push(args[1]);
            return args[1].endsWith('-wal') ? err('UNTRUSTED_FILE') : ok(undefined);
          },
        };
        expect(open(project, { deadline: deadline(), archive: scripted }))
          .toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
        const base = join(NAMES.dataDir, NAMES.curationDir);
        expect(calls).toEqual([base, `${base}/${DB}`, `${base}/${DB}-wal`]);
      });
    });

    describe('a foreign or unknown store is refused with its bytes unchanged', () => {
      const refused = (prepare: (dbPath: string, dir: string) => void, code = 'CURATION_STORE_FOREIGN') => {
        const { project, curationDir } = storeWith((db, dir) => prepare(db, dir));
        const before = snapshot(curationDir);
        expect(open(project, options)).toMatchObject({ ok: false, error: { code } });
        expect(snapshot(curationDir)).toEqual(before);
      };

      it('refuses an extra table', () => refused(db => raw(db, 'CREATE TABLE extra (x)')));
      it('refuses an extra index', () => refused(db => raw(db, 'CREATE INDEX extra_idx ON config (value)')));
      it('refuses a view', () => refused(db => raw(db, 'CREATE VIEW extra_view AS SELECT 1 AS one')));
      it('refuses a trigger', () => refused(db => raw(db, `CREATE TRIGGER extra_trigger AFTER INSERT ON config
        BEGIN SELECT 1; END`)));
      it('refuses a changed table definition', () => refused(db => raw(db, 'ALTER TABLE config ADD COLUMN extra TEXT')));
      it('refuses a wrong schema version', () => refused(db => raw(db, 'PRAGMA user_version = 3')));
      it('refuses a wrong application id', () => refused(db => raw(db, 'PRAGMA application_id = 7')));
      it('refuses an empty file and never adopts it', () => refused((db, dir) => {
        rmSync(db);
        writeFileSync(join(dir, DB), '', { mode: 0o600 });
      }));
      it('refuses a file that is not a database', () => refused((db, dir) => {
        rmSync(db);
        writeFileSync(join(dir, DB), Buffer.alloc(200, 7), { mode: 0o600 });
      }));

      it('refuses a store of the same schema that belongs to another project', () => {
        const { project: other } = fresh(OTHER_ID);
        const { dbPath } = storeWith(() => undefined);
        const target = join(other.root, NAMES.dataDir, NAMES.curationDir);
        mkdirSync(target, { mode: 0o700 });
        copyFileSync(dbPath, join(target, DB));
        chmodSync(join(target, DB), 0o600);
        const before = snapshot(target);
        expect(open(other, options)).toMatchObject({ ok: false, error: { code: 'CURATION_STORE_FOREIGN' } });
        expect(snapshot(target)).toEqual(before);
      });

      it('refuses a budgets table without the review columns (TP-172)', () => {
        const { project, curationDir } = fresh();
        mkdirSync(curationDir, { mode: 0o700 });
        const legacy = SCHEMA_1.replace(/\n {2}last_review_ms[^\n]*/, '').replace(/,\n {2}review_due[^\n]*/, '');
        expect(legacy).not.toBe(SCHEMA_1);
        const dbPath = join(curationDir, DB);
        writeFileSync(dbPath, '', { mode: 0o600 });
        raw(dbPath, `${legacy};
          INSERT INTO identity (id, project, enabled, generation, revision) VALUES (1, '${project.projectId}', 1, 1, 0);
          PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = 1`);
        const before = snapshot(curationDir);
        expect(open(project, options)).toMatchObject({ ok: false, error: { code: 'CURATION_STORE_FOREIGN' } });
        expect(snapshot(curationDir)).toEqual(before);
      });

      it('refuses a store in write-ahead mode without creating -wal or -shm files', () => {
        const { project, curationDir } = storeWith(db => raw(db, 'PRAGMA journal_mode = wal'));
        const before = snapshot(curationDir);
        expect(readdirSync(curationDir)).toEqual([DB]);
        expect(open(project, options)).toMatchObject({ ok: false, error: { code: 'CURATION_STORE_FOREIGN' } });
        expect(snapshot(curationDir)).toEqual(before);
        expect(readdirSync(curationDir)).toEqual([DB]);
      });

      it.each(['-wal', '-shm'])('refuses an existing %s file, which is foreign in rollback mode', suffix => {
        const { project, curationDir } = storeWith(db => writeFileSync(`${db}${suffix}`, '', { mode: 0o600 }));
        const before = snapshot(curationDir);
        expect(open(project, options)).toMatchObject({ ok: false, error: { code: 'CURATION_STORE_FOREIGN' } });
        expect(snapshot(curationDir)).toEqual(before);
      });
    });

    it('refuses a hot rollback journal and changes nothing', () => {
      const { project, curationDir, dbPath } = storeWith(db => {
        writeFileSync(`${db}-journal`, Buffer.concat([Buffer.from(JOURNAL_MAGIC), Buffer.alloc(504)]), { mode: 0o600 });
      });
      const before = snapshot(curationDir);
      const journal = readFileSync(`${dbPath}-journal`);

      expect(open(project, options)).toMatchObject({ ok: false, error: { code: 'CURATION_STORE_JOURNAL' } });
      expect(snapshot(curationDir)).toEqual(before);
      expect(readFileSync(`${dbPath}-journal`).equals(journal)).toBe(true);
    });
  },
);

describe('openStoreReadOnly', () => {
  it('makes no change: no new file and no changed byte or modification time (TP-5)', () => {
    const { project, curationDir, dbPath } = storeWith(() => undefined);
    const dirStat = lstatSync(curationDir);
    const dbStat = lstatSync(dbPath);
    const before = snapshot(curationDir);

    closeStore(unwrapStore(openStoreReadOnly(project, options)));

    expect(snapshot(curationDir)).toEqual(before);
    expect(lstatSync(curationDir).mtimeMs).toBe(dirStat.mtimeMs);
    expect(lstatSync(dbPath).mtimeMs).toBe(dbStat.mtimeMs);
    expect(lstatSync(dbPath).ctimeMs).toBe(dbStat.ctimeMs);
    expect(readdirSync(curationDir)).toEqual([DB]);
  });
});

describe('newFileMatches', () => {
  it('accepts only the one new open file that is the inspected file', () => {
    const { curationDir } = fresh();
    mkdirSync(curationDir, { mode: 0o700 });
    const target = join(curationDir, 'a');
    const other = join(curationDir, 'b');
    writeFileSync(target, 'a');
    writeFileSync(other, 'b');
    const before = openFileIdentities();
    if (!before.ok) throw new Error('descriptor list');
    const fd = openSync(target, 'r');
    try {
      expect(newFileMatches(before.value, lstatSync(target, { bigint: true }))).toEqual(ok(undefined));
      expect(newFileMatches(before.value, lstatSync(other, { bigint: true })))
        .toMatchObject({ ok: false, error: { code: 'NOT_ACTIVE' } });
    } finally {
      closeSync(fd);
    }
    expect(newFileMatches(before.value, lstatSync(target, { bigint: true })))
      .toMatchObject({ ok: false, error: { code: 'NOT_ACTIVE' } });
  });
});

describe('deadlineIn', () => {
  it('counts down to zero and never goes negative', () => {
    let now = 1_000;
    const limit = deadlineIn(50, () => now);
    expect(limit.remainingMs()).toBe(50);
    now = 1_030;
    expect(limit.remainingMs()).toBe(20);
    now = 5_000;
    expect(limit.remainingMs()).toBe(0);
  });

  it('treats an invalid duration as expired', () => {
    expect(deadlineIn(Number.NaN, () => 10).remainingMs()).toBe(0);
    expect(deadlineIn(-5, () => 10).remainingMs()).toBe(0);
  });
});

function value<T>(result: ShellResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

function writeTx<T>(store: Store, run: (tx: WriteTx) => ShellResult<T>, limit = options.deadline): ShellResult<T> {
  return withTx(store, { mode: 'write', deadline: limit }, run);
}

function readTx<T>(store: Store, run: (tx: ReadTx) => ShellResult<T>, limit = options.deadline): ShellResult<T> {
  return withTx(store, { mode: 'read', deadline: limit }, run);
}

function revisionOf(store: Store): unknown {
  return value(readTx(store, tx => ok(tx.get('SELECT store_revision AS revision FROM identity')?.revision)));
}

function openWriter(env: ReturnType<typeof fresh>): Store {
  return unwrapStore(openStore(env.project, options));
}

describe('connection settings', () => {
  it.each([
    ['a new store', (env: ReturnType<typeof fresh>) => unwrapStore(createStore(env.project, options))],
    ['a reopened store', (env: ReturnType<typeof fresh>) => {
      closeStore(unwrapStore(createStore(env.project, options)));
      return openWriter(env);
    }],
    ['a read-only store', (env: ReturnType<typeof fresh>) => {
      closeStore(unwrapStore(createStore(env.project, options)));
      return unwrapStore(openStoreReadOnly(env.project, options));
    }],
  ])('applies the rollback journal and the safety pragmas on %s (TP-1)', (_name, make) => {
    const store = make(fresh());
    const pragmas = value(readTx(store, tx => ok({
      journal: tx.get('PRAGMA journal_mode')?.journal_mode,
      synchronous: tx.get('PRAGMA synchronous')?.synchronous,
      foreignKeys: tx.get('PRAGMA foreign_keys')?.foreign_keys,
      secureDelete: tx.get('PRAGMA secure_delete')?.secure_delete,
      tempStore: tx.get('PRAGMA temp_store')?.temp_store,
      trustedSchema: tx.get('PRAGMA trusted_schema')?.trusted_schema,
    })));
    closeStore(store);
    expect(pragmas).toEqual({
      journal: JOURNAL_MODE, synchronous: 2, foreignKeys: 1, secureDelete: 1, tempStore: 2, trustedSchema: 0,
    });
  });
});

describe('withTx', () => {
  it('commits a write, raises the store revision once and keeps the data', () => {
    const env = fresh();
    const store = unwrapStore(createStore(env.project, options));
    expect(revisionOf(store)).toBe(0);

    value(writeTx(store, tx => {
      tx.run(`INSERT INTO config (key, value) VALUES ('a', '1')`);
      tx.run(`INSERT INTO config (key, value) VALUES ('b', '2')`);
      return ok(undefined);
    }));

    expect(revisionOf(store)).toBe(1);
    closeStore(store);
    const reopened = openWriter(env);
    expect(value(readTx(reopened, tx => ok(tx.all('SELECT key FROM config ORDER BY key'))))).toEqual([{ key: 'a' }, { key: 'b' }]);
    closeStore(reopened);
  });

  it('leaves the revision alone when a write transaction changes nothing', () => {
    const store = unwrapStore(createStore(fresh().project, options));
    value(writeTx(store, tx => ok(tx.get('SELECT 1 AS one'))));
    expect(revisionOf(store)).toBe(0);
    closeStore(store);
  });

  it('commits a write that asks to keep the store revision without raising it', () => {
    const store = unwrapStore(createStore(fresh().project, options));
    value(withTx(store, { mode: 'write', deadline: options.deadline, revision: 'keep' }, tx => {
      tx.run(`INSERT INTO config (key, value) VALUES ('a', '1')`);
      return ok(undefined);
    }));

    expect(revisionOf(store)).toBe(0);
    expect(value(readTx(store, tx => ok(tx.get('SELECT count(*) AS n FROM config'))))).toEqual({ n: 1 });
    value(writeTx(store, tx => ok(tx.run(`INSERT INTO config (key, value) VALUES ('b', '2')`))));
    expect(revisionOf(store)).toBe(1);
    closeStore(store);
  });

  it('rolls back every write when the callback returns a failed result', () => {
    const store = unwrapStore(createStore(fresh().project, options));
    const result = writeTx(store, tx => {
      tx.run(`INSERT INTO config (key, value) VALUES ('a', '1')`);
      tx.run(`INSERT INTO config (key, value) VALUES ('b', '2')`);
      return curationErr('CURATION_LIMIT');
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'CURATION_LIMIT' } });
    expect(value(readTx(store, tx => ok(tx.get('SELECT count(*) AS n FROM config'))))).toEqual({ n: 0 });
    expect(revisionOf(store)).toBe(0);
    closeStore(store);
  });

  it('rolls back and reports a failure when the callback throws', () => {
    const store = unwrapStore(createStore(fresh().project, options));
    const result = writeTx(store, tx => {
      tx.run(`INSERT INTO config (key, value) VALUES ('a', '1')`);
      throw new Error('boom');
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'INTERNAL' } });
    expect(value(readTx(store, tx => ok(tx.get('SELECT count(*) AS n FROM config'))))).toEqual({ n: 0 });
    expect(writeTx(store, () => ok('usable'))).toEqual(ok('usable'));
    closeStore(store);
  });

  it('rolls back and reports a refusal when a statement breaks a constraint', () => {
    const store = unwrapStore(createStore(fresh().project, options));
    const result = writeTx(store, tx => {
      tx.run(`INSERT INTO config (key, value) VALUES ('a', '1')`);
      tx.run(`INSERT INTO items (id, type, state, title, line, body, why, created_ms, updated_ms)
        VALUES ('bad-item-abc123def456', 'nope', 'active', 't', 'l', 'b', 'w', 1, 1)`);
      return ok(undefined);
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'CURATION_SCHEMA' } });
    expect(value(readTx(store, tx => ok(tx.get('SELECT count(*) AS n FROM config'))))).toEqual({ n: 0 });
    closeStore(store);
  });

  it('rolls back and reports a failure when the commit itself fails', () => {
    const store = unwrapStore(createStore(fresh().project, options));
    const result = writeTx(store, tx => {
      // A deferred foreign key violation passes every statement and fails only at COMMIT.
      tx.exec('PRAGMA defer_foreign_keys = ON');
      tx.run(`INSERT INTO config (key, value) VALUES ('a', '1')`);
      tx.run(`INSERT INTO item_sources (item_id, session_id, seq)
        VALUES ('missing-item-abc123def456', '00000000-0000-4000-8000-000000000001', 1)`);
      return ok(undefined);
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'CURATION_SCHEMA' } });
    expect(value(readTx(store, tx => ok(tx.get('SELECT count(*) AS n FROM config'))))).toEqual({ n: 0 });
    expect(revisionOf(store)).toBe(0);
    expect(writeTx(store, tx => {
      tx.run(`INSERT INTO config (key, value) VALUES ('c', '3')`);
      return ok('usable');
    })).toEqual(ok('usable'));
    closeStore(store);
  });

  it('refuses a write through a read transaction', () => {
    const store = unwrapStore(createStore(fresh().project, options));
    const result = readTx(store, tx => ok(tx.get(`INSERT INTO config (key, value) VALUES ('a', '1') RETURNING key`)));

    expect(result.ok).toBe(false);
    expect(value(readTx(store, tx => ok(tx.get('SELECT count(*) AS n FROM config'))))).toEqual({ n: 0 });
    expect(writeTx(store, tx => ok(tx.run(`INSERT INTO config (key, value) VALUES ('a', '1')`).changes))).toEqual(ok(1));
    closeStore(store);
  });

  it('refuses a write transaction on a read-only store and any use of a closed store', () => {
    const env = fresh();
    closeStore(unwrapStore(createStore(env.project, options)));
    const reader = unwrapStore(openStoreReadOnly(env.project, options));
    expect(writeTx(reader, () => ok(undefined))).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    expect(readTx(reader, tx => ok(tx.get('SELECT 1 AS one')))).toEqual(ok({ one: 1 }));
    closeStore(reader);
    expect(readTx(reader, () => ok(undefined))).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
  });

  it('keeps the review fields and the revision together (TP-173)', () => {
    const store = unwrapStore(createStore(fresh().project, options));
    const failed = writeTx(store, tx => {
      tx.run('UPDATE budgets SET review_due = 1, last_review_ms = 42');
      return err('IO_ERROR');
    });
    expect(failed).toMatchObject({ ok: false, error: { code: 'IO_ERROR' } });
    expect(value(readTx(store, tx => ok(tx.get('SELECT last_review_ms, review_due FROM budgets')))))
      .toEqual({ last_review_ms: null, review_due: 0 });
    expect(revisionOf(store)).toBe(0);

    value(writeTx(store, tx => {
      tx.run('UPDATE budgets SET review_due = 1, last_review_ms = 42');
      return ok(undefined);
    }));
    expect(value(readTx(store, tx => ok(tx.get('SELECT last_review_ms, review_due FROM budgets')))))
      .toEqual({ last_review_ms: 42, review_due: 1 });
    expect(revisionOf(store)).toBe(1);
    closeStore(store);
  });

  it('lets a reader run while a writer holds its transaction, and makes a second writer wait', () => {
    const env = fresh();
    closeStore(unwrapStore(createStore(env.project, options)));
    const first = openWriter(env);
    const second = openWriter(env);
    const waits = recordBusyTimeouts();
    const outcome = writeTx(first, tx => {
      tx.run(`INSERT INTO config (key, value) VALUES ('a', '1')`);
      const concurrent = readTx(second, reader => ok(reader.get('SELECT count(*) AS n FROM config')));
      const blockedFrom = waits.length;
      const started = performance.now();
      const blocked = writeTx(second, () => ok(undefined), remaining(120));
      const waited = performance.now() - started;
      const immediateFrom = waits.length;
      const immediate = writeTx(second, () => ok(undefined), remaining(0));
      return ok({
        concurrent, blocked, waited, immediate,
        blockedWaits: waits.slice(blockedFrom, immediateFrom), immediateWaits: waits.slice(immediateFrom),
      });
    });
    const seen = value(outcome);

    expect(seen.concurrent).toEqual(ok({ n: 0 }));
    expect(seen.blocked).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    // The wait is real. The limits are loose: SQLite sums its planned sleeps and reads no clock.
    expect(seen.waited).toBeGreaterThanOrEqual(100);
    expect(seen.waited).toBeLessThan(10_000);
    expect(seen.blockedWaits).toEqual([['BEGIN IMMEDIATE', 120]]);
    expect(seen.immediate).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    expect(seen.immediateWaits).toEqual([['BEGIN IMMEDIATE', 0]]);
    closeStore(first);
    closeStore(second);
  });

  it('keeps the journal private under umask 022 (TP-3)', () => {
    const env = fresh();
    const previous = process.umask(0o022);
    try {
      const store = unwrapStore(createStore(env.project, options));
      const mode = value(writeTx(store, tx => {
        tx.run(`INSERT INTO config (key, value) VALUES ('a', '1')`);
        return ok(lstatSync(`${env.dbPath}-journal`).mode & 0o7777);
      }));
      expect(mode).toBe(0o600);
      expect(process.umask(0o022)).toBe(0o022);
      closeStore(store);
    } finally {
      process.umask(previous);
    }
  });
});

/** A clock that moves 10 ms each time that it is read, so that every deadline check sees less time. */
function tickingDeadline(durationMs: number): StoreDeadline {
  let now = 0;
  return deadlineIn(durationMs, () => (now += 10));
}

describe('the busy timeout of each lock step', () => {
  it.each([
    { left: 120, expected: 120 },
    { left: 0, expected: 0 },
    { left: 1e9, expected: 600_000 },
    { left: Number.POSITIVE_INFINITY, expected: 0 },
    { left: Number.NaN, expected: 0 },
  ])('turns $left ms left into a busy timeout of $expected ms in the open phase and in a write', ({ left, expected }) => {
    const env = fresh();
    closeStore(unwrapStore(createStore(env.project, options)));
    const waits = recordBusyTimeouts();
    const reader = unwrapStore(openStoreReadOnly(env.project, { deadline: remaining(left) }));
    const opened = waits.splice(0);
    const writer = openWriter(env);
    waits.length = 0;
    value(writeTx(writer, () => ok(undefined), remaining(left)));

    expect(opened).toEqual([['PRAGMA trusted_schema = OFF', expected], ['BEGIN', expected], ['COMMIT', expected]]);
    expect(waits).toEqual([['BEGIN IMMEDIATE', expected], ['COMMIT', expected]]);
    closeStore(reader);
    closeStore(writer);
  });

  it.each([
    { spent: 150, expected: 50 },
    { spent: 199, expected: 1 },
    { spent: 500, expected: 0 },
  ])('gives the commit only the time that is left after $spent ms of work', ({ spent, expected }) => {
    const writer = unwrapStore(createStore(fresh().project, options));
    let clock = 0;
    const limit = deadlineIn(200, () => clock);
    const waits = recordBusyTimeouts();
    value(writeTx(writer, tx => {
      tx.run(`INSERT INTO config (key, value) VALUES ('a', '1')`);
      clock += spent;
      return ok(undefined);
    }, limit));

    expect(waits).toEqual([['BEGIN IMMEDIATE', 200], ['COMMIT', expected]]);
    closeStore(writer);
  });

  it('shortens the busy timeout at each lock step of a new store as its deadline runs down', () => {
    const waits = recordBusyTimeouts();
    closeStore(unwrapStore(createStore(fresh().project, { deadline: tickingDeadline(1_000) })));
    const [opened = 0, begun = 0, committed = 0] = waits.map(([, timeout]) => Number(timeout));

    expect(waits.map(([sql]) => sql)).toEqual(['PRAGMA trusted_schema = OFF', 'BEGIN EXCLUSIVE', 'COMMIT']);
    expect(opened).toBeGreaterThan(begun);
    expect(begun).toBeGreaterThan(committed);
    expect(committed).toBeGreaterThan(0);
  });

  it('runs the verify reads in one read transaction on the shared lock', () => {
    const env = fresh();
    closeStore(unwrapStore(createStore(env.project, options)));
    const waits = recordBusyTimeouts();
    closeStore(unwrapStore(openStoreReadOnly(env.project, options)));

    expect(waits.map(([sql]) => sql)).toEqual(['PRAGMA trusted_schema = OFF', 'BEGIN', 'COMMIT']);
  });

  // Each refusal ends the verify transaction, so that no read lock stays on a store that is refused.
  // A refusal by the checks ends with a commit. A failed read, such as the hot journal, ends with a rollback.
  it.each([
    {
      store: 'an extra table', ends: 'COMMIT',
      damage: (dbPath: string) => raw(dbPath, 'CREATE TABLE extra (x)'),
    },
    {
      store: 'the identity of another project', ends: 'COMMIT',
      damage: (dbPath: string) => raw(dbPath, `UPDATE identity SET project = '${OTHER_ID}'`),
    },
    {
      store: 'a hot rollback journal', ends: 'ROLLBACK',
      damage: (dbPath: string) => {
        writeFileSync(`${dbPath}-journal`, Buffer.concat([Buffer.from(JOURNAL_MAGIC), Buffer.alloc(504)]), { mode: 0o600 });
      },
    },
  ])('ends the verify transaction with a $ends when the store has $store', ({ damage, ends }) => {
    const { project } = storeWith(dbPath => damage(dbPath));
    const waits = recordBusyTimeouts();

    expect(openStoreReadOnly(project, options)).toMatchObject({ ok: false });
    expect(waits.map(([sql]) => sql)).toEqual(['PRAGMA trusted_schema = OFF', 'BEGIN', ends]);
  });
});

describe('read-only open beside a running writer', () => {
  it('verifies and reads while a write transaction holds its journal, since that journal is not hot', () => {
    const env = fresh();
    const writer = unwrapStore(createStore(env.project, options));
    const seen = value(writeTx(writer, tx => {
      tx.run(`INSERT INTO config (key, value) VALUES ('a', '1')`);
      const journalExists = existsSync(`${env.dbPath}-journal`);
      const reader = openStoreReadOnly(env.project, options);
      const count = reader.ok ? readTx(reader.value, snapshot => ok(snapshot.get('SELECT count(*) AS n FROM config'))) : reader;
      if (reader.ok) closeStore(reader.value);
      return ok({ journalExists, opened: reader.ok, count });
    }));

    expect(seen).toEqual({ journalExists: true, opened: true, count: ok({ n: 0 }) });
    closeStore(writer);
  });
});

it('refuses the hot journal after an interrupted upgrade and upgrades all rows after recovery', async () => {
  const env = legacy();
  seedLegacy(env.dbPath);
  const tables = rawRead(env.dbPath, legacyTables);
  const rows = rawRead(env.dbPath, db => oldRowsDigest(db, tables));
  const bundle = join(env.root, 'curation-crash-bundle.mjs');
  const built = await build({
    entryPoints: [fileURLToPath(new URL('./fixtures/concurrency-entry.ts', import.meta.url))],
    outfile: bundle, bundle: true, platform: 'node', target: 'node22', format: 'esm', conditions: ['@internal/source', 'types'],
  });
  expect(built.warnings).toEqual([]);
  const before = sha(env.dbPath);
  const child = fileURLToPath(new URL('./fixtures/upgrade-crash-child.mjs', import.meta.url));
  const terminated = spawnSync(process.execPath, ['--no-warnings', child, bundle, env.root], {
    encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
  });
  expect(terminated.error).toBeUndefined();
  expect(terminated.signal, terminated.stderr).toBe('SIGKILL');
  const journal = `${env.dbPath}-journal`;
  expect(readFileSync(journal).subarray(0, JOURNAL_MAGIC.length)).toEqual(Buffer.from(JOURNAL_MAGIC));
  const crashed = snapshot(env.curationDir);
  const journalDigest = sha(journal);

  expect(openStore(env.project, migrationOptions)).toEqual(curationErr('CURATION_STORE_JOURNAL'));
  expect(snapshot(env.curationDir)).toEqual(crashed);
  expect(sha(journal)).toBe(journalDigest);

  // A writable SQLite connection recovers the original store before the next attempt.
  raw(env.dbPath, 'SELECT project FROM identity');
  expect(existsSync(journal)).toBe(false);
  expect(sha(env.dbPath)).toBe(before);
  expect(rawRead(env.dbPath, userVersion)).toBe(1);
  const opened = openStore(env.project, migrationOptions);
  expect(opened.ok).toBe(true);
  closeStore(unwrapStore(opened));
  expect(rawRead(env.dbPath, userVersion)).toBe(2);
  expect(rawRead(env.dbPath, db => oldRowsDigest(db, tables))).toBe(rows);
});
