import { DatabaseSync } from 'node:sqlite';
import type { BigIntStats } from 'node:fs';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { descriptorStat, inspectPrivate, openFileDescriptors, sameFile } from './fsx.js';

function sqliteError(cause: unknown): Result<never> {
  if (typeof cause === 'object' && cause !== null && 'errcode' in cause && typeof cause.errcode === 'number') {
    const primary = cause.errcode & 0xff;
    if (primary === 5 || primary === 6) return err('LOCK_BUSY');
  }
  return err('IO_ERROR');
}

function connectionDescriptor(before: ReadonlyMap<number, BigIntStats>, expected: BigIntStats): Result<number> {
  const after = openFileDescriptors();
  if (!after.ok) return after;
  let matched: number | undefined;
  for (const [fd, stat] of after.value) {
    const prior = before.get(fd);
    if (prior !== undefined && sameFile(prior, stat).value) continue;
    if (matched !== undefined || !sameFile(stat, expected).value) return err('NOT_ACTIVE');
    matched = fd;
  }
  return matched === undefined ? err('NOT_ACTIVE') : ok(matched);
}

function verifyIdentity(path: string, fd: number): Result<void> {
  const locked = descriptorStat(fd);
  const pathStat = inspectPrivate(path, 'file');
  if (!locked.ok || !pathStat.ok || locked.value.size !== 0n || !sameFile(locked.value, pathStat.value).value) {
    return err('NOT_ACTIVE');
  }
  return ok(undefined);
}

function beginExclusive(db: DatabaseSync, path: string, fd: number): Result<void> {
  try {
    db.exec('BEGIN EXCLUSIVE');
    return ok(undefined);
  } catch (cause) {
    // A purge removes the lock file while a waiter waits, and SQLite then reports an I/O error. A waiter whose file
    // left its path is not a worker of this project any more.
    const failure = sqliteError(cause);
    const waited = !failure.ok && failure.error.code === 'LOCK_BUSY';
    return waited || verifyIdentity(path, fd).ok ? failure : err('NOT_ACTIVE');
  }
}

/** The caller guards ancestors and supplies the inode of an existing empty file. */
export function exclusiveTransaction<T>(
  path: string, expected: BigIntStats, waitMs: number, fn: () => Result<T>, beforeBegin?: () => void,
): Result<T> {
  const opened = openFileDescriptors();
  if (!opened.ok) return opened;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { timeout: waitMs, allowExtension: false });
  } catch (cause) {
    return sqliteError(cause);
  }
  let result: Result<T> = err('INTERNAL');
  let begun = false;
  try {
    const fd = connectionDescriptor(opened.value, expected);
    if (!fd.ok) {
      result = fd;
    } else {
      beforeBegin?.();
      const started = beginExclusive(db, path, fd.value);
      if (!started.ok) {
        result = started;
      } else {
        begun = true;
        const identity = verifyIdentity(path, fd.value);
        if (!identity.ok) result = identity;
        else if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') result = err('UNTRUSTED_FILE');
        else result = fn();
      }
    }
  } catch (cause) {
    result = sqliteError(cause);
  } finally {
    try {
      // ROLLBACK keeps a new lock file empty.
      if (begun) db.exec('ROLLBACK');
    } catch {
      result = err('IO_ERROR');
    } finally {
      try { db.close(); } catch { result = err('IO_ERROR'); }
    }
  }
  return result;
}
