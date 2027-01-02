import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import type { BigIntStats } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import {
  descriptorStat, inspectPrivate, inspectSource, openFileDescriptors, readPrivateHead, readSourceHead, sameFile,
} from './fsx.js';
import { system } from './system.js';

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

/** The status of the file that a connection holds open. */
type HeldFile = () => Result<BigIntStats>;
type OpenFiles = ReadonlyMap<number, BigIntStats>;

const openFilesNow = (): Result<OpenFiles> => system.openFilesFolder === undefined ? ok(new Map()) : openFileDescriptors();

/**
 * The proof that a connection holds the inspected file. Windows lists no open files, but it refuses to move or delete a
 * file that SQLite has open, and each folder above it. So the path names the file of the connection from the open on.
 */
function heldFile(before: OpenFiles, path: string, expected: BigIntStats): Result<HeldFile> {
  if (system.openFilesFolder !== undefined) {
    const fd = connectionDescriptor(before, expected);
    return fd.ok ? ok(() => descriptorStat(fd.value)) : fd;
  }
  const held: HeldFile = () => {
    const now = inspectPrivate(path, 'file');
    return now.ok && now.value !== undefined ? ok(now.value) : err('NOT_ACTIVE');
  };
  const now = held();
  return now.ok && sameFile(now.value, expected).value ? ok(held) : err('NOT_ACTIVE');
}

function verifyIdentity(path: string, held: HeldFile): Result<void> {
  const locked = held();
  const pathStat = inspectPrivate(path, 'file');
  if (!locked.ok || !pathStat.ok || locked.value.size !== 0n || !sameFile(locked.value, pathStat.value).value) {
    return err('NOT_ACTIVE');
  }
  return ok(undefined);
}

