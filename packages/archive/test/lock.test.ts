import fs, { closeSync, existsSync, fstatSync, openSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { err, NAMES, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initializedRoot, OTHER_ID, projectBytes, unwrap } from '../../../tests/helpers/archive-project.js';
import { spawnReadyChild, spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { archivePath } from '../src/guards.js';
import { lockState, withFileLock, withLock, withMaintLock, withMaintLockAsync } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';

const childPath = fileURLToPath(new URL('../../../tests/helpers/lock-child.ts', import.meta.url));
const child = (root: string, action: string) => spawnWithStdin(
  process.execPath, ['--disable-warning=ExperimentalWarning', childPath, action],
  { input: '', cwd: root },
);

it('holds an exclusive lock against a second process and leaves no data', () => {
  const root = initializedRoot();
  const p = unwrap(checkActiveProject(root));
  expect(lockState(p)).toEqual(ok('free'));
  expect(existsSync(join(root, archivePath(NAMES.lock)))).toBe(false);
  expect(withLock(p, 0, 2_000, deadline => {
    expect(deadline.expired()).toEqual(ok(false));
    expect(lockState(p)).toEqual(ok('held'));
    const probe = child(root, 'main');
    expect(probe).toMatchObject({ kind: 'clean', stdout: JSON.stringify(err('LOCK_BUSY')) });
    return ok('done');
  })).toEqual(ok('done'));
  expect(readFileSync(join(root, archivePath(NAMES.lock)))).toHaveLength(0);
  expect(lockState(p)).toEqual(ok('free'));
});

it('never admits a second child while a child holds the main lock', async () => {
  const root = initializedRoot();
  const holder = spawnReadyChild(process.execPath, [childPath, 'hold-main', 'trace'], 'acquired\n', root);
  expect(await holder.ready).toBe(true);
  const contender = spawnReadyChild(process.execPath, [childPath, 'contend-main'], 'blocked\n', root);
  const blocked = await contender.ready;
  writeFileSync(join(root, 'release-lock-fixture'), '');
  expect(await holder.exit).toBe(0);
  expect(await contender.exit).toBe(0);
  expect(blocked).toBe(true);
});

it('releases the OS lock after a process dies inside its hold', () => {
  const root = initializedRoot();
  const p = unwrap(checkActiveProject(root));
  expect(child(root, 'crash')).toMatchObject({ kind: 'failed', signal: 'SIGKILL', stdout: 'acquired\n' });
  expect(withLock(p, 0, 2_000, () => ok(true))).toEqual(ok(true));
});

it('blocks maintenance peers and does not use the main lock for the whole run', () => {
  const root = initializedRoot();
  const p = unwrap(checkActiveProject(root));
  expect(withMaintLock(p, () => {
    expect(child(root, 'maint')).toMatchObject({ kind: 'clean', stdout: JSON.stringify(err('LOCK_BUSY')) });
    return withLock(p, 0, 2_000, () => ok(true));
  })).toEqual(ok(true));
});

it.each([false, true])('serializes on the install lock outside the data directory (Git: %s)', git => {
  const root = initializedRoot(git);
  const path = git ? join(root, NAMES.gitDir, NAMES.gitInstallLock) : join(root, NAMES.nonGitInstallLock);
  let probe: ReturnType<typeof child> | undefined;
  expect(withFileLock(path, 0, () => {
    probe = child(root, git ? 'git-install' : 'plain-install');
    return ok(undefined);
  })).toEqual(ok(undefined));
  expect(probe).toMatchObject({ kind: 'clean', stdout: JSON.stringify(err('LOCK_BUSY')) });
});

it('does not open a lock if a writer file fails a guard', () => {
  const root = initializedRoot();
  const p = unwrap(checkActiveProject(root));
  symlinkSync(join(root, NAMES.dataDir, NAMES.project), join(root, archivePath(NAMES.state)));
  expect(withLock(p, 0, 2_000, () => ok(true))).toEqual(err('UNTRUSTED_FILE'));
  expect(withMaintLock(p, () => ok(true))).toEqual(err('UNTRUSTED_FILE'));
});

it('refuses a replacement lock inode after the connection opens', () => {
  const root = initializedRoot();
  const p = unwrap(checkActiveProject(root));
  const path = join(root, archivePath(NAMES.lock));
  let ran = false;
  const result = withLock(p, 0, 2_000, () => { ran = true; return ok(undefined); }, {
    beforeBegin: () => {
      renameSync(path, `${path}-old-fixture`);
      writeFileSync(path, '', { mode: 0o600 });
    },
  });
  expect(result).toEqual(err('NOT_ACTIVE'));
  expect(ran).toBe(false);
});

it('refuses a new project id after the connection opens', () => {
  const root = initializedRoot();
  const p = unwrap(checkActiveProject(root));
  const file = join(root, NAMES.dataDir, NAMES.project);
  const result = withLock(p, 0, 2_000, () => ok(true), {
    beforeBegin: () => writeFileSync(file, projectBytes(OTHER_ID)),
  });
  expect(result).toEqual(err('NOT_ACTIVE'));
  expect(withLock(unwrap(checkActiveProject(root)), 0, 2_000, () => ok(true))).toEqual(ok(true));
});

it('releases the transaction when an operation throws', () => {
  const p = unwrap(checkActiveProject(initializedRoot()));
  expect(withLock(p, 0, 2_000, () => { throw new Error('not public'); })).toEqual(err('INTERNAL'));
  expect(lockState(p)).toEqual(ok('free'));
});

it('stops an open waiter when the holder replaces the project before release', async () => {
  const root = initializedRoot();
  const p = unwrap(checkActiveProject(root));
  const signal = join(root, 'waiter-ready-fixture');
  const holder = spawnReadyChild(process.execPath, [
    '--disable-warning=ExperimentalWarning', childPath, 'replace-while-held', projectBytes(OTHER_ID),
  ], 'acquired\n', root, 20_000);
  expect(await holder.ready).toBe(true);
  const result = withLock(p, 2_000, 2_000, () => ok(true), {
    beforeBegin: () => writeFileSync(signal, ''),
  });
  expect(await holder.exit).toBe(0);
  expect(result).toEqual(err('NOT_ACTIVE'));
  expect(withLock(unwrap(checkActiveProject(root)), 0, 2_000, () => ok(true))).toEqual(ok(true));
});

it('stops an open waiter with NOT_ACTIVE when the holder purges the data folder and starts a new project', async () => {
  const root = initializedRoot();
  const p = unwrap(checkActiveProject(root));
  const signal = join(root, 'waiter-ready-fixture');
  const holder = spawnReadyChild(process.execPath, [
    '--disable-warning=ExperimentalWarning', childPath, 'purge-then-init',
  ], 'acquired\n', root, 20_000);
  expect(await holder.ready).toBe(true);
  let ran = false;
  const result = withLock(p, 2_000, 2_000, () => { ran = true; return ok(true); }, {
    beforeBegin: () => writeFileSync(signal, ''),
  });
  expect(await holder.exit).toBe(0);
  expect(result).toEqual(err('NOT_ACTIVE'));
  expect(ran).toBe(false);
  expect(unwrap(checkActiveProject(root)).projectId).not.toBe(p.projectId);
  // The stopped waiter wrote nothing into the new project.
  expect(readdirSync(join(root, NAMES.dataDir, NAMES.archiveDir))).toEqual([]);
});

const hostLists = process.platform === 'darwin' || process.platform === 'linux';
const fdDir = process.platform === 'darwin' ? '/dev/fd' : '/proc/self/fd';
const extraDescriptors: number[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const fd of extraDescriptors.splice(0)) closeSync(fd);
});

