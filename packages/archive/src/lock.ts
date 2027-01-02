import type { BigIntStats } from 'node:fs';
import { basename, dirname, isAbsolute, normalize } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { Deadline, MAINTENANCE_HOLD_MS } from './deadline.js';
import { checkAccess, checkFoldersAbove } from './access.js';
import { createPrivate, inspectPrivate } from './fsx.js';
import { archivePath, checkCommonDirFile, checkWriterFiles, guardPath, storePath } from './guards.js';
import { recheckProject } from './project.js';
import { exclusiveTransaction, exclusiveTransactionAsync } from './sqlite.js';
import { system } from './system.js';

const heldPaths = new Set<string>();
const MAX_WAIT_MS = 0x7fffffff;

export interface LockOptions {
  readonly clock?: () => number;
  readonly beforeBegin?: () => void;
  /** The run removes the store, so its own list does not count. */
  readonly removal?: boolean;
}

function emptyLock(path: string, create: boolean): Result<BigIntStats | undefined> {
  let stat = inspectPrivate(path, 'file');
  if (stat.ok && stat.value === undefined && create) {
    const made = createPrivate(path, '');
    if (!made.ok && made.error.code !== 'CONCURRENT_CHANGE') return made;
    stat = inspectPrivate(path, 'file');
    if (stat.ok && stat.value === undefined) return err('NOT_ACTIVE');
  }
  return stat.ok && stat.value !== undefined && stat.value.size !== 0n ? err('UNTRUSTED_FILE') : stat;
}

/** The checked lock file, before any open. A lock of this process that is already held gives `LOCK_BUSY`. */
function lockFile(path: string, waitMs: number, create: boolean): Result<BigIntStats> {
  if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS) return err('BAD_INPUT');
  if (heldPaths.has(path)) return err('LOCK_BUSY');
  const file = emptyLock(path, create);
  if (!file.ok) return file;
  return file.value === undefined ? err('NOT_FOUND') : ok(file.value);
}

function withEmptyLock<T>(
  path: string, waitMs: number, create: boolean, fn: () => Result<T>, beforeBegin?: () => void,
): Result<T> {
  const file = lockFile(path, waitMs, create);
  if (!file.ok) return file;
  heldPaths.add(path);
  try {
    return exclusiveTransaction(path, file.value, waitMs, () => {
      try { return fn(); } catch { return err('INTERNAL'); }
    }, beforeBegin);
  } finally {
    heldPaths.delete(path);
  }
}

async function withEmptyLockAsync<T>(
  path: string, waitMs: number, create: boolean, fn: () => Promise<Result<T>>,
): Promise<Result<T>> {
  const file = lockFile(path, waitMs, create);
  if (!file.ok) return file;
  heldPaths.add(path);
  try {
    return await exclusiveTransactionAsync(path, file.value, waitMs, async () => {
      try { return await fn(); } catch { return err('INTERNAL'); }
    });
  } finally {
    heldPaths.delete(path);
  }
}

function projectLockPath(p: ProjectRef, name: string, removal = false): Result<string> {
  const active = recheckProject(p);
  if (!active.ok) return active;
  const files = checkWriterFiles(p);
  if (!files.ok) return files;
  const above = checkFoldersAbove(p.storeDir);
  if (!above.ok) return above;
  // A store that others can read must still go away.
  const access = removal ? ok(undefined) : checkAccess(p.storeDir);
  if (!access.ok) return access;
  for (const suffix of ['', NAMES.journalSuffix, NAMES.walSuffix, NAMES.shmSuffix]) {
    const safe = guardPath(p, archivePath(name + suffix), 'write');
    if (!safe.ok) return safe;
  }
  return ok(storePath(p, archivePath(name)));
}

function underProjectLock<T>(
  p: ProjectRef, name: string, waitMs: number, create: boolean, fn: () => Result<T>, options?: LockOptions,
): Result<T> {
  const path = projectLockPath(p, name, options?.removal);
  if (!path.ok) return path;
  return withEmptyLock(path.value, waitMs, create, () => {
    if (!recheckProject(p).ok) return err('NOT_ACTIVE');
    const files = checkWriterFiles(p);
    return files.ok ? fn() : files;
  }, options?.beforeBegin);
}

export function withLock<T>(
  p: ProjectRef, waitMs: number, deadlineMs: number, fn: (deadline: Deadline) => Result<T>, options?: LockOptions,
): Result<T> {
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 0 || deadlineMs > MAINTENANCE_HOLD_MS) return err('BAD_INPUT');
  return underProjectLock(p, NAMES.lock, waitMs, true, () => {
    const deadline = Deadline.start(deadlineMs, options?.clock);
    return deadline.ok ? fn(deadline.value) : deadline;
  }, options);
}

export function withMaintLock<T>(p: ProjectRef, fn: () => Result<T>, options?: LockOptions): Result<T> {
  return underProjectLock(p, NAMES.maintenanceLock, 0, true, fn, options);
}

/**
 * `withMaintLock` for a run that waits on the redaction runner. `maint.db` stays held across the waits, to the end
 * of `fn`. The run takes the main lock only in its short synchronous steps.
 */
export async function withMaintLockAsync<T>(p: ProjectRef, fn: () => Promise<Result<T>>): Promise<Result<T>> {
  const path = projectLockPath(p, NAMES.maintenanceLock);
  if (!path.ok) return path;
  return withEmptyLockAsync(path.value, 0, true, async () => {
    if (!recheckProject(p).ok) return err('NOT_ACTIVE');
    const files = checkWriterFiles(p);
    return files.ok ? fn() : files;
  });
}

export function lockState(p: ProjectRef): Result<'held' | 'free'> {
  const state = underProjectLock(p, NAMES.lock, 0, false, () => ok('free' as const));
  if (state.ok) return state;
  if (state.error.code === 'LOCK_BUSY') return ok('held');
  return state.error.code === 'NOT_FOUND' ? ok('free') : state;
}

export function withFileLock<T>(path: string, waitMs: number, fn: () => Result<T>): Result<T> {
  if (!isAbsolute(path) || normalize(path) !== path) return err('UNTRUSTED_FILE');
  const dir = dirname(path);
  const name = basename(path);
  try {
    if (system.realPath(dir) !== dir) return err('UNTRUSTED_FILE');
  } catch {
    return err('UNTRUSTED_FILE');
  }
  if (name === NAMES.gitInstallLock && basename(dir) === NAMES.gitDir) {
    const file = checkCommonDirFile({ root: dirname(dir), commonDir: dir }, name);
    if (!file.ok) return file;
  } else if (name === NAMES.nonGitInstallLock) {
    const file = guardPath({ root: dir }, name, 'write');
    if (!file.ok) return file;
  } else {
    return err('UNTRUSTED_FILE');
  }
  for (const suffix of [NAMES.journalSuffix, NAMES.walSuffix, NAMES.shmSuffix]) {
    const file = inspectPrivate(path + suffix, 'file');
    if (!file.ok) return file;
  }
  return withEmptyLock(path, waitMs, true, fn);
}
