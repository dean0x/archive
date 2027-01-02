import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { CAPTURE_HOLD_MS, MAINTENANCE_HOLD_MS } from '../deadline.js';
import { gitCommonDir } from '../git.js';
import { withFileLock, withLock, withMaintLock } from '../lock.js';

/** A second `init` or `uninstall` waits this long for the install lock (contract 9.1). It counts SQLite busy time. */
export const INSTALL_LOCK_WAIT_MS = 2_000;
/** `uninstall --purge` waits this long for the main lock (contract 7.5). */
export const PURGE_LOCK_WAIT_MS = 2_000;
/** `uninstall` waits this long for the last write of a worker. */
export const UNINSTALL_LOCK_WAIT_MS = 2_000;

/**
 * The install lock file. It depends only on the project: `<git common dir>/archive-install.lock` for git and
 * `<root>/.archive-install.lock` for non-git. Both lie outside the data folder, so a purge keeps them.
 */
export function installLockPath(root: string): Result<string> {
  const git = gitCommonDir(root);
  if (!git.ok) return git;
  return ok(git.value === null ? join(root, NAMES.nonGitInstallLock) : join(git.value, NAMES.gitInstallLock));
}

/** Hold the install lock while `fn` runs. The lock file and its folder pass the guards before any write. */
export function withInstallLock<T>(root: string, fn: () => Result<T>): Result<T> {
  if (typeof root !== 'string') return err('BAD_INPUT');
  const path = installLockPath(root);
  return path.ok ? withFileLock(path.value, INSTALL_LOCK_WAIT_MS, fn) : path;
}

/**
 * Take the main lock one time, after the install record is gone. A write of a worker asks for the record under this
 * lock, so each write that asked before the record went has ended now, and each later one is refused.
 */
export function waitForWrites(p: ProjectRef): Result<void> {
  return withLock(p, UNINSTALL_LOCK_WAIT_MS, CAPTURE_HOLD_MS, () => ok(undefined));
}

/**
 * The two locks that a purge holds after the install lock (contract 7.5): `maint.db` with no wait, then the main lock
 * with a 2 s wait. Both stay held until `fn` returns.
 */
export function withPurgeLocks<T>(p: ProjectRef, fn: () => Result<T>): Result<T> {
  const options = { removal: true };
  return withMaintLock(p, () => withLock(p, PURGE_LOCK_WAIT_MS, MAINTENANCE_HOLD_MS, () => fn(), options), options);
}
