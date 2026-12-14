import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { archive } from '../src/shell/ports.js';
import {
  JOURNAL_MODE, SCHEMA_VERSION, closeStore, createStore, deadlineIn,
} from '../src/shell/db.js';
import type { Store, StoreOptions } from '../src/shell/db.js';
import { isPrivateStat } from '../src/shell/fsguard.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import type { TestProject } from './fixtures/env.js';

useHomeTrap();

const deadline = () => deadlineIn(2_000);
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

function fresh(): TestProject & { readonly dbPath: string } {
  const project = createTestProject();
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
