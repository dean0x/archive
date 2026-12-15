import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, unlinkSync,
  writeSync,
} from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { isAbsolute } from 'node:path';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';

// A small local copy of the file checks that the archive keeps internal.
// The archive guard still runs first; these checks add the file type and the identity of each leaf.
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const NO_FOLLOW = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const INVALID_PATH = /[\u0000-\u001f\u007f]/;
const MAX_OPEN_FILES = 4_096;
const MAX_DESCRIPTOR = 0x7fffffff;
const MAX_PAUSE_MS = 50;

export type LeafKind = 'file' | 'directory';
export type FileIdentity = Pick<BigIntStats, 'dev' | 'ino'>;

function errorCode(cause: unknown): unknown {
  return typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
}

/** Owner, type, mode and link count of a private leaf. A link is never a regular file or a directory. */
export function isPrivateStat(
  stat: Pick<BigIntStats, 'uid' | 'mode' | 'nlink' | 'isFile' | 'isDirectory'>, uid: number, kind: LeafKind,
): boolean {
  if (stat.uid !== BigInt(uid)) return false;
  if (kind === 'directory') return stat.isDirectory() && (stat.mode & 0o7777n) === BigInt(DIR_MODE);
  return stat.isFile() && stat.nlink === 1n && (stat.mode & 0o7777n) === BigInt(FILE_MODE);
}

/** Return the stat of a private leaf, undefined when absent, or UNTRUSTED_FILE for anything else. */
export function inspectLeaf(path: string, kind: LeafKind): Result<BigIntStats | undefined> {
  if (!isAbsolute(path) || INVALID_PATH.test(path)) return err('UNTRUSTED_FILE');
  try {
    const stat = lstatSync(path, { bigint: true });
    return isPrivateStat(stat, process.getuid?.() ?? -1, kind) ? ok(stat) : err('UNTRUSTED_FILE');
  } catch (cause) {
    return errorCode(cause) === 'ENOENT' ? ok(undefined) : err('UNTRUSTED_FILE');
  }
}

export function sameFile(a: FileIdentity | undefined, b: FileIdentity | undefined): boolean {
  return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

/** Create a private directory. A directory that a concurrent creator made first passes the same checks. */
export function makeDirectory(path: string): Result<BigIntStats> {
  try {
    mkdirSync(path, DIR_MODE);
  } catch (cause) {
    if (errorCode(cause) !== 'EEXIST') return err('IO_ERROR');
  }
  const made = inspectLeaf(path, 'directory');
  return made.ok && made.value !== undefined ? ok(made.value) : err('UNTRUSTED_FILE');
}

/** Create an empty private file with exclusive, no-follow creation. Never adopts an existing file. */
export function createEmptyFile(path: string): Result<BigIntStats> {
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, FILE_MODE);
  } catch (cause) {
    return errorCode(cause) === 'EEXIST' ? err('CONCURRENT_CHANGE') : err('IO_ERROR');
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    return isPrivateStat(stat, process.getuid?.() ?? -1, 'file') ? ok(stat) : err('UNTRUSTED_FILE');
  } catch {
    return err('IO_ERROR');
  } finally {
    try { closeSync(fd); } catch { /* the stat result decides */ }
  }
}

/** Remove an empty private file that must still be the exact file that the caller created. */
export function removeCreatedEmptyFile(path: string, created: FileIdentity): Result<void> {
  const current = inspectLeaf(path, 'file');
  if (!current.ok) return current;
  if (current.value === undefined || !sameFile(current.value, created) || current.value.size !== 0n) {
    return err('UNTRUSTED_FILE');
  }
  try {
    unlinkSync(path);
    return ok(undefined);
  } catch {
    return err('IO_ERROR');
  }
}

/** Wait for a short time without a timer. The wait is at most MAX_PAUSE_MS, and zero for a value that is not finite. */
export function pauseMs(ms: number): void {
  // Atomics.wait treats a NaN timeout as no timeout, so only a finite value sets the wait.
  const bounded = Number.isFinite(ms) ? Math.max(0, Math.min(ms, MAX_PAUSE_MS)) : 0;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, bounded);
}

