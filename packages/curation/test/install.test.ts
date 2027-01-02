import fs, {
  chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { ERROR_CODES, NAMES, err, ok } from '@internal/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CurationResult, ShellResult } from '../src/core/errors.js';
import { HINT_FILE, INDEX_FILE, MARKER_FILE } from '../src/core/hook-files.js';
import {
  INSTALL_RECORD_NAME, encodeInstallRecord, isPhysicalPath, parseInstallRecord, parseVersion, pathDirectories,
} from '../src/core/install.js';
import { CONTEXT_FRAME } from '../src/core/render.js';
import { RUNNER_RECORD_NAME } from '../src/core/runner-record.js';
import { planPromotion } from '../src/core/promote.js';
import type { Sha256 } from '../src/core/promote.js';
import { claimStore, heartbeatClaim } from '../src/shell/claims.js';
import { createReleaseWait } from '../src/shell/children.js';
import { closeStore, createStore, openStore } from '../src/shell/db.js';
import { MANUAL_DISABLE, disableDevflow } from '../src/shell/devflow-switch.js';
import type { SwitchEnv } from '../src/shell/devflow-switch.js';
import { doctor } from '../src/shell/doctor.js';
import type { DoctorDeps, DoctorReport } from '../src/shell/doctor.js';
import { git } from '../src/shell/git.js';
import { logCurationError } from '../src/shell/errlog.js';
import { programSearchPath, safeSearchDirectories, windowsProgramFolders } from '../src/shell/executable.js';
import { refreshIndexFile } from '../src/shell/index-file.js';
import { install, uninstall, validateExecutable } from '../src/shell/install.js';
import type { InstallDeps } from '../src/shell/install.js';
import { createLifecycle } from '../src/shell/lifecycle.js';
import type { Lifecycle, LifecycleOptions } from '../src/shell/lifecycle.js';
import { archive } from '../src/shell/ports.js';
import type { StagePort } from '../src/shell/ports.js';
import { failClosedChildren } from '../src/shell/purge.js';
import type { ChildControl } from '../src/shell/purge.js';
import { purgeCuration } from '../src/shell/purge-files.js';
import type { PurgeFilesDeps } from '../src/shell/purge-files.js';
import { runCurator } from '../src/shell/spawn.js';
import { OTHER_ID, emptyRoot, initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { runGit } from '../../../tests/helpers/git.js';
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

function launcherFor(target: string): { readonly dir: string; readonly path: string } {
  const dir = realpathSync(mkdtempSync(join(homedir(), 'links-')));
  const path = join(dir, 'claude');
  symlinkSync(target, path);
  return { dir, path };
}

function retarget(launcher: string, target: string): void {
  const next = `${launcher}-next`;
  symlinkSync(target, next);
  renameSync(next, launcher);
}

function simulateOtherOwner(path: string): void {
  const real = fs.lstatSync as unknown as (...args: unknown[]) => unknown;
  vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: unknown[]) => {
    const stat = real(...args) as BigIntStats;
    if (args[0] !== path) return stat;
    const other = typeof stat.uid === 'bigint' ? stat.uid + 1n : stat.uid + 1;
    return Object.create(stat, { uid: { value: other } }) as BigIntStats;
  }) as never);
  syncBuiltinESMExports();
}

