import fs, {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { NAMES, ok } from '@internal/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CurationResult, ShellResult } from '../src/core/errors.js';
import {
  INSTALL_RECORD_NAME, encodeInstallRecord, isInside, isPhysicalPath, parseInstallRecord, parseVersion, pathDirectories,
} from '../src/core/install.js';
import { claimStore, heartbeatClaim } from '../src/shell/claims.js';
import { closeStore, createStore, openStore } from '../src/shell/db.js';
import { disableDevflow } from '../src/shell/devflow-switch.js';
import type { SwitchEnv } from '../src/shell/devflow-switch.js';
import { git } from '../src/shell/git.js';
import { logCurationError } from '../src/shell/errlog.js';
import { install, uninstall, validateExecutable } from '../src/shell/install.js';
import type { InstallDeps } from '../src/shell/install.js';
import { archive } from '../src/shell/ports.js';
import type { StagePort } from '../src/shell/ports.js';
import { failClosedChildren } from '../src/shell/purge.js';
import type { ChildControl } from '../src/shell/purge.js';
import { purgeCuration } from '../src/shell/purge-files.js';
import type { PurgeFilesDeps } from '../src/shell/purge-files.js';
import { OTHER_ID, initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { stoppedClock } from './fixtures/busy.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import type { TestProject } from './fixtures/env.js';

useHomeTrap();
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

const limit = { remainingMs: () => 2_000 };
const T0 = 1_700_000_000_000;
const noStages: StagePort = { cleanup: () => ok(undefined), readText: () => ok([]) };
const SCRIPT = '#!/bin/sh\nexit 0\n';

type Env = TestProject & { readonly dbPath: string; readonly recordPath: string };

function good<T>(result: ShellResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

function codeOf<T>(result: ShellResult<T> | CurationResult<T>): string {
  return result.ok ? 'ok' : result.error.code;
}

function setup(): Env {
  const project = createTestProject();
  return {
    ...project, dbPath: join(project.curationDir, 'curation.db'), recordPath: join(project.root, NAMES.gitDir, INSTALL_RECORD_NAME),
  };
}

/** A folder under the fake home, outside every project, with a `claude` file in it. */
function tool(mode = 0o755, name = 'claude'): { readonly dir: string; readonly path: string } {
  const dir = realpathSync(mkdtempSync(join(homedir(), 'tools-')));
  const path = join(dir, name);
  writeFileSync(path, SCRIPT);
  chmodSync(path, mode);
  return { dir, path };
}

function depsFor(pathValue: string, over: Partial<InstallDeps> = {}): InstallDeps {
  return { archive, stages: noStages, now: () => T0, busyMs: 500, clock: stoppedClock, env: () => ({ PATH: pathValue }), ...over };
}

function switchEnv(over: Partial<SwitchEnv> = {}): SwitchEnv {
  return { archive, stages: noStages, git, now: () => T0, busyMs: 500, clock: stoppedClock, nameSuffix: () => 'testsuffix', ...over };
}

function rows(env: Env, sql: string, ...params: SQLInputValue[]): readonly Record<string, unknown>[] {
  const db = new DatabaseSync(env.dbPath, { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map(row => ({ ...row }));
  } finally {
    db.close();
  }
}

function raw(env: Env, run: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(env.dbPath);
  try {
    run(db);
  } finally {
    db.close();
  }
}

const identityOf = (env: Env): Record<string, unknown> | undefined =>
  rows(env, 'SELECT project, enabled, generation, revision FROM identity')[0];

function recordOf(env: Env): Record<string, unknown> {
  return JSON.parse(readFileSync(env.recordPath, 'utf8')) as Record<string, unknown>;
}

function addItem(env: Env): void {
  raw(env, db => {
    db.prepare(`INSERT INTO items (id, type, state, title, line, body, why, pinned, created_ms, active_since_ms,
      last_used_ms, updated_ms) VALUES (?, 'lesson', 'active', 'Local data', 'Use local data.', 'Body.', 'Why.', 0, ?, ?, NULL, ?)`)
      .run('local-data-abc123', T0, T0, T0);
  });
}

/** Bytes of the files that an install may touch: the database, its folder entries and the record. */
function snapshot(env: Env): Record<string, string | null> {
  const read = (path: string): string | null => (existsSync(path) ? readFileSync(path).toString('base64') : null);
  return {
    db: read(env.dbPath), journal: read(`${env.dbPath}-journal`), record: read(env.recordPath),
    folder: existsSync(env.curationDir) ? 'present' : null,
  };
}

describe('core', () => {
  it('names the install record from the anchor prefix, and the record keeps the path and the identity of the file only', () => {
    expect(INSTALL_RECORD_NAME).toBe(`${NAMES.anchorPrefix}curation-install`);
    const bytes = encodeInstallRecord({ path: '/opt/tool/claude', dev: '16777230', ino: '123456' });
    expect(Object.keys(JSON.parse(new TextDecoder().decode(bytes)) as object).sort()).toEqual(['dev', 'ino', 'path', 'v']);
    expect(parseInstallRecord(bytes)).toEqual(ok({ path: '/opt/tool/claude', dev: '16777230', ino: '123456' }));
  });

  it.each([
    ['text that is not JSON', 'not json'],
    ['an array', '[]'],
    ['an extra key', '{"v":1,"path":"/a/b","dev":"1","ino":"2","x":1}'],
    ['a missing key', '{"v":1,"path":"/a/b","dev":"1"}'],
    ['another version', '{"v":2,"path":"/a/b","dev":"1","ino":"2"}'],
    ['a relative path', '{"v":1,"path":"a/b","dev":"1","ino":"2"}'],
    ['a dot part in the path', '{"v":1,"path":"/a/../b","dev":"1","ino":"2"}'],
    ['a number for the device', '{"v":1,"path":"/a/b","dev":1,"ino":"2"}'],
    ['a signed inode', '{"v":1,"path":"/a/b","dev":"1","ino":"-2"}'],
    ['a control character in the path', '{"v":1,"path":"/a/\\u0007b","dev":"1","ino":"2"}'],
  ])('parses no record with %s', (_title, text) => {
    expect(parseInstallRecord(new TextEncoder().encode(text))).toEqual({ ok: false, error: expect.objectContaining({ code: 'UNTRUSTED_FILE' }) });
  });

  it('reads only absolute, distinct entries of a search path, at most 64', () => {
    expect(pathDirectories(undefined)).toEqual([]);
    expect(pathDirectories('/a::b:/c:/a:./d')).toEqual(['/a', '/c']);
    const many = Array.from({ length: 200 }, (_, index) => `/d${index}`).join(':');
    expect(pathDirectories(many)).toHaveLength(64);
  });

  it('tells a path inside a folder from a sibling with the same prefix, and reads digits and dots only as a version', () => {
    expect(isInside('/p/root', '/p/root/bin/claude')).toBe(true);
    expect(isInside('/p/root', '/p/root')).toBe(true);
    expect(isInside('/p/root', '/p/root-other/claude')).toBe(false);
    expect(isPhysicalPath('/a//b')).toBe(false);
    expect(parseVersion('2.1.12 (Claude Code)\n')).toBe('2.1.12');
    expect(parseVersion('version 2.1.12')).toBeUndefined();
    expect(parseVersion('2.1.12; rm -rf')).toBeUndefined();
    expect(parseVersion('')).toBeUndefined();
  });
});

describe('install', () => {
  // TP-129
  it('TP-129 writes the trusted record of the executable and a matching enabled store', () => {
    const env = setup();
    const claude = tool();
    const stat = statSync(claude.path, { bigint: true });

    const outcome = good(install(env.project, depsFor(claude.dir)));

    expect(outcome).toEqual({ store: 'created', record: 'written' });
    expect(recordOf(env)).toEqual({ v: 1, path: claude.path, dev: stat.dev.toString(), ino: stat.ino.toString() });
    expect(identityOf(env)).toEqual({ project: env.project.projectId, enabled: 1, generation: 1, revision: 0 });
    expect(good(validateExecutable(env.project, depsFor(claude.dir)))).toEqual({
      path: claude.path, dev: stat.dev.toString(), ino: stat.ino.toString(),
    });
  });

  // TP-129
  it('TP-129 records the physical path when the search path holds a link to the file', () => {
    const env = setup();
    const claude = tool(0o755, 'claude-real');
    const links = realpathSync(mkdtempSync(join(homedir(), 'links-')));
    symlinkSync(claude.path, join(links, 'claude'));

    good(install(env.project, depsFor(links)));

    expect(recordOf(env).path).toBe(claude.path);
  });

  // TP-129
  it('TP-129 takes the first folder of the search path that holds an entry named claude', () => {
    const env = setup();
    const first = tool();
    const second = tool();

    good(install(env.project, depsFor(`${first.dir}:${second.dir}`)));

    expect(recordOf(env).path).toBe(first.path);
  });

  // TP-54
  describe('TP-54 refuses an executable that fails its checks, and changes nothing', () => {
    function inProject(env: Env): { readonly dir: string; readonly path: string } {
      const dir = join(env.root, 'bin');
      mkdirSync(dir, { mode: 0o755 });
      const path = join(dir, 'claude');
      writeFileSync(path, SCRIPT);
      chmodSync(path, 0o755);
      return { dir, path };
    }

    it.each([
      ['a file inside the project', (env: Env) => inProject(env).dir],
      ['a link to a file inside the project', (env: Env) => {
        const target = inProject(env);
        const links = realpathSync(mkdtempSync(join(homedir(), 'links-')));
        symlinkSync(target.path, join(links, 'claude'));
        return links;
      }],
      ['a file that the group can write', () => tool(0o775).dir],
      ['a file that other accounts can write', () => tool(0o757).dir],
      ['a file with no execute bit', () => tool(0o644).dir],
      ['a folder named claude', () => {
        const dir = realpathSync(mkdtempSync(join(homedir(), 'tools-')));
        mkdirSync(join(dir, 'claude'), { mode: 0o755 });
        return dir;
      }],
      ['a link to nothing', () => {
        const dir = realpathSync(mkdtempSync(join(homedir(), 'tools-')));
        symlinkSync(join(dir, 'gone'), join(dir, 'claude'));
        return dir;
      }],
    ])('refuses %s', (_title, arrange) => {
      const env = setup();
      const dir = arrange(env);
      const before = snapshot(env);

      expect(codeOf(install(env.project, depsFor(dir)))).toBe('UNTRUSTED_FILE');

      expect(snapshot(env)).toEqual(before);
      expect(existsSync(env.curationDir)).toBe(false);
      expect(existsSync(env.recordPath)).toBe(false);
    });

    it('refuses a file that another account owns', () => {
      const env = setup();
      const claude = tool();
      const real = fs.lstatSync as unknown as (...args: unknown[]) => unknown;
      vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: unknown[]) => {
        const stat = real(...args) as BigIntStats;
        const other = typeof stat.uid === 'bigint' ? stat.uid + 1n : stat.uid + 1;
        return args[0] === claude.path ? Object.create(stat, { uid: { value: other } }) : stat;
      }) as never);
      syncBuiltinESMExports();

      expect(codeOf(install(env.project, depsFor(claude.dir)))).toBe('UNTRUSTED_FILE');
      expect(existsSync(env.curationDir)).toBe(false);
    });

    it('finds no file when the search path is empty, relative or holds no claude', () => {
      const env = setup();
      const none = realpathSync(mkdtempSync(join(homedir(), 'tools-')));

      for (const value of ['', 'bin:.', none]) {
        expect(codeOf(install(env.project, depsFor(value)))).toBe('NOT_FOUND');
      }
      expect(codeOf(install(env.project, depsFor('x', { env: () => ({}) })))).toBe('NOT_FOUND');
      expect(existsSync(env.curationDir)).toBe(false);
      expect(existsSync(env.recordPath)).toBe(false);
    });

    it('leaves an existing store and record as they are when the executable is refused', () => {
      const env = setup();
      const claude = tool();
      good(install(env.project, depsFor(claude.dir)));
      const before = snapshot(env);

      expect(codeOf(install(env.project, depsFor(tool(0o775).dir)))).toBe('UNTRUSTED_FILE');

      expect(snapshot(env)).toEqual(before);
    });
  });

  // TP-135
  it('TP-135 creates and adopts no store in a folder with no git anchor, at install and at reinstall', () => {
    const root = initializedRoot(false);
    const project = unwrap(archive.checkActiveProject(root));
    const claude = tool();

    expect(codeOf(install(project, depsFor(claude.dir)))).toBe('NO_ANCHOR');
    expect(codeOf(install(project, depsFor(claude.dir)))).toBe('NO_ANCHOR');

    expect(existsSync(join(root, NAMES.dataDir, NAMES.curationDir))).toBe(false);
    expect(codeOf(validateExecutable(project, depsFor(claude.dir)))).toBe('NO_ANCHOR');
  });

  // TP-135
  it('TP-135 adopts no database file that already lies in a folder with no git anchor', () => {
    const root = initializedRoot(false);
    const project = unwrap(archive.checkActiveProject(root));
    const folder = join(root, NAMES.dataDir, NAMES.curationDir);
    mkdirSync(folder, { mode: 0o700 });
    writeFileSync(join(folder, 'curation.db'), '', { mode: 0o600 });

    expect(codeOf(install(project, depsFor(tool().dir)))).toBe('NO_ANCHOR');

    expect(readFileSync(join(folder, 'curation.db')).length).toBe(0);
    expect(existsSync(`${join(folder, 'curation.db')}-journal`)).toBe(false);
  });

  // TP-130
  describe('TP-130 a reinstall of an enabled matching identity changes nothing and only a reactivation raises the generation', () => {
    it('leaves the database and the record byte for byte as they were', () => {
      const env = setup();
      const claude = tool();
      good(install(env.project, depsFor(claude.dir)));
      const before = snapshot(env);

      const outcome = good(install(env.project, depsFor(claude.dir)));

      expect(outcome).toEqual({ store: 'unchanged', record: 'unchanged' });
      expect(snapshot(env)).toEqual(before);
      expect(identityOf(env)).toMatchObject({ enabled: 1, generation: 1, revision: 0 });
    });

    it('reactivates a disabled identity with generation plus one and keeps the items', () => {
      const env = setup();
      const claude = tool();
      good(install(env.project, depsFor(claude.dir)));
      addItem(env);
      good(uninstall(env.project, switchEnv()));
      expect(identityOf(env)).toMatchObject({ enabled: 0, generation: 2 });

      const outcome = good(install(env.project, depsFor(claude.dir)));

      expect(outcome).toEqual({ store: 'reactivated', record: 'unchanged' });
      expect(identityOf(env)).toMatchObject({ enabled: 1, generation: 3 });
      expect(rows(env, 'SELECT id FROM items')).toEqual([{ id: 'local-data-abc123' }]);
      expect(rows(env, 'SELECT op FROM ops ORDER BY id').map(row => row.op)).toEqual(['uninstall', 'reactivate']);
    });

    it('writes the record again when the executable file changed, and leaves the store alone', () => {
      const env = setup();
      const claude = tool();
      good(install(env.project, depsFor(claude.dir)));
      const store = snapshot(env).db;
      const replacement = join(claude.dir, 'claude-new');
      writeFileSync(replacement, SCRIPT);
      chmodSync(replacement, 0o755);
      renameSync(replacement, claude.path);

      const outcome = good(install(env.project, depsFor(claude.dir)));

      expect(outcome).toEqual({ store: 'unchanged', record: 'written' });
      expect(snapshot(env).db).toBe(store);
      expect(recordOf(env).ino).toBe(statSync(claude.path, { bigint: true }).ino.toString());
    });
  });

  // TP-14, TP-131
  describe('TP-14 TP-131 a store that is foreign, unknown or not proven is refused and stays as it was', () => {
    function stored(env: Env): void {
      closeStore(good(createStore(env.project, { deadline: limit })));
    }

    function untouched(env: Env, code: string): void {
      const claude = tool();
      const before = snapshot(env);
      expect(codeOf(install(env.project, depsFor(claude.dir)))).toBe(code);
      expect(snapshot(env)).toEqual(before);
      expect(existsSync(env.recordPath)).toBe(false);
    }

    it('refuses a store whose identity names another project', () => {
      const env = setup();
      stored(env);
      raw(env, db => { db.prepare('UPDATE identity SET project = ?').run(OTHER_ID); });
      untouched(env, 'CURATION_STORE_FOREIGN');
    });

    it('refuses a store of another schema version', () => {
      const env = setup();
      stored(env);
      raw(env, db => { db.exec('PRAGMA user_version = 99'); });
      untouched(env, 'CURATION_STORE_FOREIGN');
    });

    it('refuses a store with an extra table', () => {
      const env = setup();
      stored(env);
      raw(env, db => { db.exec('CREATE TABLE extra (id INTEGER)'); });
      untouched(env, 'CURATION_STORE_FOREIGN');
    });

    it('refuses an empty database file that this call cannot prove it made, and adopts nothing', () => {
      const env = setup();
      mkdirSync(env.curationDir, { recursive: true, mode: 0o700 });
      writeFileSync(env.dbPath, '', { mode: 0o600 });
      untouched(env, 'CURATION_STORE_FOREIGN');
      expect(readFileSync(env.dbPath).length).toBe(0);
    });

    it('refuses a file that is not a database', () => {
      const env = setup();
      mkdirSync(env.curationDir, { recursive: true, mode: 0o700 });
      writeFileSync(env.dbPath, 'not a database file', { mode: 0o600 });
      untouched(env, 'CURATION_STORE_FOREIGN');
    });

    it('refuses a journal file with no database next to it', () => {
      const env = setup();
      mkdirSync(env.curationDir, { recursive: true, mode: 0o700 });
      writeFileSync(`${env.dbPath}-journal`, 'leftover', { mode: 0o600 });
      untouched(env, 'CURATION_STORE_FOREIGN');
      expect(existsSync(env.dbPath)).toBe(false);
    });

    it('refuses a database that has a link as its path', () => {
      const env = setup();
      mkdirSync(env.curationDir, { recursive: true, mode: 0o700 });
      const target = join(homedir(), `target-${Date.now()}`);
      writeFileSync(target, '', { mode: 0o600 });
      symlinkSync(target, env.dbPath);
      const claude = tool();

      expect(codeOf(install(env.project, depsFor(claude.dir)))).toBe('UNTRUSTED_FILE');

      expect(existsSync(env.recordPath)).toBe(false);
      expect(readFileSync(target).length).toBe(0);
      rmSync(target);
    });
  });

  it('finishes an install that stopped after the store: the store stays and the record is written', () => {
    const env = setup();
    closeStore(good(createStore(env.project, { deadline: limit })));
    const before = snapshot(env).db;
    const claude = tool();

    const outcome = good(install(env.project, depsFor(claude.dir)));

    expect(outcome).toEqual({ store: 'unchanged', record: 'written' });
    expect(snapshot(env).db).toBe(before);
    expect(existsSync(env.recordPath)).toBe(true);
  });
});

describe('validateExecutable', () => {
  function installed(): { readonly env: Env; readonly claude: ReturnType<typeof tool>; readonly deps: InstallDeps } {
    const env = setup();
    const claude = tool();
    const deps = depsFor(claude.dir);
    good(install(env.project, deps));
    return { env, claude, deps };
  }

  // TP-54
  it('TP-54 refuses a project with no record', () => {
    const env = setup();

    expect(codeOf(validateExecutable(env.project, depsFor('/nonexistent')))).toBe('NOT_FOUND');
  });

  // TP-54
  it('TP-54 refuses a copy of the file at the same path, a file moved in its place and a removed file', () => {
    const { env, claude, deps } = installed();
    const copy = readFileSync(claude.path);
    rmSync(claude.path);
    expect(codeOf(validateExecutable(env.project, deps))).toBe('NOT_FOUND');

    writeFileSync(claude.path, copy);
    chmodSync(claude.path, 0o755);
    expect(codeOf(validateExecutable(env.project, deps))).toBe('UNTRUSTED_FILE');

    const other = join(claude.dir, 'other');
    writeFileSync(other, SCRIPT);
    chmodSync(other, 0o755);
    renameSync(other, claude.path);
    expect(codeOf(validateExecutable(env.project, deps))).toBe('UNTRUSTED_FILE');
  });

  // TP-54
  it('TP-54 refuses a link in the place of the file and a file that became writable by the group', () => {
    const { env, claude, deps } = installed();
    chmodSync(claude.path, 0o775);
    expect(codeOf(validateExecutable(env.project, deps))).toBe('UNTRUSTED_FILE');

    chmodSync(claude.path, 0o755);
    expect(codeOf(validateExecutable(env.project, deps))).toBe('ok');
    const moved = join(claude.dir, 'moved');
    renameSync(claude.path, moved);
    symlinkSync(moved, claude.path);
    expect(codeOf(validateExecutable(env.project, deps))).toBe('UNTRUSTED_FILE');
  });

  // TP-54
  it.each([
    ['text that is not a record', () => new TextEncoder().encode('garbage')],
    ['a record with a wrong device', (path: string) => new TextEncoder().encode(JSON.stringify({ v: 1, path, dev: '1', ino: '1' }))],
    ['a record that names a file inside the project', (_path: string, root: string) => encodeInstallRecord({ path: join(root, 'x'), dev: '1', ino: '1' })],
  ])('TP-54 refuses %s', (_title, make) => {
    const { env, claude, deps } = installed();
    const written = archive.writeAnchorSibling(env.project, INSTALL_RECORD_NAME, make(claude.path, env.root));
    expect(written.ok).toBe(true);

    expect(codeOf(validateExecutable(env.project, deps))).toBe('UNTRUSTED_FILE');
  });
});

describe('uninstall', () => {
  // TP-132
  it('TP-132 disables the identity, raises the generation, revokes the claim and the unused slots, and keeps items and skills', () => {
    const env = setup();
    const claude = tool();
    good(install(env.project, depsFor(claude.dir)));
    addItem(env);
    const skill = join(env.root, '.claude', 'skills', 'local-data', 'SKILL.md');
    mkdirSync(join(env.root, '.claude', 'skills', 'local-data'), { recursive: true, mode: 0o755 });
    writeFileSync(skill, 'user skill text', { mode: 0o644 });
    const store = good(openStore(env.project, { deadline: limit }));
    const grant = good(claimStore(store, { nowMs: T0, pid: 4242, generation: 1, reserveSlot: true, newToken: () => 'token-aaaaaaaaaaaaaaaa' }, limit));
    raw(env, db => {
      db.prepare(`INSERT INTO slots (reserved_ms, token, state) VALUES (?, 'token-bbbbbbbbbbbbbbbb', 'used')`).run(T0 - 1_000_000);
    });
    expect(rows(env, 'SELECT id FROM claims')).toHaveLength(1);

    good(uninstall(env.project, switchEnv()));

    expect(identityOf(env)).toMatchObject({ enabled: 0, generation: 2 });
    expect(rows(env, 'SELECT id FROM claims')).toEqual([]);
    expect(rows(env, 'SELECT state FROM slots ORDER BY id').map(row => row.state)).toEqual(['freed', 'used']);
    expect(rows(env, 'SELECT id FROM items')).toEqual([{ id: 'local-data-abc123' }]);
    expect(readFileSync(skill, 'utf8')).toBe('user skill text');
    expect(rows(env, 'SELECT op, item_id FROM ops')).toEqual([{ op: 'uninstall', item_id: null }]);
    expect(codeOf(heartbeatClaim(store, { ...grant, nowMs: T0 + 1 }, limit))).toBe('NOT_ACTIVE');
    closeStore(store);
  });

  // TP-132
  it('TP-132 leaves a disabled identity as it is when it runs again', () => {
    const env = setup();
    good(install(env.project, depsFor(tool().dir)));
    good(uninstall(env.project, switchEnv()));
    const before = snapshot(env);

    good(uninstall(env.project, switchEnv()));

    expect(snapshot(env)).toEqual(before);
  });

  it('is ready at once for a project with no store, and creates nothing', () => {
    const env = setup();

    expect(codeOf(uninstall(env.project, switchEnv()))).toBe('ok');

    expect(existsSync(env.curationDir)).toBe(false);
  });

  it('refuses a store of another project and leaves it as it was', () => {
    const env = setup();
    closeStore(good(createStore(env.project, { deadline: limit })));
    raw(env, db => { db.prepare('UPDATE identity SET project = ?').run(OTHER_ID); });
    const before = snapshot(env);

    expect(codeOf(uninstall(env.project, switchEnv()))).toBe('CURATION_STORE_FOREIGN');

    expect(snapshot(env)).toEqual(before);
  });

  it('restores the devflow config that the switch changed, and keeps the install record', () => {
    const env = setup();
    good(install(env.project, depsFor(tool().dir)));
    mkdirSync(join(env.root, '.devflow'), { mode: 0o755 });
    const config = join(env.root, '.devflow', 'config.json');
    writeFileSync(config, '{"a": 1}\n', { mode: 0o644 });
    expect(good(disableDevflow(env.project, env.root, switchEnv())).kind).toBe('disabled');
    expect(readFileSync(config, 'utf8')).toContain('"curation": false');

    good(uninstall(env.project, switchEnv()));

    // The restore removes the key that the switch wrote. The empty features object that the switch made stays.
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ a: 1, features: {} });
    expect(readFileSync(config, 'utf8')).not.toContain('curation');
    expect(rows(env, 'SELECT root FROM devflow_undo')).toEqual([]);
    expect(existsSync(env.recordPath)).toBe(true);
  });

  it('does not fail when the devflow restore is unsafe, and keeps the undo row', () => {
    const env = setup();
    good(install(env.project, depsFor(tool().dir)));
    mkdirSync(join(env.root, '.devflow'), { mode: 0o755 });
    const config = join(env.root, '.devflow', 'config.json');
    writeFileSync(config, '{"a": 1}\n', { mode: 0o644 });
    good(disableDevflow(env.project, env.root, switchEnv()));
    chmodSync(config, 0o666);

    expect(codeOf(uninstall(env.project, switchEnv()))).toBe('ok');

    expect(rows(env, 'SELECT root FROM devflow_undo')).toHaveLength(1);
    expect(readFileSync(config, 'utf8')).toContain('"curation": false');
  });
});