/** Read the first bytes of a leaf that must still be the inspected file. */
export function readLeadingBytes(path: string, expected: FileIdentity, length: number): Result<Buffer> {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | NO_FOLLOW);
  } catch {
    return err('UNTRUSTED_FILE');
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!sameFile(stat, expected) || !isPrivateStat(stat, process.getuid?.() ?? -1, 'file')) return err('UNTRUSTED_FILE');
    const bytes = Buffer.alloc(length);
    const count = readSync(fd, bytes, 0, length, 0);
    return ok(bytes.subarray(0, count));
  } catch {
    return err('IO_ERROR');
  } finally {
    try { closeSync(fd); } catch { /* the read result decides */ }
  }
}

/** Run fn with the given umask and restore the previous one. */
export function withUmask<T>(mask: number, fn: () => T): T {
  const previous = process.umask(mask);
  try {
    return fn();
  } finally {
    process.umask(previous);
  }
}

export type DescriptorLister = (path: string) => readonly string[];

/**
 * List names only: a listing that stats each entry fails with EBADF while other processes list the same directory.
 * The listing reads all names before the count check. Its cost is bounded by the descriptor limit of the process.
 */
function descriptorIds(path: string, list: DescriptorLister): Result<readonly number[]> {
  let names: readonly string[];
  try {
    names = list(path);
  } catch {
    return err('IO_ERROR');
  }
  if (names.length > MAX_OPEN_FILES) return err('IO_ERROR');
  const ids: number[] = [];
  for (const name of names) {
    if (!/^\d{1,10}$/.test(name)) return err('IO_ERROR');
    const fd = Number(name);
    if (fd > MAX_DESCRIPTOR) return err('IO_ERROR');
    ids.push(fd);
  }
  return ok(ids);
}

/** Regular files that this process holds open. Node does not expose the SQLite descriptor. */
export function openFileIdentities(list: DescriptorLister = readdirSync): Result<ReadonlyMap<number, BigIntStats>> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return err('IO_ERROR');
  const ids = descriptorIds(process.platform === 'darwin' ? '/dev/fd' : '/proc/self/fd', list);
  if (!ids.ok) return ids;
  const files = new Map<number, BigIntStats>();
  for (const fd of ids.value) {
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (stat.isFile()) files.set(fd, stat);
    } catch (cause) {
      if (errorCode(cause) !== 'EBADF') return err('IO_ERROR');
    }
  }
  return ok(files);
}

/**
 * The one new regular file that a connection holds open must be the inspected file.
 * Any other change in the set of open files refuses the connection.
 */
export function newFileMatches(
  before: ReadonlyMap<number, BigIntStats>, expected: FileIdentity,
): Result<void> {
  const after = openFileIdentities();
  if (!after.ok) return after;
  let matched = false;
  for (const [fd, stat] of after.value) {
    const prior = before.get(fd);
    if (prior !== undefined && sameFile(prior, stat)) continue;
    if (matched || !sameFile(stat, expected)) return err('NOT_ACTIVE');
    matched = true;
  }
  return matched ? ok(undefined) : err('NOT_ACTIVE');
}

/** Append to a leaf that must still be the inspected file. Report 'full' without writing past the cap. */
export function appendWithin(
  path: string, expected: FileIdentity, bytes: Uint8Array, cap: number,
): Result<'appended' | 'full'> {
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | NO_FOLLOW);
  } catch (cause) {
    return errorCode(cause) === 'ELOOP' ? err('UNTRUSTED_FILE') : err('IO_ERROR');
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!sameFile(stat, expected) || !isPrivateStat(stat, process.getuid?.() ?? -1, 'file')) return err('UNTRUSTED_FILE');
    if (stat.size + BigInt(bytes.length) > BigInt(cap)) return ok('full');
    return writeSync(fd, bytes) === bytes.length ? ok('appended') : err('IO_ERROR');
  } catch {
    return err('IO_ERROR');
  } finally {
    try { closeSync(fd); } catch { /* the write result decides */ }
  }
}

/** Rename a leaf that must still be the inspected file. An existing target is replaced. */
export function renameLeaf(from: string, expected: FileIdentity, to: string): Result<void> {
  const current = inspectLeaf(from, 'file');
  if (!current.ok) return current;
  if (!sameFile(current.value, expected)) return err('UNTRUSTED_FILE');
  try {
    renameSync(from, to);
    return ok(undefined);
  } catch {
    return err('IO_ERROR');
  }
}
