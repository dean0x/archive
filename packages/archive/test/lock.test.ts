import { existsSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { err, NAMES, ok } from '@internal/contract';
import { expect, it } from 'vitest';
import { initializedRoot, OTHER_ID, projectBytes, unwrap } from '../../../tests/helpers/archive-project.js';
import { spawnReadyChild, spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { archivePath } from '../src/guards.js';
import { lockState, withFileLock, withLock, withMaintLock } from '../src/lock.js';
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
  ], 'acquired\n', root);
  expect(await holder.ready).toBe(true);
  const result = withLock(p, 2_000, 2_000, () => ok(true), {
    beforeBegin: () => writeFileSync(signal, ''),
  });
  expect(await holder.exit).toBe(0);
  expect(result).toEqual(err('NOT_ACTIVE'));
  expect(withLock(unwrap(checkActiveProject(root)), 0, 2_000, () => ok(true))).toEqual(ok(true));
});
