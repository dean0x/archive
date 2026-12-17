import { chmodSync, existsSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import sqlite from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { NAMES, err, ok } from '@internal/contract';
import { afterEach, expect, it, vi } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { INSTALL_LOCK_WAIT_MS, installLockPath, withInstallLock, withPurgeLocks } from '../src/install/install-lock.js';
import { lockState, withMaintLock } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';

const childPath = fileURLToPath(new URL('../../../tests/helpers/lock-child.ts', import.meta.url));
const child = (root: string, action: string) => spawnWithStdin(
  process.execPath, ['--disable-warning=ExperimentalWarning', childPath, action], { input: '', cwd: root },
);
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(git: boolean): string {
  const root = initializedRoot(git);
  roots.push(root);
  return root;
}

// Each BEGIN EXCLUSIVE is one lock wait. Record the busy timeout of the connection that runs it.
// The constructor binding of node:sqlite cannot be replaced, so the spy sits on the shared prototype.
function recordExclusiveWaits(): unknown[] {
  const waits: unknown[] = [];
  const exec = sqlite.DatabaseSync.prototype.exec;
  vi.spyOn(sqlite.DatabaseSync.prototype, 'exec').mockImplementation(function (this: InstanceType<typeof sqlite.DatabaseSync>, sql: string) {
    if (sql === 'BEGIN EXCLUSIVE') waits.push(this.prepare('PRAGMA busy_timeout').get()?.timeout);
    return exec.call(this, sql);
  });
  return waits;
}

it('uses a path that depends only on the project, outside the data folder', () => {
  const git = project(true);
  const plain = project(false);
  expect(installLockPath(git)).toEqual(ok(join(git, NAMES.gitDir, NAMES.gitInstallLock)));
  expect(installLockPath(plain)).toEqual(ok(join(plain, NAMES.nonGitInstallLock)));
});

it('gives the same lock file when the caller has another TMPDIR', () => {
  const root = project(false);
  const saved = process.env['TMPDIR'];
  try {
    process.env['TMPDIR'] = join(root, 'one');
    const first = installLockPath(root);
    process.env['TMPDIR'] = join(root, 'two');
    expect(installLockPath(root)).toEqual(first);
  } finally {
    if (saved === undefined) delete process.env['TMPDIR'];
    else process.env['TMPDIR'] = saved;
  }
});

it.each([true, false])('creates the lock file with mode 0600 after the guards, and runs the work (Git: %s)', git => {
  const root = project(git);
  const path = unwrap(installLockPath(root));
  expect(existsSync(path)).toBe(false);
  expect(withInstallLock(root, () => { expect(existsSync(path)).toBe(true); return ok('done'); })).toEqual(ok('done'));
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(path).size).toBe(0);
});

it.each([true, false])('keeps a second process out while it holds the lock (Git: %s)', git => {
  const root = project(git);
  let probe: ReturnType<typeof child> | undefined;
  expect(withInstallLock(root, () => {
    probe = child(root, git ? 'git-install' : 'plain-install');
    return ok(undefined);
  })).toEqual(ok(undefined));
  expect(probe).toMatchObject({ kind: 'clean', stdout: JSON.stringify(err('LOCK_BUSY')) });
});

it('waits two seconds of busy time for the install lock, once', () => {
  const root = project(false);
  const waits = recordExclusiveWaits();
  expect(withInstallLock(root, () => ok(true))).toEqual(ok(true));
  expect(waits).toEqual([INSTALL_LOCK_WAIT_MS]);
  expect(INSTALL_LOCK_WAIT_MS).toBe(2_000);
});

it('gives LOCK_BUSY at once for a second hold in the same process', () => {
  const root = project(false);
  const result = withInstallLock(root, () => withInstallLock(root, () => ok('inner')));
  expect(result).toEqual(err('LOCK_BUSY'));
});

const PLANTED = [
  { name: 'a link', plant: (path: string, root: string) => { writeFileSync(join(root, 'target'), ''); symlinkSync(join(root, 'target'), path); } },
  { name: 'a wrong mode', plant: (path: string) => { writeFileSync(path, ''); chmodSync(path, 0o644); } },
  { name: 'a folder', plant: (path: string) => mkdirSync(path, { mode: 0o700 }) },
];

it.each(PLANTED.flatMap(item => [true, false].map(git => ({ ...item, git }))))(
  'gives UNTRUSTED_FILE for $name as the install lock file (Git: $git) and runs no work',
  ({ plant, git }) => {
    const root = project(git);
    plant(unwrap(installLockPath(root)), root);
    let ran = false;
    expect(withInstallLock(root, () => { ran = true; return ok(undefined); })).toEqual(err('UNTRUSTED_FILE'));
    expect(ran).toBe(false);
  },
);

it('holds the maintenance lock and the main lock, in that order, for the whole purge work', () => {
  const root = project(false);
  const p = unwrap(checkActiveProject(root));
  const waits = recordExclusiveWaits();
  const result = withPurgeLocks(p, () => {
    expect(lockState(p)).toEqual(ok('held'));
    expect(withMaintLock(p, () => ok(true))).toEqual(err('LOCK_BUSY'));
    return ok('purged');
  });
  expect(result).toEqual(ok('purged'));
  // The first wait is the maintenance lock with no wait. The second is the main lock with two seconds.
  expect(waits.slice(0, 2)).toEqual([0, 2_000]);
  expect(lockState(p)).toEqual(ok('free'));
  expect(withMaintLock(p, () => ok(true))).toEqual(ok(true));
});