function beginExclusive(db: DatabaseSync, path: string, held: HeldFile): Result<void> {
  try {
    db.exec('BEGIN EXCLUSIVE');
    return ok(undefined);
  } catch (cause) {
    // A purge removes the lock file while a waiter waits, and SQLite then reports an I/O error. A waiter whose file
    // left its path is not a worker of this project any more.
    const failure = sqliteError(cause);
    const waited = !failure.ok && failure.error.code === 'LOCK_BUSY';
    return waited || verifyIdentity(path, held).ok ? failure : err('NOT_ACTIVE');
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
  const opened = openFilesNow();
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
    const held = heldFile(opened.value, path, expected);
    if (!held.ok) {
      refusal = held;
    } else {
      beforeBegin?.();
      const started = beginExclusive(db, path, held.value);
      if (!started.ok) {
        refusal = started;
      } else {
        begun = true;
        const identity = verifyIdentity(path, held.value);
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

/** True for the start of a database file, long enough to hold the write and read versions at bytes 18 and 19. */
const hasHeader = (head: Buffer): boolean =>
  head.length >= HEADER_BYTES && head.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC);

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

const FOREIGN_WAIT_MS = 200;
/**
 * The file times of some systems go in steps of several milliseconds, so two writes in one step show the same time. A
 * main file that is older than this shows a new time at its next write.
 */
const FOREIGN_SETTLE_MS = 50;
// SQL that this code or the schema can not run, a malformed file, a value above the limits of SQLite, or a file that is
// no database. A later try gives the same result.
const FOREIGN_BAD_CODES: ReadonlySet<number> = new Set([1, 11, 18, 26]);

/** The faults of a database of another program. Each fault that can pass gives `LOCK_BUSY`, so a later read tries again. */
function foreignError(cause: unknown): Result<never> {
  if (typeof cause === 'object' && cause !== null && 'errcode' in cause && typeof cause.errcode === 'number') {
    return err(FOREIGN_BAD_CODES.has(cause.errcode & 0xff) ? 'BAD_INPUT' : 'LOCK_BUSY');
  }
  return err('IO_ERROR');
}

/** The files of a database of another program that a read depends on. */
interface ForeignState {
  readonly main: BigIntStats;
  readonly wal: BigIntStats | undefined;
  readonly journal: BigIntStats | undefined;
}

function foreignFile(path: string): Result<BigIntStats | undefined> {
  const file = inspectSource(path);
  // A write removed it. The next read sees the state after that write.
  return !file.ok && file.error.code === 'CONCURRENT_CHANGE' ? err('LOCK_BUSY') : file;
}

// By `lstat` only: a close of another handle on one of these files drops the locks that SQLite holds on it.
function foreignState(path: string): Result<ForeignState> {
  const main = foreignFile(path);
  if (!main.ok) return main;
  if (main.value === undefined) return err('NOT_FOUND');
  const wal = foreignFile(`${path}-wal`);
  if (!wal.ok) return wal;
  // SQLite maps this file. It only has to pass the check.
  const shm = foreignFile(`${path}-shm`);
  if (!shm.ok) return shm;
  const journal = foreignFile(`${path}-journal`);
  if (!journal.ok) return journal;
  return ok({ main: main.value, wal: wal.value, journal: journal.value });
}

const hasContent = (file: BigIntStats | undefined): boolean => file !== undefined && file.size > 0n;

/**
 * The address for the open, and whether it is immutable. A plain read-only open is never used: it makes `-wal` and
 * `-shm` files next to a closed database, and it writes the `-shm` of an open one.
 */
function foreignAddress(path: string, state: ForeignState): Result<{ readonly url: URL; readonly immutable: boolean }> {
  // A journal with content holds a write that did not end. An immutable read would then give wrong rows.
  if (hasContent(state.journal)) return err('LOCK_BUSY');
  const immutable = !hasContent(state.wal);
  // SQLite deletes the log of a database whose main file is empty.
  if (!immutable && state.main.size === 0n) return err('LOCK_BUSY');
  if (immutable && Math.abs(Date.now() - Number(state.main.mtimeMs)) < FOREIGN_SETTLE_MS) return err('LOCK_BUSY');
  const url = pathToFileURL(path);
  url.search = immutable ? 'immutable=1' : 'mode=ro&readonly_shm=1';
  return ok({ url, immutable });
}

/**
 * True if the rows of a read can be kept. An immutable read takes no lock, so the main file must be as before the open,
 * with no log next to it. A database with a log can grow, but it must stay the same file.
 */
function stillReadable(path: string, before: ForeignState, immutable: boolean): boolean {
  const now = foreignState(path);
  if (!now.ok || hasContent(now.value.journal) || !sameFile(before.main, now.value.main).value) return false;
  const { main, wal } = now.value;
  return !immutable || (!hasContent(wal) && main.size === before.main.size && main.mtimeNs === before.main.mtimeNs &&
    main.ctimeNs === before.main.ctimeNs);
}

/** Give the rows of one query to `take`, one at a time, at most `most` rows. `take` returns false to stop. */
export type ForeignRows = (
  sql: string, params: readonly SqlValue[], most: number, take: (row: SqlRow) => boolean,
) => Result<void>;

function foreignRows(db: DatabaseSync): ForeignRows {
  return (sql, params, most, take) => {
    try {
      const statement = db.prepare(sql);
      // A large whole number of another program must not be a fault.
      statement.setReadBigInts(true);
      let count = 0;
      for (const row of statement.iterate(...params)) {
        count += 1;
        if (!take(row) || count >= most) break;
      }
      return ok(undefined);
    } catch (cause) {
      return foreignError(cause);
    }
  };
}

export interface ForeignDatabase {
  /**
   * One short read transaction. The files are tested again after it: if they changed, the result of `fn` is dropped and
   * the read gives `LOCK_BUSY`.
   */
  read<T>(fn: (rows: ForeignRows) => Result<T>): Result<T>;
  close(): Result<void>;
}

/**
 * Only a database with a write-ahead log is read: its header has 2 as write and as read version. In another journal mode
 * a program can write pages of an open transaction into the main file, also with no lock that a reader can see. An empty
 * file has no header and no rows. The descriptor of this read is closed before SQLite opens the file, because a later
 * close would drop the locks of the process on it.
 */
function writeAheadLogOnly(path: string): Result<void> {
  const head = readSourceHead(path, HEADER_BYTES);
  if (!head.ok) {
    // The file passed its checks a moment ago, so a refusal here is a change under the read.
    const { code } = head.error;
    return code === 'UNTRUSTED_FILE' || code === 'NOT_FOUND' ? err('LOCK_BUSY') : head;
  }
  if (head.value.length === 0) return ok(undefined);
  if (!hasHeader(head.value)) return err('BAD_INPUT');
  return head.value[18] === 2 && head.value[19] === 2 ? ok(undefined) : err('UNTRUSTED_FILE');
}

/**
 * Open the database of another program for reading only. No file of its folder is made, changed or deleted, with one
 * exception. If the program closes between the test of the files and the first read, SQLite leaves an empty `-wal`, and
 * the read gives `LOCK_BUSY`. If it closes while this connection is open, its `-wal` stays with its content, and its
 * `-shm` stays too: only the last connection removes them, and a read-only one can not. The database must be a file of
 * this user with one link, and so must each of its `-wal`, `-shm` and `-journal` files that is there. A missing
 * database gives `NOT_FOUND`, and a database that can not be read now gives `LOCK_BUSY`. A database in a journal mode
 * without a write-ahead log gives `UNTRUSTED_FILE`, and no lock on it is asked for.
 */
export function openForeign(path: string): Result<ForeignDatabase> {
  const before = foreignState(path);
  if (!before.ok) return before;
  const mode = writeAheadLogOnly(path);
  if (!mode.ok) return mode;
  const address = foreignAddress(path, before.value);
  if (!address.ok) return address;
  const { url, immutable } = address.value;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(url, { readOnly: true, timeout: FOREIGN_WAIT_MS, allowExtension: false });
  } catch (cause) {
    return foreignError(cause);
  }
  const close = (): Result<void> => attempt(() => { db.close(); return ok(undefined); });
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; PRAGMA temp_store = MEMORY');
    // The program can change its journal mode after the read of the header. `stillReadable` sees that for an immutable
    // read, and the read with a log asks the connection.
    if (!immutable && db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal') {
      close();
      return err('LOCK_BUSY');
    }
  } catch (cause) {
    close();
    return foreignError(cause);
  }
  return ok({
    read: fn => {
      const result = runTransaction(db, 'read', () => fn(foreignRows(db)));
      // A file that changes under an immutable read can also look malformed, so this goes before the fault of the read.
      return stillReadable(path, before.value, immutable) ? result : err('LOCK_BUSY');
    },
    close,
  });
}

/**
 * A database file keeps its journal mode in its header. A file in write-ahead log mode would make SQLite create
 * `-wal` and `-shm` files at the first read, so the header is checked before the open.
 */
function rollbackJournalOnly(path: string): Result<void> {
  const head = readPrivateHead(path, HEADER_BYTES);
  if (!head.ok) return head;
  if (head.value.length === 0) return ok(undefined);
  if (!hasHeader(head.value)) return err('IO_ERROR');
  return head.value[18] === 1 && head.value[19] === 1 ? ok(undefined) : err('UNTRUSTED_FILE');
}

function checkOpened(
  db: DatabaseSync, path: string, before: ReadonlyMap<number, BigIntStats>, expected: BigIntStats, options: OpenOptions,
): Result<void> {
  const held = heldFile(before, path, expected);
  if (!held.ok) return err(held.error.code === 'LOCK_BUSY' ? 'LOCK_BUSY' : 'UNTRUSTED_FILE');
  const opened = held.value();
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
  const before = openFilesNow();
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
