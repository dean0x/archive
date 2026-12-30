import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import type { BigIntStats } from 'node:fs';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { descriptorStat, inspectPrivate, openFileDescriptors, readPrivateHead, sameFile } from './fsx.js';

function sqliteError(cause: unknown): Result<never> {
  if (typeof cause === 'object' && cause !== null && 'errcode' in cause && typeof cause.errcode === 'number') {
    const primary = cause.errcode & 0xff;
    // A read-only connection cannot roll back the hot journal that a killed writer left. The next write open does it,
    // so the caller tries again later.
    if (primary === 5 || primary === 6 || primary === 8) return err('LOCK_BUSY');
  }
  return err('IO_ERROR');
}

const MATCH_LISTS = 5;

/** Wait for 1 ms without a timer. */
function shortPause(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
}

/** One list of the open files: the descriptor of the inspected file, and whether it is the only new file. */
function listNewFiles(
  before: ReadonlyMap<number, BigIntStats>, expected: BigIntStats,
): Result<{ readonly fd: number; readonly alone: boolean }> {
  const after = openFileDescriptors();
  if (!after.ok) return after;
  let matched: number | undefined;
  let count = 0;
  for (const [fd, stat] of after.value) {
    const prior = before.get(fd);
    if (prior !== undefined && sameFile(prior, stat).value) continue;
    count += 1;
    if (sameFile(stat, expected).value) matched = fd;
  }
  return matched === undefined ? err('NOT_ACTIVE') : ok({ fd: matched, alone: count === 1 });
}

/**
 * The descriptor of a connection, which proves that the connection holds the inspected file open: it must be the one
 * new regular file of the process. No new inspected file refuses at once. A list that also holds another new file
 * proves nothing, because another thread can have a file open for a moment. The list is then read again while the same
 * connection stays open. A file that the connection holds is in each list. The result is `LOCK_BUSY` when no list
 * shows the inspected file alone. This holds only while no other thread of the process opens the inspected file.
 */
export function connectionDescriptor(
  before: ReadonlyMap<number, BigIntStats>, expected: BigIntStats, pause: () => void = shortPause,
): Result<number> {
  for (let list = 1; list <= MATCH_LISTS; list += 1) {
    const found = listNewFiles(before, expected);
    if (!found.ok) return found;
    if (found.value.alone) return ok(found.value.fd);
    if (list < MATCH_LISTS) pause();
  }
  return err('LOCK_BUSY');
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

interface ExclusiveHold {
  /** Roll back and close. A failure of either gives `IO_ERROR`. */
  release(): Result<void>;
}

/** Take the exclusive transaction of a lock file. A refused hold is already released. */
function acquireExclusive(
  path: string, expected: BigIntStats, waitMs: number, beforeBegin?: () => void,
): Result<ExclusiveHold> {
  const opened = openFileDescriptors();
  if (!opened.ok) return opened;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { timeout: waitMs, allowExtension: false });
  } catch (cause) {
    return sqliteError(cause);
  }
  let refusal: Result<never> | undefined;
  let begun = false;
  try {
    const fd = connectionDescriptor(opened.value, expected);
    if (!fd.ok) {
      refusal = fd;
    } else {
      beforeBegin?.();
      const started = beginExclusive(db, path, fd.value);
      if (!started.ok) {
        refusal = started;
      } else {
        begun = true;
        const identity = verifyIdentity(path, fd.value);
        if (!identity.ok) refusal = identity;
        else if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') refusal = err('UNTRUSTED_FILE');
      }
    }
  } catch (cause) {
    refusal = sqliteError(cause);
  }
  const release = (): Result<void> => {
    let released: Result<void> = ok(undefined);
    try {
      // ROLLBACK keeps a new lock file empty.
      if (begun) db.exec('ROLLBACK');
    } catch {
      released = err('IO_ERROR');
    } finally {
      try { db.close(); } catch { released = err('IO_ERROR'); }
    }
    return released;
  };
  if (refusal === undefined) return ok({ release });
  const released = release();
  return released.ok ? refusal : released;
}

/** The caller guards ancestors and supplies the inode of an existing empty file. */
export function exclusiveTransaction<T>(
  path: string, expected: BigIntStats, waitMs: number, fn: () => Result<T>, beforeBegin?: () => void,
): Result<T> {
  const held = acquireExclusive(path, expected, waitMs, beforeBegin);
  if (!held.ok) return held;
  let result: Result<T>;
  try {
    result = fn();
  } catch (cause) {
    result = sqliteError(cause);
  }
  const released = held.value.release();
  return released.ok ? result : released;
}

/**
 * `exclusiveTransaction` for a holder that waits on other work, such as the redaction runner. The connection stays
 * open across the waits, so the hold lasts to the end of `fn`.
 */
export async function exclusiveTransactionAsync<T>(
  path: string, expected: BigIntStats, waitMs: number, fn: () => Promise<Result<T>>, beforeBegin?: () => void,
): Promise<Result<T>> {
  const held = acquireExclusive(path, expected, waitMs, beforeBegin);
  if (!held.ok) return held;
  let result: Result<T>;
  try {
    result = await fn();
  } catch (cause) {
    result = sqliteError(cause);
  }
  const released = held.value.release();
  return released.ok ? result : released;
}