function depsFor(pathValue: string, over: Partial<InstallDeps> = {}): InstallDeps {
  return {
    archive, stages: noStages, git, now: () => T0, busyMs: 500, clock: stoppedClock, nameSuffix: () => 'testsuffix',
    env: () => ({ PATH: pathValue }), cwd: () => homedir(), ...over,
  };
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
  rows(env, 'SELECT project, enabled, generation, store_revision AS revision FROM identity')[0];

function recordOf(env: Env): Record<string, unknown> {
  return JSON.parse(readFileSync(env.recordPath, 'utf8')) as Record<string, unknown>;
}

/** The second record, which holds the open choice when no program is there. */
function choiceOf(env: Env): unknown {
  return JSON.parse(readFileSync(join(env.root, NAMES.gitDir, RUNNER_RECORD_NAME), 'utf8')) as unknown;
}

function addItem(env: Env): void {
  raw(env, db => {
    db.prepare(`INSERT INTO items (id, type, state, title, line, body, why, pinned, created_ms, active_since_ms,
      last_used_ms, updated_ms) VALUES (?, 'lesson', 'active', 'Local data', 'Use local data.', 'Body.', 'Why.', 0, ?, ?, NULL, ?)`)
      .run('local-data-abc123def456', T0, T0, T0);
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
    ['a relative launcher', '{"v":1,"path":"/a/b","dev":"1","ino":"2","launcher":"bin/claude"}'],
    ['a null launcher', '{"v":1,"path":"/a/b","dev":"1","ino":"2","launcher":null}'],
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

  it('reads only complete Windows search paths and keeps their order', () => {
    const value = String.raw`"C:/Program Files/Claude/";D:\tools\;C:\;relative;\\server\share;C:\a\..\b;C:\a:stream;D:\tools`;
    expect(pathDirectories(value, 'windows')).toEqual(['C:\\Program Files\\Claude', 'D:\\tools']);
    const many = Array.from({ length: 65 }, (_, index) => `C:\\d${index}`).join(';');
    expect(pathDirectories(many, 'windows')).toHaveLength(64);
  });

  it('skips the desktop app alias only for the Windows program search', () => {
    const path = String.raw`C:\WindowsApps;"D:/Apps/wInDoWsApPs/";C:\WindowsApps\bin;C:\OtherWindowsApps`;
    const child = pathDirectories(path, 'windows');
    expect(child).toEqual(['C:\\WindowsApps', 'D:\\Apps\\wInDoWsApPs', 'C:\\WindowsApps\\bin', 'C:\\OtherWindowsApps']);
    expect(pathDirectories(path, 'windows', 'program')).toEqual(['C:\\WindowsApps\\bin', 'C:\\OtherWindowsApps']);
    expect(pathDirectories('/bin/WindowsApps', 'posix', 'program')).toEqual(['/bin/WindowsApps']);
  });

  it('keeps Windows program records but refuses paths that Windows can reinterpret', () => {
    const path = 'C:\\Programs\\claude.exe';
    const record = { path, dev: '12', ino: '34', launcher: path };
    expect(parseInstallRecord(encodeInstallRecord(record))).toEqual(ok(record));
    expect(isPhysicalPath(path, 'windows')).toBe(true);
    expect(isPhysicalPath(path, 'posix')).toBe(false);
    for (const value of ['C:claude.exe', 'C:\\', 'C:\\a\\\\b', 'C:\\a\\.\\b', 'C:\\a\\b.', 'C:\\a \\b',
      'C:\\a:b', 'C:/a/b', '\\\\server\\share\\a', '\\\\?\\C:\\a', 'C:\\a\\b\u0007', 'C:\\a<', 'C:\\a>']) {
      expect(isPhysicalPath(value, 'windows'), value).toBe(false);
    }
  });

  it('finds the Windows search path without regard to letter case', () => {
    const source = { pAtH: 'C:\\Tools' };
    expect(programSearchPath(source, 'windows')).toBe('C:\\Tools');
    expect(programSearchPath({ ...source, PATH: 'D:\\Tools' }, 'windows')).toBe('D:\\Tools');
    expect(programSearchPath(source, 'posix')).toBeUndefined();
  });

  it('finds Windows program folders without regard to letter case', () => {
    const source = { PROGRAMFILES: 'C:\\Other', ProgramFiles: 'C:\\Programs',
      'programfiles(X86)': 'C:\\Programs86', PROGRAMW6432: 'D:\\Programs' };
    expect(windowsProgramFolders(source, 'D:\\Home')).toEqual(['D:\\Home', 'C:\\Programs', 'C:\\Programs86', 'D:\\Programs']);
  });

  it('uses only complete drive paths for the places that can hold a Windows program', () => {
    expect(windowsProgramFolders({ ProgramFiles: '', 'ProgramFiles(x86)': 'relative', ProgramW6432: 'C:\\Programs' },
      '\\\\server\\home')).toEqual(['C:\\Programs']);
    expect(windowsProgramFolders({ ProgramFiles: 'C:\\Programs' }, 'D:\\Home')).toEqual(['D:\\Home', 'C:\\Programs']);
  });

  it('refuses a path that is not in normal form, and reads digits and dots only as a version', () => {
    expect(isPhysicalPath('/a//b')).toBe(false);
    expect(parseVersion('2.1.12 (Claude Code)\n')).toBe('2.1.12');
    expect(parseVersion('version 2.1.12')).toBeUndefined();
    expect(parseVersion('2.1.12; rm -rf')).toBeUndefined();
    expect(parseVersion('')).toBeUndefined();
  });
});

describe('the project folders in a search', () => {
  it('uses one set of project folders for the whole search', () => {
    const { project } = setup();
    const first = tool().dir;
    const second = tool().dir;
    const projectFolders = vi.fn(() => ok([project.root, first]));
    const path = [project.root, first, second].join(':');
    expect(safeSearchDirectories(project, { projectFolders }, path, 'posix')).toEqual(ok([second]));
    expect(projectFolders).toHaveBeenCalledOnce();
  });

  it('refuses the search if the archive cannot name the folders', () => {
    const { project } = setup();
    const unavailable = { projectFolders: () => err('IO_ERROR') };
    expect(safeSearchDirectories(project, unavailable, tool().dir, 'posix')).toEqual(err('IO_ERROR'));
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
  it('records the launcher and the physical target when the search path holds a link', () => {
    const env = setup();
    const claude = tool(0o755, 'claude-real');
    const launcher = launcherFor(claude.path);
    const stat = statSync(claude.path, { bigint: true });

    good(install(env.project, depsFor(launcher.dir)));

    expect(recordOf(env)).toEqual({
      v: 1, launcher: launcher.path, path: claude.path, dev: stat.dev.toString(), ino: stat.ino.toString(),
    });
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
      simulateOtherOwner(claude.path);

      expect(codeOf(install(env.project, depsFor(claude.dir)))).toBe('UNTRUSTED_FILE');
      expect(existsSync(env.curationDir)).toBe(false);
    });

    it('finds no file when the search path is empty, relative or holds no claude, and records the open choice', () => {
      const env = setup();
      const none = realpathSync(mkdtempSync(join(homedir(), 'tools-')));

      for (const value of ['', 'bin:.', none]) {
        expect(codeOf(install(env.project, depsFor(value)))).toBe('ok');
      }
      expect(codeOf(install(env.project, depsFor('x', { env: () => ({}) })))).toBe('ok');
      expect(existsSync(env.recordPath)).toBe(false);
      expect(choiceOf(env)).toEqual({ v: 1, names: ['claude-code'] });
    });

    // A folder of the project is never searched, so a file or a link in it is never recorded.
    describe('skips a search path entry that lies in the project', () => {
      const entries: [string, (env: Env) => string][] = [
        ['a folder in the project that holds a file', env => inProject(env).dir],
        ['a folder in the project that holds a link to a file outside', env => {
          const dir = join(env.root, 'bin');
          mkdirSync(dir, { mode: 0o755 });
          symlinkSync(tool().path, join(dir, 'claude'));
          return dir;
        }],
        ['a link to a folder in the project', env => {
          const links = realpathSync(mkdtempSync(join(homedir(), 'links-')));
          const link = join(links, 'bin');
          symlinkSync(inProject(env).dir, link);
          return link;
        }],
      ];

      it.each(entries)('finds no file when the only entry is %s', (_title, arrange) => {
        const env = setup();
        const dir = arrange(env);

        expect(codeOf(install(env.project, depsFor(dir)))).toBe('ok');

        expect(existsSync(env.recordPath)).toBe(false);
        expect(choiceOf(env)).toEqual({ v: 1, names: ['claude-code'] });
      });

      it.each(entries)('records the next entry that is safe when the first entry is %s', (_title, arrange) => {
        const env = setup();
        const first = arrange(env);
        const second = tool();

        good(install(env.project, depsFor(`${first}:${second.dir}`)));

        expect(recordOf(env).path).toBe(second.path);
      });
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
      expect(rows(env, 'SELECT id FROM items')).toEqual([{ id: 'local-data-abc123def456' }]);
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

  it('TP-8 probes and starts the new target after the old file is removed', async () => {
    const env = setup();
    const old = tool(0o755, 'claude-2.1.300');
    const next = tool(0o755, 'claude-2.1.301.mjs');
    const launcher = launcherFor(old.path);
    const decoy = tool();
    const source = () => ({ PATH: `${decoy.dir}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: homedir(), TMPDIR: old.dir });
    copyFileSync(new URL('./fixtures/fake-claude.mjs', import.meta.url), next.path);
    chmodSync(next.path, 0o755);
    writeFileSync(join(next.dir, 'mode.json'), JSON.stringify({ mode: 'valid', version: '2.1.301' }));
    good(install(env.project, depsFor(launcher.dir)));
    const before = readFileSync(env.recordPath, 'utf8');
    retarget(launcher.path, next.path);
    rmSync(old.path);

    const report = good(await createLifecycle({ env: source }).doctor(env.project));
    const run = runCurator({
      p: env.project, checkLaunch: () => ({ ok: true, value: undefined }), batch: { mode: 'extract', stdin: '{}', batch: new Map(), sentItemIds: new Set() },
    }, { archive, env: source, limits: { runMs: 12_000, killMs: 4_000 } });

    expect(report.executable).toEqual({ check: 'ok', version: '2.1.301', versionCheck: 'ok' });
    expect(await run.result).toEqual(ok([]));
    expect(existsSync(join(next.dir, 'dump.json'))).toBe(true);
    expect(readFileSync(env.recordPath, 'utf8')).toBe(before);
  });

  it.each([
    ['inside the project', (env: Env) => {
      const path = join(env.root, 'claude');
      writeFileSync(path, SCRIPT, { mode: 0o755 });
      return path;
    }],
    ['owned by another account', () => {
      const next = tool();
      simulateOtherOwner(next.path);
      return next.path;
    }],
    ['writable by the group', () => tool(0o775).path],
    ['writable by other accounts', () => tool(0o757).path],
    ['not executable', () => tool(0o644).path],
    ['not a regular file', () => tool().dir],
  ])('TP-9 refuses a new target that is %s', (_title, target) => {
    const env = setup();
    const launcher = launcherFor(tool().path);
    good(install(env.project, depsFor(launcher.dir)));
    retarget(launcher.path, target(env));

    expect(codeOf(validateExecutable(env.project, depsFor(tool().dir)))).toBe('UNTRUSTED_FILE');
  });

  it('refuses a launcher inside the project even when its target is outside', () => {
    const { env, claude, deps } = installed();
    const launcher = join(env.root, 'claude');
    symlinkSync(claude.path, launcher);
    const bytes = new TextEncoder().encode(JSON.stringify({ ...recordOf(env), launcher }));
    good(archive.writeAnchorSibling(env.project, INSTALL_RECORD_NAME, bytes));

    expect(codeOf(validateExecutable(env.project, deps))).toBe('UNTRUSTED_FILE');
  });

  it('refuses a launcher that now belongs to another account', () => {
    const env = setup();
    const launcher = launcherFor(tool().path);
    const deps = depsFor(launcher.dir);
    good(install(env.project, deps));
    simulateOtherOwner(launcher.path);

    expect(codeOf(validateExecutable(env.project, deps))).toBe('UNTRUSTED_FILE');
  });

  it('does not fall back to the original target or the search path when the launcher is gone', () => {
    const env = setup();
    const launcher = launcherFor(tool().path);
    good(install(env.project, depsFor(launcher.dir)));
    rmSync(launcher.path);

    expect(codeOf(validateExecutable(env.project, depsFor(tool().dir)))).toBe('NOT_FOUND');
  });

  it('TP-9 keeps the file identity check for a record without a launcher', () => {
    const { env, claude, deps } = installed();
    const copy = readFileSync(claude.path);
    // The recorded file moves aside and stays there: its inode is in use for the whole test, so no new file can take it.
    renameSync(claude.path, join(claude.dir, 'recorded'));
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
    expect(rows(env, 'SELECT id FROM items')).toEqual([{ id: 'local-data-abc123def456' }]);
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

// ---- the hook files and the devflow switch of the lifecycle (amendment R-3) ----

const indexPathOf = (env: Env): string => join(env.curationDir, INDEX_FILE);

/** Write the index file of the store, as a user command or the worker does after a commit. */
function writeIndexFile(env: Env): void {
  const store = good(openStore(env.project, { deadline: limit }));
  try {
    good(refreshIndexFile(store, { archive }, limit));
  } finally {
    closeStore(store);
  }
}

/** The real archive, except that its guard refuses the write path of one file. */
function refusingWrite(name: string): SwitchEnv['archive'] {
  return { ...archive, guardPath: (p, rel, mode) => (mode === 'write' && rel.endsWith(name) ? err('UNTRUSTED_FILE') : archive.guardPath(p, rel, mode)) };
}

it.each(['absent', 'version 1'])('rebuilds the %s notes index at init', state => {
  const env = setup();
  const deps = depsFor(tool().dir);
  good(install(env.project, deps));
  addItem(env);
  if (state === 'version 1') {
    writeFileSync(indexPathOf(env), JSON.stringify({
      v: 1, project: env.project.projectId, generation: 1, revision: 1, text: `${CONTEXT_FRAME}lesson: Earlier line`,
    }), { mode: 0o600 });
  }
  good(install(env.project, deps));
  expect(existsSync(indexPathOf(env)) && JSON.parse(readFileSync(indexPathOf(env), 'utf8'))).toMatchObject({
    v: 3, items: [expect.objectContaining({ body: expect.any(String) })],
  });
});

describe('uninstall and the index file', () => {
  // TP-95
  it('removes the index file with the disable, so that no hook loads it afterwards', () => {
    const env = setup();
    good(install(env.project, depsFor(tool().dir)));
    addItem(env);
    writeIndexFile(env);
    expect(existsSync(indexPathOf(env))).toBe(true);

    good(uninstall(env.project, switchEnv()));

    expect(existsSync(indexPathOf(env))).toBe(false);
    expect(identityOf(env)).toMatchObject({ enabled: 0, generation: 2 });
  });

  // TP-95
  it('fails when the index file cannot be removed, and the store stays disabled', () => {
    const env = setup();
    good(install(env.project, depsFor(tool().dir)));
    addItem(env);
    writeIndexFile(env);

    expect(codeOf(uninstall(env.project, switchEnv({ archive: refusingWrite(INDEX_FILE) })))).toBe('UNTRUSTED_FILE');

    expect(existsSync(indexPathOf(env))).toBe(true);
    expect(identityOf(env)).toMatchObject({ enabled: 0 });
    good(uninstall(env.project, switchEnv()));
    expect(existsSync(indexPathOf(env))).toBe(false);
  });

  it('removes an index file that remains when the store is absent', () => {
    const env = setup();
    mkdirSync(env.curationDir, { recursive: true, mode: 0o700 });
    writeFileSync(indexPathOf(env), '{}', { mode: 0o600 });

    good(uninstall(env.project, switchEnv()));

    expect(existsSync(indexPathOf(env))).toBe(false);
  });
});

describe('install and the devflow switch', () => {
  function withConfig(env: Env, mode = 0o644): string {
    mkdirSync(join(env.root, '.devflow'), { mode: 0o755 });
    const config = join(env.root, '.devflow', 'config.json');
    writeFileSync(config, '{"a": 1}\n', { mode });
    chmodSync(config, mode);
    return config;
  }

  it('turns devflow curation off for the checkout of init, after the record is written', () => {
    const env = setup();
    const claude = tool();
    const config = withConfig(env);

    good(install(env.project, depsFor(claude.dir, { cwd: () => env.root })));

    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ a: 1, features: { curation: false } });
    expect(rows(env, 'SELECT root FROM devflow_undo')).toHaveLength(1);
    expect(existsSync(env.recordPath)).toBe(true);
  });

  it('follows a subfolder of init to its checkout', () => {
    const env = setup();
    const config = withConfig(env);
    const sub = join(env.root, 'sub');
    mkdirSync(sub, { mode: 0o755 });

    good(install(env.project, depsFor(tool().dir, { cwd: () => sub })));

    expect(readFileSync(config, 'utf8')).toContain('"curation": false');
  });

  it('does not fail the install when a guard refuses the switch, and leaves the config as it was', () => {
    const env = setup();
    const config = withConfig(env, 0o666);

    expect(good(install(env.project, depsFor(tool().dir, { cwd: () => env.root })))).toEqual({ store: 'created', record: 'written' });

    expect(readFileSync(config, 'utf8')).toBe('{"a": 1}\n');
    expect(existsSync(env.recordPath)).toBe(true);
    expect(rows(env, 'SELECT root FROM devflow_undo')).toEqual([]);
  });

  it('does not fail the install when init runs outside the project, and changes no config', () => {
    const env = setup();
    const config = withConfig(env);

    good(install(env.project, depsFor(tool().dir, { cwd: () => homedir() })));

    expect(readFileSync(config, 'utf8')).toBe('{"a": 1}\n');
  });

  it('does not run the switch when the install itself fails', () => {
    const env = setup();
    const config = withConfig(env);

    expect(codeOf(install(env.project, depsFor(tool(0o775).dir, { cwd: () => env.root })))).not.toBe('ok');

    expect(readFileSync(config, 'utf8')).toBe('{"a": 1}\n');
  });

  it('keeps an earlier decision when the install runs again', () => {
    const env = setup();
    const claude = tool();
    const config = withConfig(env);
    good(install(env.project, depsFor(claude.dir, { cwd: () => env.root })));
    writeFileSync(config, '{"a": 1, "features": {"curation": true}}\n', { mode: 0o644 });

    expect(good(install(env.project, depsFor(claude.dir, { cwd: () => env.root })))).toEqual({ store: 'unchanged', record: 'unchanged' });

    expect(readFileSync(config, 'utf8')).toBe('{"a": 1, "features": {"curation": true}}\n');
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

  // TP-133, TP-95
  it('TP-133 removes the index file, the spawn hint, the forget marker and a temporary file that a crash left', () => {
    const { env } = installedProject();
    writeIndexFile(env);
    for (const name of [HINT_FILE, MARKER_FILE, `${INDEX_FILE}.0123456789abcdef.tmp`]) {
      writeFileSync(join(env.curationDir, name), '{}', { mode: 0o600 });
    }

    expect(codeOf(purgeCuration(env.project, purgeDeps()))).toBe('ok');

    expect(existsSync(env.curationDir)).toBe(false);
  });

  // TP-133, TP-95
  it('TP-133 removes the index file while the database still exists', () => {
    const { env } = installedProject();
    writeIndexFile(env);
    const seen: boolean[] = [];
    const watching: PurgeFilesDeps['archive'] = {
      ...archive,
      guardPath: (p, rel, mode) => {
        if (mode === 'write' && rel.endsWith(INDEX_FILE)) seen.push(existsSync(env.dbPath));
        return archive.guardPath(p, rel, mode);
      },
    };

    expect(codeOf(purgeCuration(env.project, purgeDeps({ archive: watching })))).toBe('ok');

    expect(seen).toEqual([true]);
  });

  // TP-133, TP-95
  it('TP-133 fails the purge and keeps the index file when its removal is refused', () => {
    const { env } = installedProject();
    writeIndexFile(env);
    const refusing: PurgeFilesDeps['archive'] = {
      ...archive,
      guardPath: (p, rel, mode) => (mode === 'write' && rel.endsWith(INDEX_FILE) ? err('UNTRUSTED_FILE') : archive.guardPath(p, rel, mode)),
    };

    expect(codeOf(purgeCuration(env.project, purgeDeps({ archive: refusing })))).toBe('UNTRUSTED_FILE');

    expect(existsSync(indexPathOf(env))).toBe(true);
    expect(existsSync(env.dbPath)).toBe(false);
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

// ---- doctor ----

const sha256: Sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const SESSION = '00000000-0000-4000-8000-000000000001';
const NO_CONFLICTS = { stale: 0, content: 0, missing: 0, identity: 0, foreign: 0 };

function doctorDeps(pathValue: string, over: Partial<DoctorDeps> = {}): DoctorDeps {
  return { ...switchEnv(), archive, env: () => ({ PATH: pathValue }), version: () => ok('2.1.7 (Claude Code)\n'), ...over };
}

function reportOf(env: Env, deps: DoctorDeps): DoctorReport {
  return unwrap(doctor(env.project, deps));
}

/** Every string that a report holds, at any depth. */
function stringsOf(value: unknown): readonly string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.values(value).flatMap(stringsOf);
}

/** A recorded promotion that stopped after the folder was made. The item is the one that `addItem` stores. */
function strandIntent(env: Env): string {
  const plan = good(planPromotion({
    state: 'active', fields: { type: 'lesson', title: 'Local data', line: 'Use local data.', body: 'Body.', why: 'Why.' },
  }, archive.scanSecrets, sha256));
  const folder = join(env.root, '.claude', 'skills', plan.slug);
  mkdirSync(folder, { recursive: true, mode: 0o755 });
  const stat = statSync(folder, { bigint: true });
  raw(env, db => {
    db.prepare(`INSERT INTO promotion_intents (item_id, slug, folder_dev, folder_ino, item_revision, generation, content_sha,
      created_ms) VALUES ('local-data-abc123def456', ?, ?, ?, 1, 1, ?, ?)`).run(plan.slug, stat.dev.toString(), stat.ino.toString(), plan.sha256, T0);
  });
  return folder;
}

describe('doctor', () => {
  // TP-136
  it('TP-136 reports a healthy install in fixed fields', () => {
    const { env, claude } = installedProject();

    const version = () => ok('2.1.300');
    expect(reportOf(env, doctorDeps(claude.dir, { version }))).toEqual({
      setup: 'ok', callLogCheck: 'ok', curator: 'ok', lastAnswer: null, days: [], damagedLogLines: 0, dailyUsageFault: null,
      dailyUsage: { calls: 0, tokens: 0 },
      anchor: 'present',
      guards: { project: 'ok', curationFolder: 'ok', database: 'ok', journal: 'ok', claudeFolder: 'ok' },
      store: { state: 'open', check: 'ok' },
      identity: { enabled: true, generation: 1, revision: 0 },
      pending: { forgetRows: 0, purgeDebt: false },
      parkedBatches: 0,
      strayFiles: 0,
      strayRecursionGuard: false,
      executable: { check: 'ok', version: '2.1.300', versionCheck: 'ok' },
      answerForm: 'text',
      runner: { state: 'fixed', agent: 'claude-code', title: 'Claude Code', company: 'Anthropic', provider: null, waitCode: null },
      devflowSwitch: { state: 'no-devflow', refusal: null, manual: null, undoRows: 0 },
      promotions: { check: 'ok', unfinished: 0, conflicts: NO_CONFLICTS },
    });
  });

  // TP-136
  it('TP-136 holds only JSON-safe, text-free values: no path, no item text, no message', () => {
    const { env, claude } = installedProject();
    raw(env, db => { db.exec(`UPDATE items SET title = 'Marker title zq'`); });
    const found = reportOf(env, doctorDeps(claude.dir));

    expect(JSON.parse(JSON.stringify(found))).toEqual(found);
    const allowed = new Set<string>([
      ...ERROR_CODES, 'CURATION_VERSION', 'ok', 'present', 'open', 'absent', 'refused', 'skipped', 'unavailable', MANUAL_DISABLE,
      // The fixed names of the program that writes the lessons, from the table of the runners.
      'Claude Code', 'Anthropic',
    ]);
    for (const text of stringsOf(found)) {
      expect(allowed.has(text) || /^[a-z-]{1,16}$/u.test(text) || /^[0-9.]{1,16}$/u.test(text), text).toBe(true);
    }
    expect(JSON.stringify(found)).not.toMatch(/marker|tools-|project-|\//iu);
  });

  it('says in plain words why the last answer of the curator was refused', () => {
    const { env, claude } = installedProject();
    const call = { at: '2026-12-01T00:00:00.000Z', inputTokens: 1, outputTokens: 1, code: 'CURATION_SCHEMA', reasons: [{ check: 'answer-json' }] };
    writeFileSync(join(env.curationDir, NAMES.curatorCallLog), `${JSON.stringify(call)}\n`, { mode: 0o600 });

    expect(reportOf(env, doctorDeps(claude.dir)))
      .toMatchObject({ curator: 'CURATION_SCHEMA', lastAnswer: 'refused: the answer holds no complete JSON object' });
  });

  it.each([['2.1.353', 'text'], ['2.1.354', 'text']])('says that %s gets its answer the %s way', (number, answerForm) => {
    const { env, claude } = installedProject();

    expect(reportOf(env, doctorDeps(claude.dir, { version: () => ok(number) }))).toMatchObject({ answerForm });
  });

  it('names no answer way when the version is not known', () => {
    const { env, claude } = installedProject();

    for (const version of [() => err('IO_ERROR'), () => ok('no version')]) {
      expect(reportOf(env, doctorDeps(claude.dir, { version }))).toMatchObject({ answerForm: null });
    }
  });

  it('says why no note of the last answer was saved', () => {
    const { env, claude } = installedProject();
    const call = { at: '2026-12-01T00:00:00.000Z', inputTokens: 1, outputTokens: 1, code: 'ok' };
    const commit = { at: '2026-12-01T00:00:01.000Z', step: 'commit', code: 'CURATION_PINNED', leftOut: 1, reasons: [{ check: 'rule-pinned' }] };
    writeFileSync(join(env.curationDir, NAMES.curatorCallLog), `${JSON.stringify(call)}\n${JSON.stringify(commit)}\n`, { mode: 0o600 });

    expect(reportOf(env, doctorDeps(claude.dir)))
      .toMatchObject({ curator: 'CURATION_PINNED', lastAnswer: 'refused: the item is pinned' });
  });

  // TP-136 TP-155
  it('TP-136 TP-155 says why a project with no git anchor stays inactive', () => {
    const project = unwrap(archive.checkActiveProject(initializedRoot(false)));
    const found = unwrap(doctor(project, doctorDeps(tool().dir)));

    expect(found.anchor).toBe('NO_ANCHOR');
    expect(found.store).toEqual({ state: 'absent', check: 'ok' });
    expect(found.identity).toBeNull();
    expect(found.executable).toEqual({ check: 'NO_ANCHOR', version: null, versionCheck: 'skipped' });
  });

  // TP-136
  it('TP-136 reports pending forgets, purge debt, parked batches and files that curation did not write', () => {
    const { env, claude } = installedProject();
    raw(env, db => {
      db.prepare(`INSERT INTO pending_purges (token, session_id, created_ms, confirmed) VALUES ('token-0123456789ab', ?, ?, 0)`).run(SESSION, T0);
      db.exec('UPDATE identity SET debt = 1');
      db.prepare(`INSERT INTO parked_batches (session_id, from_seq, to_seq, code, parked_ms) VALUES (?, 1, 3, 'CURATION_TEXT', ?)`).run(SESSION, T0);
    });
    writeFileSync(join(env.curationDir, 'notes.txt'), 'user note', { mode: 0o600 });

    const found = reportOf(env, doctorDeps(claude.dir));

    expect(found.pending).toEqual({ forgetRows: 1, purgeDebt: true });
    expect(found.parkedBatches).toBe(1);
    expect(found.strayFiles).toBe(1);
  });

  // TP-136
  it('TP-136 reports a recursion guard variable that is set in the process', () => {
    const { env, claude } = installedProject();

    expect(reportOf(env, doctorDeps(claude.dir, { env: () => ({ PATH: claude.dir, [NAMES.internalEnv]: '1' }) })).strayRecursionGuard).toBe(true);
    expect(reportOf(env, doctorDeps(claude.dir)).strayRecursionGuard).toBe(false);
  });

  // TP-136
  it('TP-136 reports a store that is disabled, foreign or reached through a link, with codes only', () => {
    const { env, claude } = installedProject();
    good(uninstall(env.project, switchEnv()));
    expect(reportOf(env, doctorDeps(claude.dir)).identity).toEqual({ enabled: false, generation: 2, revision: 1 });

    raw(env, db => { db.prepare('UPDATE identity SET project = ?').run(OTHER_ID); });
    expect(reportOf(env, doctorDeps(claude.dir))).toMatchObject({
      store: { state: 'refused', check: 'UNTRUSTED_FILE' }, identity: null, pending: { forgetRows: 0, purgeDebt: false },
    });

    const moved = `${env.dbPath}.moved`;
    renameSync(env.dbPath, moved);
    symlinkSync(moved, env.dbPath);
    expect(reportOf(env, doctorDeps(claude.dir))).toMatchObject({
      guards: { database: 'UNTRUSTED_FILE' }, store: { state: 'refused', check: 'UNTRUSTED_FILE' },
    });
  });

  // TP-54 TP-136
  describe('TP-54 TP-136 the version probe runs only for a trusted executable', () => {
    it('probes the recorded file once and reports its version', () => {
      const { env, claude } = installedProject();
      const version = vi.fn(() => ok('2.1.7 (Claude Code)\n'));

      expect(reportOf(env, doctorDeps(claude.dir, { version })).executable).toEqual({ check: 'ok', version: '2.1.7', versionCheck: 'ok' });

      expect(version).toHaveBeenCalledExactlyOnceWith(env.project);
    });

    it('does not probe when no record exists, or when the file was replaced', () => {
      const version = vi.fn(() => ok('2.1.7\n'));
      const none = setup();
      expect(reportOf(none, doctorDeps('/nonexistent', { version })).executable).toEqual({
        check: 'NOT_FOUND', version: null, versionCheck: 'skipped',
      });

      const { env, claude } = installedProject();
      const other = join(claude.dir, 'other');
      writeFileSync(other, SCRIPT);
      chmodSync(other, 0o755);
      renameSync(other, claude.path);
      expect(reportOf(env, doctorDeps(claude.dir, { version })).executable).toEqual({
        check: 'UNTRUSTED_FILE', version: null, versionCheck: 'skipped',
      });
      expect(version).not.toHaveBeenCalled();
    });

    it.each([
      ['a probe that fails', () => err('IO_ERROR'), 'IO_ERROR'],
      ['output that is not a version number', () => ok('hello world\n'), 'BAD_INPUT'],
      ['a version number with trailing text', () => ok('2.1.7; run\n'), 'BAD_INPUT'],
    ])('reports %s as a code and no version', (_title, run, code) => {
      const { env, claude } = installedProject();

      expect(reportOf(env, doctorDeps(claude.dir, { version: run })).executable).toEqual({ check: 'ok', version: null, versionCheck: code });
    });
  });

  // TP-148
  describe('TP-148 doctor tells the state of the devflow switch and offers the manual command after a guard failure', () => {
    function withConfig(env: Env, mode = 0o644): string {
      mkdirSync(join(env.root, '.devflow'), { mode: 0o755 });
      const config = join(env.root, '.devflow', 'config.json');
      writeFileSync(config, '{"a": 1}\n', { mode });
      chmodSync(config, mode);
      return config;
    }

    it('reports ready before the switch runs, and decided with one undo row after it', () => {
      const { env, claude } = installedProject();
      withConfig(env);
      expect(reportOf(env, doctorDeps(claude.dir)).devflowSwitch).toEqual({ state: 'ready', refusal: null, manual: null, undoRows: 0 });

      good(disableDevflow(env.project, env.root, switchEnv()));

      expect(reportOf(env, doctorDeps(claude.dir)).devflowSwitch).toEqual({ state: 'decided', refusal: null, manual: null, undoRows: 1 });
    });

    it('offers the manual command when a guard refuses: a config that other accounts can write', () => {
      const { env, claude } = installedProject();
      withConfig(env, 0o666);

      expect(reportOf(env, doctorDeps(claude.dir)).devflowSwitch).toEqual({
        state: 'refused', refusal: 'unsafe-path', manual: MANUAL_DISABLE, undoRows: 0,
      });
    });

    it('offers the manual command for a config that git tracks', () => {
      const { env, claude } = installedProject();
      withConfig(env);
      runGit(env.root, ['add', '.devflow/config.json']);

      expect(reportOf(env, doctorDeps(claude.dir)).devflowSwitch).toMatchObject({ state: 'refused', refusal: 'tracked', manual: MANUAL_DISABLE });
    });

    it('offers the manual command for a checkout folder that is not in the project, and follows a subfolder to its checkout', () => {
      const { env, claude } = installedProject();
      withConfig(env);
      const elsewhere = emptyRoot(true);
      const sub = join(env.root, 'sub');
      mkdirSync(sub, { mode: 0o755 });

      expect(reportOf(env, doctorDeps(claude.dir, { env: () => ({ PATH: claude.dir, [NAMES.claudeProjectDirEnv]: elsewhere }) })).devflowSwitch)
        .toMatchObject({ state: 'refused', refusal: 'not-in-project', manual: MANUAL_DISABLE });
      expect(reportOf(env, doctorDeps(claude.dir, { env: () => ({ PATH: claude.dir, [NAMES.claudeProjectDirEnv]: sub }) })).devflowSwitch)
        .toMatchObject({ state: 'ready', manual: null });
    });

    it('changes no file and no store row, and writes no hook setting', () => {
      const { env, claude } = installedProject();
      withConfig(env);
      const before = snapshot(env);
      const config = readFileSync(join(env.root, '.devflow', 'config.json'), 'utf8');
      const folders = readdirSync(env.root).sort();

      reportOf(env, doctorDeps(claude.dir));

      expect(snapshot(env)).toEqual(before);
      expect(readFileSync(join(env.root, '.devflow', 'config.json'), 'utf8')).toBe(config);
      expect(readdirSync(env.root).sort()).toEqual(folders);
      expect(existsSync(join(env.root, NAMES.claudeDir))).toBe(false);
      expect(rows(env, 'SELECT root FROM devflow_undo')).toEqual([]);
    });
  });

  // TP-136
  describe('TP-136 doctor counts the recorded promotions that cannot finish, by reason', () => {
    it.each([
      ['missing', (folder: string) => { rmSync(folder, { recursive: true }); }],
      ['foreign', (folder: string) => { writeFileSync(join(folder, 'other.txt'), 'user file', { mode: 0o644 }); }],
      ['identity', (folder: string) => { renameSync(folder, `${folder}-moved`); mkdirSync(folder, { mode: 0o755 }); }],
      ['stale', (_folder: string, env?: Env) => { if (env !== undefined) raw(env, db => { db.exec('UPDATE items SET revision = revision + 1'); }); }],
    ] as const)('counts one %s conflict and changes nothing', (reason, arrange) => {
      const { env, claude } = installedProject();
      const folder = strandIntent(env);
      arrange(folder, env);
      const before = snapshot(env);

      const found = reportOf(env, doctorDeps(claude.dir));

      expect(found.promotions).toEqual({ check: 'ok', unfinished: 1, conflicts: { ...NO_CONFLICTS, [reason]: 1 } });
      expect(snapshot(env)).toEqual(before);
    });

    it('counts nothing for a folder that still waits for its file, and nothing for a promoted item', () => {
      const { env, claude } = installedProject();
      strandIntent(env);
      expect(reportOf(env, doctorDeps(claude.dir)).promotions).toEqual({ check: 'ok', unfinished: 1, conflicts: NO_CONFLICTS });

      raw(env, db => { db.exec(`UPDATE items SET state = 'promoted'`); });

      expect(reportOf(env, doctorDeps(claude.dir)).promotions).toEqual({ check: 'ok', unfinished: 0, conflicts: NO_CONFLICTS });
    });
  });
});

// ---- the lifecycle at the contract boundary ----

describe('the lifecycle at the contract boundary', () => {
  function lifecycleFor(pathValue: string, over: LifecycleOptions = {}): Lifecycle {
    return createLifecycle({
      env: () => ({ PATH: pathValue }), version: () => ok('2.1.7\n'), git, now: () => T0, busyMs: 500, clock: stoppedClock,
      nameSuffix: () => 'testsuffix', cwd: () => homedir(), ...over,
    });
  }

  it('runs install, doctor, validateExecutable, uninstall and purge as contract functions that return a plain Result', () => {
    const env = setup();
    const claude = tool();
    const lifecycle = lifecycleFor(claude.dir);

    expect(lifecycle.install(env.project)).toEqual(ok(undefined));
    const found = lifecycle.doctor(env.project);
    expect(found).not.toBeInstanceOf(Promise);
    expect(found).toMatchObject({ ok: true, value: { anchor: 'present', identity: { enabled: true, generation: 1 } } });
    expect(lifecycle.validateExecutable(env.project)).toMatchObject({ ok: true, value: { path: claude.path } });
    expect(lifecycle.uninstall(env.project)).toEqual(ok(undefined));
    expect(lifecycle.purgeParticipant.purge(env.project)).toEqual(ok(undefined));
    expect(existsSync(env.curationDir)).toBe(false);
    expect(existsSync(env.recordPath)).toBe(false);
  });

  it('maps every curation code to a contract code and keeps the contract codes as they are', () => {
    const env = setup();
    const lifecycle = lifecycleFor(tool().dir);
    expect(lifecycle.install(env.project).ok).toBe(true);
    raw(env, db => { db.prepare('UPDATE identity SET project = ?').run(OTHER_ID); });

    const codes = [
      lifecycle.install(env.project), lifecycle.uninstall(env.project), lifecycle.purgeParticipant.purge(env.project),
    ].map(result => (result.ok ? 'ok' : result.error.code));

    expect(codes).toEqual(['UNTRUSTED_FILE', 'UNTRUSTED_FILE', 'UNTRUSTED_FILE']);
    const none = setup();
    expect(lifecycleFor(tool(0o775).dir).install(none.project)).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    for (const code of codes) expect(ERROR_CODES).toContain(code);
  });

  // TP-135, TP-155
  it('leaves a project with no git anchor inactive: install and uninstall give ok and create nothing', () => {
    const root = initializedRoot(false);
    const project = unwrap(archive.checkActiveProject(root));
    const lifecycle = lifecycleFor(tool().dir);

    expect(lifecycle.install(project)).toEqual(ok(undefined));
    expect(lifecycle.uninstall(project)).toEqual(ok(undefined));
    expect(lifecycle.install(project)).toEqual(ok(undefined));

    expect(existsSync(join(root, NAMES.dataDir, NAMES.curationDir))).toBe(false);
  });

  it('maps a worker that cannot be stopped to LOCK_BUSY, and stops a live worker through the child port it was given', () => {
    const { env, claude } = installedProject();
    const store = good(openStore(env.project, { deadline: limit }));
    good(claimStore(store, { nowMs: T0, pid: 4242, generation: 1, reserveSlot: false, newToken: () => 'token-aaaaaaaaaaaaaaaa' }, limit));
    closeStore(store);

    expect(lifecycleFor(claude.dir).purgeParticipant.purge(env.project)).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    expect(existsSync(env.dbPath)).toBe(true);

    const children: ChildControl = { stopOwned: () => ok(undefined) };
    expect(lifecycleFor(claude.dir, { children }).purgeParticipant.purge(env.project)).toEqual(ok(undefined));
  });

  // TP-95
  it('has a forget participant that waits for the worker of a live claim, and fails with LOCK_BUSY when the claim stays', () => {
    const { env, claude } = installedProject();
    const store = good(openStore(env.project, { deadline: limit }));
    good(claimStore(store, { nowMs: T0, pid: 4242, generation: 1, reserveSlot: false, newToken: () => 'token-aaaaaaaaaaaaaaaa' }, limit));
    closeStore(store);
    let now = 0;
    const pauses: number[] = [];
    const held = createReleaseWait({ waitMs: 200, clock: () => now, pause: ms => { pauses.push(ms); now += ms; } });
    const session = 'a1b2c3d4-e5f6-4a78-8b9c-0d1e2f3a4b5c';

    const refused = lifecycleFor(claude.dir, { children: held }).forgetParticipant.prepare(env.project, [session]);

    expect(refused).toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    expect(pauses.length).toBeGreaterThan(0);
    expect(pauses.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(200);
    const rows = new DatabaseSync(env.dbPath);
    try {
      expect(rows.prepare('SELECT COUNT(*) AS n FROM pending_purges').get()).toEqual({ n: 0 });
    } finally {
      rows.close();
    }
    const released = createReleaseWait({ pause: () => raw(env, db => { db.exec('DELETE FROM claims'); }) });
    expect(lifecycleFor(claude.dir, { children: released }).forgetParticipant.prepare(env.project, [session]))
      .toMatchObject({ ok: true, value: { token: expect.any(String) } });
  });

  it('forgets with no live claim and waits for nobody when it is built with no child control', () => {
    const { env, claude } = installedProject();

    const prepared = lifecycleFor(claude.dir).forgetParticipant.prepare(env.project, ['a1b2c3d4-e5f6-4a78-8b9c-0d1e2f3a4b5c']);

    expect(prepared).toMatchObject({ ok: true, value: { token: expect.any(String) } });
  });

  it('reads the search path from the environment at the time of each call, not when the lifecycle is made', () => {
    const env = setup();
    const claude = tool();
    let current = '/nonexistent';
    const lifecycle = lifecycleFor('', { env: () => ({ PATH: current }) });

    expect(lifecycle.install(env.project)).toEqual(ok(undefined));
    expect(existsSync(env.recordPath)).toBe(false);
    current = claude.dir;
    expect(lifecycle.install(env.project)).toEqual(ok(undefined));
    expect(recordOf(env).path).toBe(claude.path);
  });
});