function purgeDeps(over: Partial<PurgeFilesDeps> = {}): PurgeFilesDeps {
  return { ...switchEnv(), archive, children: failClosedChildren, ...over };
}

/** A project that curation is installed in, with an item, an error log and a rotated log. */
function installedProject(): { readonly env: Env; readonly claude: ReturnType<typeof tool> } {
  const env = setup();
  const claude = tool();
  good(install(env.project, depsFor(claude.dir)));
  addItem(env);
  expect(logCurationError(env.project, { code: 'CURATION_TEXT' }).ok).toBe(true);
  writeFileSync(join(env.curationDir, `${NAMES.errorLog}.1`), 'rotated', { mode: 0o600 });
  return { env, claude };
}

const dataFolderOf = (env: Env): readonly string[] => readdirSync(join(env.root, NAMES.dataDir)).sort();

describe('purge participant', () => {
  // TP-133
  it('TP-133 removes the database, the logs, the stage files, the folder and the install record, and keeps project.json', () => {
    const { env } = installedProject();
    const cleanup = vi.fn(() => ok(undefined));
    const others = dataFolderOf(env).filter(name => name !== NAMES.curationDir);

    expect(codeOf(purgeCuration(env.project, purgeDeps({ stages: { cleanup, readText: () => ok([]) } })))).toBe('ok');

    expect(existsSync(env.curationDir)).toBe(false);
    expect(existsSync(env.recordPath)).toBe(false);
    expect(cleanup).toHaveBeenCalledWith(env.project);
    expect(dataFolderOf(env)).toEqual(others);
    expect(existsSync(join(env.root, NAMES.dataDir, NAMES.project))).toBe(true);
  });

  // TP-133
  it('TP-133 gives ok for a project with no store data, creates nothing and still removes the install record', () => {
    const env = setup();
    expect(codeOf(purgeCuration(env.project, purgeDeps()))).toBe('ok');
    expect(existsSync(env.curationDir)).toBe(false);

    expect(archive.writeAnchorSibling(env.project, INSTALL_RECORD_NAME, encodeInstallRecord({ path: '/a/b', dev: '1', ino: '2' })).ok).toBe(true);
    expect(codeOf(purgeCuration(env.project, purgeDeps()))).toBe('ok');
    expect(existsSync(env.recordPath)).toBe(false);
  });

  // TP-133
  it('TP-133 gives ok for a project with no git anchor and no store', () => {
    const project = unwrap(archive.checkActiveProject(initializedRoot(false)));

    expect(codeOf(purgeCuration(project, purgeDeps()))).toBe('ok');
  });

  // TP-133
  it('TP-133 stops a live worker through the child port before it removes any file, then removes everything', () => {
    const { env } = installedProject();
    const store = good(openStore(env.project, { deadline: limit }));
    good(claimStore(store, { nowMs: T0, pid: 4242, generation: 1, reserveSlot: false, newToken: () => 'token-aaaaaaaaaaaaaaaa' }, limit));
    closeStore(store);
    const seen: { pid: number; dbPresent: boolean }[] = [];
    const children: ChildControl = {
      stopOwned: owner => {
        seen.push({ pid: owner.pid, dbPresent: existsSync(env.dbPath) });
        return ok(undefined);
      },
    };

    expect(codeOf(purgeCuration(env.project, purgeDeps({ children })))).toBe('ok');

    expect(seen).toEqual([{ pid: 4242, dbPresent: true }]);
    expect(existsSync(env.curationDir)).toBe(false);
  });

  // TP-134
  it('TP-134 fails closed on a live worker that cannot be stopped, and deletes nothing', () => {
    const { env } = installedProject();
    const store = good(openStore(env.project, { deadline: limit }));
    good(claimStore(store, { nowMs: T0, pid: 4242, generation: 1, reserveSlot: false, newToken: () => 'token-aaaaaaaaaaaaaaaa' }, limit));
    closeStore(store);
    const before = snapshot(env);

    expect(codeOf(purgeCuration(env.project, purgeDeps()))).toBe('CURATION_CLAIM_HELD');

    expect(snapshot(env)).toEqual(before);
    expect(identityOf(env)).toMatchObject({ enabled: 1, generation: 1 });
    expect(readdirSync(env.curationDir).sort()).toEqual(['curation.db', 'errors.log', 'errors.log.1']);
  });

  // TP-134
  it('TP-134 deletes nothing and fails when the store names another project than project.json', () => {
    const { env } = installedProject();
    raw(env, db => { db.prepare('UPDATE identity SET project = ?').run(OTHER_ID); });
    const before = snapshot(env);

    expect(codeOf(purgeCuration(env.project, purgeDeps()))).toBe('CURATION_STORE_FOREIGN');

    expect(snapshot(env)).toEqual(before);
    expect(readdirSync(env.curationDir).sort()).toEqual(['curation.db', 'errors.log', 'errors.log.1']);
  });

  // TP-134
  it.each([
    ['project.json alone', false],
    ['project.json and the git anchor together', true],
  ])('TP-134 deletes nothing and fails when %s names another project than the call', (_title, withAnchor) => {
    const { env } = installedProject();
    writeFileSync(join(env.root, NAMES.dataDir, NAMES.project), JSON.stringify({
      schema: 1, project_id: OTHER_ID, created_at: '2026-12-14T00:00:00Z', remote: null,
    }), { mode: 0o600 });
    if (withAnchor) writeFileSync(join(env.root, NAMES.gitDir, NAMES.anchor), `${OTHER_ID}\n`, { mode: 0o600 });
    const before = snapshot(env);

    const result = purgeCuration(env.project, purgeDeps());

    expect(result.ok).toBe(false);
    if (withAnchor) expect(codeOf(result)).toBe('UNTRUSTED_FILE');
    expect(snapshot(env)).toEqual(before);
    expect(readdirSync(env.curationDir).sort()).toEqual(['curation.db', 'errors.log', 'errors.log.1']);
  });

  // TP-134
  it.each([
    ['a file that is not a database', (env: Env) => { writeFileSync(env.dbPath, 'not a database file', { mode: 0o600 }); }],
    ['a write-ahead log file next to the database', (env: Env) => { writeFileSync(`${env.dbPath}-wal`, 'x', { mode: 0o600 }); }],
  ])('TP-134 deletes nothing and fails for %s', (_title, arrange) => {
    const { env } = installedProject();
    arrange(env);
    const before = readdirSync(env.curationDir).sort();
    const bytes = readFileSync(env.dbPath);

    expect(purgeCuration(env.project, purgeDeps()).ok).toBe(false);

    expect(readdirSync(env.curationDir).sort()).toEqual(before);
    expect(readFileSync(env.dbPath).equals(bytes)).toBe(true);
    expect(existsSync(env.recordPath)).toBe(true);
  });

  // TP-134
  it('TP-134 keeps and reports an unknown file, removes the files it knows, and finishes after the user removes the unknown file', () => {
    const { env } = installedProject();
    const unknown = join(env.curationDir, 'notes.txt');
    writeFileSync(unknown, 'user note', { mode: 0o600 });

    expect(codeOf(purgeCuration(env.project, purgeDeps()))).toBe('UNTRUSTED_FILE');

    expect(readdirSync(env.curationDir)).toEqual(['notes.txt']);
    expect(readFileSync(unknown, 'utf8')).toBe('user note');
    expect(existsSync(env.recordPath)).toBe(true);

    rmSync(unknown);
    expect(codeOf(purgeCuration(env.project, purgeDeps()))).toBe('ok');
    expect(existsSync(env.curationDir)).toBe(false);
    expect(existsSync(env.recordPath)).toBe(false);
  });

  // TP-134
  describe('TP-134 follows no link and removes no file that a guard refuses', () => {
    const outside = (): string => {
      const path = join(homedir(), `outside-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      writeFileSync(path, 'outside bytes', { mode: 0o600 });
      return path;
    };

    const ROTATED = `${NAMES.errorLog}.1`;

    it.each([
      ['a link as the error log', NAMES.errorLog, (env: Env, target: string) => {
        rmSync(join(env.curationDir, NAMES.errorLog));
        symlinkSync(target, join(env.curationDir, NAMES.errorLog));
      }],
      ['a second hard link to the rotated log', ROTATED, (env: Env, target: string) => {
        rmSync(join(env.curationDir, ROTATED));
        linkSync(target, join(env.curationDir, ROTATED));
      }],
      ['a folder in the place of the error log', NAMES.errorLog, (env: Env) => {
        rmSync(join(env.curationDir, NAMES.errorLog));
        mkdirSync(join(env.curationDir, NAMES.errorLog), { mode: 0o700 });
      }],
      ['an error log that other accounts can read', NAMES.errorLog, (env: Env) => {
        chmodSync(join(env.curationDir, NAMES.errorLog), 0o644);
      }],
    ])('keeps %s and fails', (_title, kept, arrange) => {
      const { env } = installedProject();
      const target = outside();
      arrange(env, target);

      expect(codeOf(purgeCuration(env.project, purgeDeps()))).toBe('UNTRUSTED_FILE');

      expect(readFileSync(target, 'utf8')).toBe('outside bytes');
      expect(readdirSync(env.curationDir)).toContain(kept);
      expect(existsSync(env.dbPath)).toBe(false);
      expect(existsSync(env.recordPath)).toBe(true);
    });
  });

  it('restores the devflow config while the undo rows still exist, then removes the store', () => {
    const { env } = installedProject();
    mkdirSync(join(env.root, '.devflow'), { mode: 0o755 });
    const config = join(env.root, '.devflow', 'config.json');
    writeFileSync(config, '{"a": 1}\n', { mode: 0o644 });
    expect(good(disableDevflow(env.project, env.root, switchEnv())).kind).toBe('disabled');

    expect(codeOf(purgeCuration(env.project, purgeDeps()))).toBe('ok');

    expect(readFileSync(config, 'utf8')).not.toContain('curation');
    expect(existsSync(env.curationDir)).toBe(false);
  });
});