function lockFixture() {
  const root = initializedRoot();
  return { root, p: unwrap(checkActiveProject(root)), path: join(root, archivePath(NAMES.lock)) };
}

/** The first descriptor listing of a transaction stays real. The second listing is the one under test. */
function changeSecondListing(change: (list: () => string[]) => string[]): void {
  const read = fs.readdirSync;
  const list = () => read(fdDir);
  let calls = 0;
  vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike, ...rest: never[]) => {
    if (target !== fdDir) return read(target, ...rest);
    calls += 1;
    return calls === 2 ? change(list) : list();
  }) as typeof fs.readdirSync);
  syncBuiltinESMExports();
}

function opensFile(name: string, path: string): boolean {
  try {
    const open = fstatSync(Number(name));
    const file = statSync(path);
    return open.ino === file.ino && open.dev === file.dev;
  } catch {
    return false;
  }
}

/** `began` is true if the transaction got past the descriptor check and reached its start. */
function attempt(p: ProjectRef) {
  const seen = { ran: false, began: false };
  const result = withLock(p, 0, 2_000, () => { seen.ran = true; return ok(true); }, {
    beforeBegin: () => { seen.began = true; },
  });
  return { result, ...seen };
}

describe.runIf(hostLists)('the check of the connection descriptor', () => {
  it('refuses a connection whose descriptor is missing from the second listing', () => {
    const { p, path } = lockFixture();
    changeSecondListing(list => list().filter(name => !opensFile(name, path)));
    expect(attempt(p)).toEqual({ result: err('NOT_ACTIVE'), ran: false, began: false });
  });

  // A file that stays open next to the lock file never leaves it alone in a listing, so the refusal is `LOCK_BUSY`.
  it.each([
    { case: 'an unrelated regular file appears next to it', file: NAMES.project, hideConnection: false, code: 'LOCK_BUSY' },
    { case: 'a second descriptor of the lock file appears next to it', file: NAMES.lock, hideConnection: false, code: 'LOCK_BUSY' },
    { case: 'an unrelated regular file appears in its place', file: NAMES.project, hideConnection: true, code: 'NOT_ACTIVE' },
  ] as const)('refuses a connection if $case in the second listing', ({ file, hideConnection, code }) => {
    const { root, p, path } = lockFixture();
    const target = file === NAMES.lock ? path : join(root, NAMES.dataDir, file);
    changeSecondListing(list => {
      extraDescriptors.push(openSync(target, 'r'));
      return hideConnection ? list().filter(name => !opensFile(name, path)) : list();
    });
    expect(attempt(p)).toEqual({ result: err(code), ran: false, began: false });
  });
});