export type SqlValue = string | number | bigint | null | Uint8Array;
export type SqlRow = Readonly<Record<string, SqlValue>>;

export interface Statement {
  /** The number of rows that the statement changed. */
  run(...params: readonly SqlValue[]): Result<number>;
  all(...params: readonly SqlValue[]): Result<readonly SqlRow[]>;
  get(...params: readonly SqlValue[]): Result<SqlRow | undefined>;
}

export interface Database {
  exec(sql: string): Result<void>;
  prepare(sql: string): Result<Statement>;
  /** A write transaction commits if `fn` is ok and rolls back if not. A read transaction always rolls back. */
  transaction<T>(mode: 'read' | 'write', fn: () => Result<T>): Result<T>;
  close(): Result<void>;
}

export interface OpenOptions {
  readonly readOnly: boolean;
  /** The SQLite busy timeout in milliseconds. A wait that runs out gives `LOCK_BUSY`. */
  readonly waitMs: number;
}

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0');
const HEADER_BYTES = 20;

function attempt<T>(run: () => Result<T>): Result<T> {
  try {
    return run();
  } catch (cause) {
    return sqliteError(cause);
  }
}

function wrapStatement(statement: StatementSync): Statement {
  return {
    run: (...params) => attempt(() => ok(Number(statement.run(...params).changes))),
    all: (...params) => attempt(() => ok(statement.all(...params))),
    get: (...params) => attempt(() => ok(statement.get(...params))),
  };
}

function runTransaction<T>(db: DatabaseSync, mode: 'read' | 'write', fn: () => Result<T>): Result<T> {
  let result: Result<T> = err('INTERNAL');
  let begun = false;
  try {
    db.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
    begun = true;
    result = fn();
    if (mode === 'write' && result.ok) {
      db.exec('COMMIT');
      begun = false;
    }
  } catch (cause) {
    result = sqliteError(cause);
  } finally {
    try {
      if (begun) db.exec('ROLLBACK');
    } catch {
      result = err('IO_ERROR');
    }
  }
  return result;
}

function wrapDatabase(db: DatabaseSync): Database {
  return {
    exec: sql => attempt(() => { db.exec(sql); return ok(undefined); }),
    prepare: sql => attempt(() => ok(wrapStatement(db.prepare(sql)))),
    transaction: (mode, fn) => runTransaction(db, mode, fn),
    close: () => attempt(() => { db.close(); return ok(undefined); }),
  };
}

/**
 * A database file keeps its journal mode in its header. A file in write-ahead log mode would make SQLite create
 * `-wal` and `-shm` files at the first read, so the header is checked before the open.
 */
function rollbackJournalOnly(path: string): Result<void> {
  const head = readPrivateHead(path, HEADER_BYTES);
  if (!head.ok) return head;
  if (head.value.length === 0) return ok(undefined);
  if (head.value.length < HEADER_BYTES || !head.value.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)) return err('IO_ERROR');
  return head.value[18] === 1 && head.value[19] === 1 ? ok(undefined) : err('UNTRUSTED_FILE');
}

function checkOpened(
  db: DatabaseSync, path: string, before: ReadonlyMap<number, BigIntStats>, expected: BigIntStats, options: OpenOptions,
): Result<void> {
  const fd = connectionDescriptor(before, expected);
  if (!fd.ok) return err(fd.error.code === 'LOCK_BUSY' ? 'LOCK_BUSY' : 'UNTRUSTED_FILE');
  const opened = descriptorStat(fd.value);
  const current = inspectPrivate(path, 'file');
  if (!opened.ok || !current.ok || !sameFile(opened.value, current.value).value) return err('UNTRUSTED_FILE');
  return attempt(() => {
    // Views and triggers of a foreign schema may not call unsafe functions.
    db.exec('PRAGMA trusted_schema = OFF');
    if (options.readOnly) db.exec('PRAGMA query_only = ON');
    return db.prepare('PRAGMA journal_mode').get()?.journal_mode === 'delete' ? ok(undefined) : err('UNTRUSTED_FILE');
  });
}

/**
 * Open a data file. The caller passes the checked stat of the file (`inspectPrivate`) and guards its sidecar names.
 * The open fails closed if the descriptor of the connection is not that file, or if the file is not in rollback
 * journal mode. It gives `LOCK_BUSY` if other open files of the process hide which descriptor is the connection.
 */
export function openDatabase(path: string, expected: BigIntStats, options: OpenOptions): Result<Database> {
  const header = rollbackJournalOnly(path);
  if (!header.ok) return header;
  const before = openFileDescriptors();
  if (!before.ok) return before;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { timeout: options.waitMs, readOnly: options.readOnly, allowExtension: false });
  } catch (cause) {
    const gone = inspectPrivate(path, 'file');
    return gone.ok && gone.value === undefined ? err('NOT_FOUND') : sqliteError(cause);
  }
  const checked = checkOpened(db, path, before.value, expected, options);
  if (checked.ok) return ok(wrapDatabase(db));
  try { db.close(); } catch { /* The result of the check stands. */ }
  return checked;
}
