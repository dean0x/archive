import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { archive } from '../src/shell/ports.js';
import {
  APPLICATION_ID, JOURNAL_MODE, SCHEMA_SQL, SCHEMA_VERSION, closeStore, createStore, openStore,
  openStoreReadOnly,
} from '../src/shell/db.js';
import type { Store, StoreOptions } from '../src/shell/db.js';
import { isPrivateStat, newFileMatches, openFileIdentities } from '../src/shell/fsguard.js';
import { OTHER_ID } from '../../../tests/helpers/archive-project.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import type { TestProject } from './fixtures/env.js';

useHomeTrap();

// A fixed remaining time: the module-level options must not expire during a long run.
const deadline = () => ({ remainingMs: () => 2_000 });
const options: StoreOptions = { deadline: deadline() };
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
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION });
      expect(db.prepare('SELECT project, enabled, generation, revision, debt FROM identity').all()).toEqual([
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
        VALUES ('a-lesson-abc123', 'lesson', 'active', 't', 'l', 'b', 'w', 1, 1)`);
      db.exec(`INSERT INTO item_sources (item_id, session_id, seq) VALUES ('a-lesson-abc123', '${session}', 1)`);
      db.exec(`INSERT INTO history (id, item_id, version, type, title, line, body, why, saved_ms)
        VALUES (1, 'a-lesson-abc123', 1, 'lesson', 't', 'l', 'b', 'w', 1)`);
      db.exec(`INSERT INTO history_sources (history_id, session_id, seq) VALUES (1, '${session}', 1)`);
      db.exec(`INSERT INTO graveyard (id, item_id, type, title, line, body, why, removed_ms)
        VALUES (1, 'a-lesson-abc123', 'lesson', 't', 'l', 'b', 'w', 1)`);
      db.exec(`INSERT INTO graveyard_sources (graveyard_id, session_id, seq) VALUES (1, '${session}', 1)`);
      db.exec(`DELETE FROM items WHERE id = 'a-lesson-abc123'`);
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
      it('refuses a wrong schema version', () => refused(db => raw(db, 'PRAGMA user_version = 2')));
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
        const legacy = SCHEMA_SQL.replace(/\n {2}last_review_ms[^\n]*/, '').replace(/,\n {2}review_due[^\n]*/, '');
        expect(legacy).not.toBe(SCHEMA_SQL);
        const dbPath = join(curationDir, DB);
        writeFileSync(dbPath, '', { mode: 0o600 });
        raw(dbPath, `${legacy};
          INSERT INTO identity (id, project, enabled, generation, revision) VALUES (1, '${project.projectId}', 1, 1, 0);
          PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${SCHEMA_VERSION}`);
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