it('refuses a lock file that holds data once the transaction has begun', () => {
  const { root, p, path } = lockFixture();
  const seed = join(root, 'seed-fixture.db');
  const database = new DatabaseSync(seed);
  database.exec('CREATE TABLE seed (id INTEGER)');
  database.close();
  const bytes = readFileSync(seed);
  let ran = false;
  const result = withLock(p, 0, 2_000, () => { ran = true; return ok(true); }, {
    beforeBegin: () => writeFileSync(path, bytes),
  });
  expect(result).toEqual(err('NOT_ACTIVE'));
  expect(ran).toBe(false);
});

it('refuses a connection whose journal mode is not delete', () => {
  const { p, path } = lockFixture();
  const exec = DatabaseSync.prototype.exec;
  vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
    if (sql === 'BEGIN EXCLUSIVE') exec.call(this, 'PRAGMA journal_mode = MEMORY');
    return exec.call(this, sql);
  });
  let ran = false;
  expect(withLock(p, 0, 2_000, () => { ran = true; return ok(true); })).toEqual(err('UNTRUSTED_FILE'));
  expect(ran).toBe(false);
  expect(readFileSync(path)).toHaveLength(0);
});

it('holds maint.db across the waits of an async run, against a second process and this one, and frees it after', async () => {
  const root = initializedRoot();
  const p = unwrap(checkActiveProject(root));
  const held = await withMaintLockAsync(p, async () => {
    await new Promise(resolve => setTimeout(resolve, 5));
    const probe = child(root, 'maint');
    await new Promise(resolve => setTimeout(resolve, 5));
    return ok({ probe, here: withMaintLock(p, () => ok(true)) });
  });
  expect(unwrap(held)).toEqual({
    probe: expect.objectContaining({ kind: 'clean', stdout: JSON.stringify(err('LOCK_BUSY')) }),
    here: err('LOCK_BUSY'),
  });
  expect(child(root, 'maint')).toMatchObject({ kind: 'clean', stdout: JSON.stringify(ok(true)) });
});

it('releases maint.db when an async run throws and reports INTERNAL', async () => {
  const p = unwrap(checkActiveProject(initializedRoot()));
  expect(await withMaintLockAsync(p, () => Promise.reject(new Error('fixture crash')))).toEqual(err('INTERNAL'));
  expect(withMaintLock(p, () => ok(true))).toEqual(ok(true));
});

it('does not open the async maintenance lock if a writer file fails a guard', async () => {
  const root = initializedRoot();
  const p = unwrap(checkActiveProject(root));
  symlinkSync(join(root, NAMES.dataDir, NAMES.project), join(root, archivePath(NAMES.maintenanceLock)));
  let ran = false;
  expect(await withMaintLockAsync(p, () => { ran = true; return Promise.resolve(ok(true)); })).toEqual(err('UNTRUSTED_FILE'));
  expect(ran).toBe(false);
});
