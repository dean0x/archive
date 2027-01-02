import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, opendirSync,
  readSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeSync,
} from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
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
  stat: Pick<BigIntStats, 'uid' | 'mode' | 'nlink' | 'isFile' | 'isDirectory'>, uid: number, kind: LeafKind, links: 1n | 2n = 1n,
): boolean {
  if (stat.uid !== BigInt(uid)) return false;
  if (kind === 'directory') return stat.isDirectory() && (stat.mode & 0o7777n) === BigInt(DIR_MODE);
  return stat.isFile() && stat.nlink === links && (stat.mode & 0o7777n) === BigInt(FILE_MODE);
}

/** Return the stat of a private leaf, undefined when absent, or UNTRUSTED_FILE for anything else. */
export function inspectLeaf(path: string, kind: LeafKind, links: 1n | 2n = 1n): Result<BigIntStats | undefined> {
  if (!isAbsolute(path) || INVALID_PATH.test(path)) return err('UNTRUSTED_FILE');
  try {
    const stat = lstatSync(path, { bigint: true });
    return isPrivateStat(stat, process.getuid?.() ?? -1, kind, links) ? ok(stat) : err('UNTRUSTED_FILE');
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
  const ends = readFileEnds(path, expected, length, 0);
  return ends.ok ? ok(ends.value.head) : ends;
}

export interface FileEnds {
  readonly head: Buffer;
  /** Empty if the file is shorter than the tail. */
  readonly tail: Buffer;
  readonly size: bigint;
}

/** Read the first and the last bytes of a leaf that must still be the inspected file, and its size, on one handle. */
export function readFileEnds(
  path: string, expected: FileIdentity, headLength: number, tailLength: number, links: 1n | 2n = 1n,
): Result<FileEnds> {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | NO_FOLLOW);
  } catch {
    return err('UNTRUSTED_FILE');
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!sameFile(stat, expected) || !isPrivateStat(stat, process.getuid?.() ?? -1, 'file', links)) return err('UNTRUSTED_FILE');
    const read = (length: number, position: bigint): Buffer => {
      const bytes = Buffer.alloc(length);
      return bytes.subarray(0, readSync(fd, bytes, 0, length, position));
    };
    const tailAt = stat.size - BigInt(tailLength);
    return ok({ head: read(headLength, 0n), tail: read(tailAt < 0n ? 0 : tailLength, tailAt < 0n ? 0n : tailAt), size: stat.size });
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

const MATCH_LISTS = 5;
const MATCH_PAUSE_MS = 1;

/** One list of the open files. `alone` says that the inspected file is the only new one. */
function listNewFiles(
  before: ReadonlyMap<number, BigIntStats>, expected: FileIdentity,
): Result<'alone' | 'joined'> {
  const after = openFileIdentities();
  if (!after.ok) return after;
  let matched = false;
  let count = 0;
  for (const [fd, stat] of after.value) {
    const prior = before.get(fd);
    if (prior !== undefined && sameFile(prior, stat)) continue;
    count += 1;
    matched ||= sameFile(stat, expected);
  }
  if (!matched) return err('NOT_ACTIVE');
  return ok(count === 1 ? 'alone' : 'joined');
}

/**
 * Prove that a connection holds the inspected file open: it must be the one new regular file of the process. No new
 * inspected file refuses at once. A list that also holds another new file proves nothing, because another thread can
 * have a file open for a moment. The list is then read again while the same connection stays open. A file that the
 * connection holds is in each list. The result is `LOCK_BUSY` when no list shows the inspected file alone. This holds
 * only while no other thread of the process opens the inspected file.
 */
export function newFileMatches(
  before: ReadonlyMap<number, BigIntStats>, expected: FileIdentity,
  timeLeftMs: () => number = () => MATCH_PAUSE_MS, pause: (ms: number) => void = pauseMs,
): Result<void> {
  for (let list = 1; list <= MATCH_LISTS; list += 1) {
    const found = listNewFiles(before, expected);
    if (!found.ok) return found;
    if (found.value === 'alone') return ok(undefined);
    // The pause uses only the time that the caller has left.
    const wait = Math.min(MATCH_PAUSE_MS, timeLeftMs());
    if (list === MATCH_LISTS || wait <= 0) break;
    pause(wait);
  }
  return err('LOCK_BUSY');
}

/** Append to a leaf that must still be the inspected file. Report 'full' without writing past the cap. */
export function appendWithin(
  path: string, expected: FileIdentity, bytes: Uint8Array, cap: number, format: 'bytes' | 'line' = 'bytes',
): Result<'appended' | 'full'> {
  let fd: number;
  try {
    const access = format === 'line' ? constants.O_RDWR : constants.O_WRONLY;
    fd = openSync(path, access | constants.O_APPEND | NO_FOLLOW);
  } catch (cause) {
    return errorCode(cause) === 'ELOOP' ? err('UNTRUSTED_FILE') : err('IO_ERROR');
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!sameFile(stat, expected) || !isPrivateStat(stat, process.getuid?.() ?? -1, 'file')) return err('UNTRUSTED_FILE');
    if (stat.size + BigInt(bytes.length) > BigInt(cap)) return ok('full');
    if (format === 'line' && stat.size > 0n) {
      // Rotate a partial last line so it cannot hide the next complete result.
      const last = Buffer.alloc(1);
      if (readSync(fd, last, 0, 1, stat.size - 1n) !== 1) return err('IO_ERROR');
      if (last[0] !== 0x0a) return ok('full');
    }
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

// ---- Files and folders of the user: the devflow switch and the skill promotion ----
// These are not private store files. A leaf is trusted only when this user owns it, it is no link and no other
// account can write to it. Every call that follows a path first needs the archive guard or `checkClaudeDir`.
// The archive rule: write by other accounts refuses, group write alone does not (a private group per user is common).
const OTHER_WRITE = 0o002n;
const MAX_CHAIN_PARTS = 8;
const MAX_WRITE_ROUNDS = 4_096;
const MAX_READ_ROUNDS = 4_096;
const PART_NAME = /^[^/\\\u0000-\u001f\u007f]{1,255}$/;

const currentUid = (): number => process.getuid?.() ?? -1;

export interface ChainPart {
  readonly name: string;
  /** Only the last part of a chain may be a file. */
  readonly kind: LeafKind;
}

/** Owner, type, link count and mode of a leaf of the user. Other accounts have no write bit; group write is allowed. */
function isUserStat(
  stat: Pick<BigIntStats, 'uid' | 'mode' | 'nlink' | 'isFile' | 'isDirectory'>, uid: number, kind: LeafKind,
): boolean {
  if (stat.uid !== BigInt(uid) || (stat.mode & OTHER_WRITE) !== 0n) return false;
  return kind === 'directory' ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n;
}

/** Return the stat of a leaf of the user, undefined when absent, or UNTRUSTED_FILE for anything else. */
function inspectUserLeaf(path: string, kind: LeafKind): Result<BigIntStats | undefined> {
  if (!isAbsolute(path) || INVALID_PATH.test(path)) return err('UNTRUSTED_FILE');
  try {
    const stat = lstatSync(path, { bigint: true });
    return isUserStat(stat, currentUid(), kind) ? ok(stat) : err('UNTRUSTED_FILE');
  } catch (cause) {
    return errorCode(cause) === 'ENOENT' ? ok(undefined) : err('UNTRUSTED_FILE');
  }
}

/**
 * Check a root folder and the parts below it, one by one. The root must be its own physical path, so no
 * link lies on the way to it. The result lists the root first, then one entry for each part, and an entry is
 * undefined from the first absent part on.
 */
export function inspectUserChain(root: string, parts: readonly ChainPart[]): Result<readonly (BigIntStats | undefined)[]> {
  if (parts.length > MAX_CHAIN_PARTS || !isAbsolute(root) || normalize(root) !== root || INVALID_PATH.test(root)) {
    return err('UNTRUSTED_FILE');
  }
  try {
    if (realpathSync(root) !== root) return err('UNTRUSTED_FILE');
  } catch {
    return err('UNTRUSTED_FILE');
  }
  const top = inspectUserLeaf(root, 'directory');
  if (!top.ok) return top;
  if (top.value === undefined) return err('UNTRUSTED_FILE');
  const stats: (BigIntStats | undefined)[] = [top.value];
  let path = root;
  let absent = false;
  for (const [index, part] of parts.entries()) {
    if (!PART_NAME.test(part.name) || part.name === '.' || part.name === '..') return err('UNTRUSTED_FILE');
    if (part.kind === 'file' && index !== parts.length - 1) return err('UNTRUSTED_FILE');
    if (absent) {
      stats.push(undefined);
      continue;
    }
    path = join(path, part.name);
    const leaf = inspectUserLeaf(path, part.kind);
    if (!leaf.ok) return leaf;
    stats.push(leaf.value);
    absent = leaf.value === undefined;
  }
  return ok(stats);
}

/** The path that the parts of a chain name below its root, so that the checked path is the used one. */
export const chainPath = (root: string, parts: readonly ChainPart[]): string =>
  parts.reduce((path, part) => join(path, part.name), root);

export interface UserFileRead {
  readonly bytes: Buffer;
  readonly stat: BigIntStats;
}

/**
 * Read a whole file of the user through a no-follow descriptor. The descriptor must show a regular file of
 * the user, with the expected identity when one is given, and at most `maxBytes` bytes.
 */
export function readUserFile(path: string, maxBytes: number, expected?: FileIdentity): Result<UserFileRead> {
  if (!isAbsolute(path) || INVALID_PATH.test(path)) return err('UNTRUSTED_FILE');
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | NO_FOLLOW);
  } catch (cause) {
    return errorCode(cause) === 'ENOENT' ? err('CONCURRENT_CHANGE') : err('UNTRUSTED_FILE');
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!isUserStat(stat, currentUid(), 'file') || (expected !== undefined && !sameFile(stat, expected))) {
      return err('UNTRUSTED_FILE');
    }
    if (stat.size > BigInt(maxBytes)) return err('INPUT_TOO_LARGE');
    const size = Number(stat.size);
    const bytes = Buffer.alloc(size);
    let offset = 0;
    for (let round = 0; round < MAX_READ_ROUNDS && offset < size; round += 1) {
      const count = readSync(fd, bytes, offset, size - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    return offset === size ? ok({ bytes, stat }) : err('CONCURRENT_CHANGE');
  } catch {
    return err('IO_ERROR');
  } finally {
    try { closeSync(fd); } catch { /* the read result decides */ }
  }
}

function writeAll(fd: number, bytes: Uint8Array): boolean {
  let offset = 0;
  for (let round = 0; round < MAX_WRITE_ROUNDS && offset < bytes.length; round += 1) {
    offset += writeSync(fd, bytes, offset, bytes.length - offset);
  }
  return offset === bytes.length;
}

/** Unlink a file that this call created, but only while the path still names it. */
function discardCreated(path: string, created: FileIdentity): void {
  try {
    const current = lstatSync(path, { bigint: true });
    if (current.isFile() && sameFile(current, created)) unlinkSync(path);
  } catch { /* nothing more is safe to do: the original failure is the one to report */ }
}

/**
 * Create a new file with exclusive, no-follow creation and give it exactly `mode`. With `sync`, sync the file
 * before the call returns. An existing path is `CONCURRENT_CHANGE` and is never adopted. After a failed write,
 * keep the file with `keep`. With `discard`, remove it if the path still names the file that this call made.
 */
export function createUserFile(
  path: string, bytes: Uint8Array, mode: number, onFailure: 'keep' | 'discard', durability: 'sync' | 'no-sync',
): Result<BigIntStats> {
  if (!isAbsolute(path) || INVALID_PATH.test(path)) return err('UNTRUSTED_FILE');
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, mode);
  } catch (cause) {
    return errorCode(cause) === 'EEXIST' ? err('CONCURRENT_CHANGE') : err('IO_ERROR');
  }
  let created: BigIntStats | undefined;
  let outcome: Result<BigIntStats> = err('IO_ERROR');
  try {
    created = fstatSync(fd, { bigint: true });
    fchmodSync(fd, mode);
    if (writeAll(fd, bytes)) {
      if (durability === 'sync') fsyncSync(fd);
      const stat = fstatSync(fd, { bigint: true });
      outcome = isUserStat(stat, currentUid(), 'file') ? ok(stat) : err('UNTRUSTED_FILE');
    }
  } catch {
    outcome = err('IO_ERROR');
  } finally {
    try { closeSync(fd); } catch { /* the write result decides */ }
  }
  if (!outcome.ok && onFailure === 'discard' && created !== undefined) discardCreated(path, created);
  return outcome;
}

/** Create a folder with a plain `mkdir`. An existing path, of any kind, is `CONCURRENT_CHANGE`. */
export function createUserDirectory(path: string, mode: number): Result<BigIntStats> {
  if (!isAbsolute(path) || INVALID_PATH.test(path)) return err('UNTRUSTED_FILE');
  try {
    mkdirSync(path, mode);
  } catch (cause) {
    return errorCode(cause) === 'EEXIST' ? err('CONCURRENT_CHANGE') : err('IO_ERROR');
  }
  const made = inspectUserLeaf(path, 'directory');
  return made.ok && made.value !== undefined ? ok(made.value) : err('UNTRUSTED_FILE');
}

/** Sync a folder of the user, so the names in it are durable. The descriptor must show a folder of the user. */
export function syncDirectory(path: string): Result<void> {
  if (!isAbsolute(path) || INVALID_PATH.test(path)) return err('UNTRUSTED_FILE');
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | NO_FOLLOW);
  } catch (cause) {
    return errorCode(cause) === 'ELOOP' || errorCode(cause) === 'ENOTDIR' ? err('UNTRUSTED_FILE') : err('IO_ERROR');
  }
  try {
    if (!isUserStat(fstatSync(fd, { bigint: true }), currentUid(), 'directory')) return err('UNTRUSTED_FILE');
    fsyncSync(fd);
    return ok(undefined);
  } catch {
    return err('IO_ERROR');
  } finally {
    try { closeSync(fd); } catch { /* the sync result decides */ }
  }
}

/** Sync a file of the user that must still be the expected file. */
export function syncUserFile(path: string, expected: FileIdentity): Result<void> {
  if (!isAbsolute(path) || INVALID_PATH.test(path)) return err('UNTRUSTED_FILE');
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | NO_FOLLOW);
  } catch {
    return err('UNTRUSTED_FILE');
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!sameFile(stat, expected) || !isUserStat(stat, currentUid(), 'file')) return err('UNTRUSTED_FILE');
    fsyncSync(fd);
    return ok(undefined);
  } catch {
    return err('IO_ERROR');
  } finally {
    try { closeSync(fd); } catch { /* the sync result decides */ }
  }
}

/** Remove only the temporary name of a complete publish. The caller checks ancestors. */
export function repairUserPublish(path: string, maxBytes: number, matches: (bytes: Buffer) => boolean): boolean {
  const found = inspectLeaf(path, 'file', 2n);
  if (!found.ok || found.value === undefined || !Number.isSafeInteger(maxBytes) || found.value.size > BigInt(maxBytes)) return false;
  const stat = found.value;
  const folder = dirname(path);
  const parent = inspectUserLeaf(folder, 'directory');
  if (!parent.ok || parent.value === undefined || (parent.value.mode & 0o022n) !== 0n) return false;
  try {
    const read = readFileEnds(path, stat, Number(stat.size) + 1, 0, 2n);
    if (!read.ok || read.value.size !== stat.size || BigInt(read.value.head.length) !== stat.size || !matches(read.value.head)) return false;
    const original = (name: string): boolean => {
      const leaf = inspectLeaf(name, 'file', 2n);
      return leaf.ok && leaf.value !== undefined && sameFile(leaf.value, stat) &&
        leaf.value.size === stat.size && leaf.value.mtimeNs === stat.mtimeNs;
    };
    const prefix = `${basename(path)}.`;
    const stage = boundedNames(folder, 100_000)?.find(name => name.startsWith(prefix) &&
      /^[0-9a-f]{16}\.tmp(?![\s\S])/u.test(name.slice(prefix.length)) && original(join(folder, name)));
    const current = inspectUserLeaf(folder, 'directory');
    if (stage === undefined || !current.ok || current.value === undefined || !sameFile(current.value, parent.value) ||
        (current.value.mode & 0o022n) !== 0n || !original(path)) return false;
    unlinkSync(join(folder, stage));
    return true;
  } catch {
    return false;
  }
}

/**
 * Put a new file in place of a target. `made` must still be the file at `from`. With `replaced` the target
 * must still be that file, and a rename replaces it. Without `replaced` the target must be absent, and a hard
 * link creates it, so a file that appeared in the meantime is never overwritten.
 */
export function replaceUserFile(
  from: string, made: FileIdentity, to: string, replaced: FileIdentity | undefined, expected?: Uint8Array,
): Result<void> {
  const source = inspectUserLeaf(from, 'file');
  if (!source.ok) return source;
  if (!sameFile(source.value, made)) return err('UNTRUSTED_FILE');
  const target = inspectUserLeaf(to, 'file');
  if (!target.ok) {
    if (replaced === undefined && expected !== undefined) {
      repairUserPublish(to, expected.length, bytes => bytes.equals(expected));
      if (inspectUserLeaf(to, 'file').ok) return err('CONCURRENT_CHANGE');
    }
    return target;
  }
  if (replaced === undefined ? target.value !== undefined : !sameFile(target.value, replaced)) {
    return err('CONCURRENT_CHANGE');
  }
  try {
    if (replaced === undefined) linkSync(from, to);
    else renameSync(from, to);
  } catch (cause) {
    return errorCode(cause) === 'EEXIST' ? err('CONCURRENT_CHANGE') : err('IO_ERROR');
  }
  if (replaced === undefined) {
    try {
      unlinkSync(from);
    } catch { /* the target is in place: a leftover temporary name is harmless */ }
  }
  return ok(undefined);
}

/** Remove a file of the user that must still be the expected file. */
export function removeUserFile(path: string, expected: FileIdentity): Result<void> {
  const current = inspectUserLeaf(path, 'file');
  if (!current.ok) return current;
  if (!sameFile(current.value, expected)) return err('UNTRUSTED_FILE');
  try {
    unlinkSync(path);
    return ok(undefined);
  } catch {
    return err('IO_ERROR');
  }
}

/** The names in a folder of the user that must still be the expected folder, sorted. More than `max` is refused. */
export function listUserDirectory(path: string, expected: FileIdentity, max: number): Result<readonly string[]> {
  const before = inspectUserLeaf(path, 'directory');
  if (!before.ok) return before;
  if (!sameFile(before.value, expected)) return err('UNTRUSTED_FILE');
  let names: string[];
  try {
    names = readdirSync(path).sort();
  } catch {
    return err('IO_ERROR');
  }
  if (names.length > max) return err('INPUT_TOO_LARGE');
  const after = inspectUserLeaf(path, 'directory');
  if (!after.ok) return after;
  return sameFile(after.value, expected) ? ok(names) : err('CONCURRENT_CHANGE');
}

// ---- The executable of the install record ----
const GROUP_OTHER_WRITE = 0o022n;
const EXECUTE_BITS = 0o111n;
const ROOT_UID = 0n;

/** The physical path of `path`, with every link resolved. A path that does not resolve is `UNTRUSTED_FILE`. */
export function physicalPath(path: string, directory = false): Result<string> {
  try {
    const physical = realpathSync(path);
    return !directory || statSync(physical).isDirectory() ? ok(physical) : err('UNTRUSTED_FILE');
  } catch {
    return err('UNTRUSTED_FILE');
  }
}

/**
 * The device and inode of what `path` names, with every link followed, or `undefined` when nothing is there. Two
 * paths to one folder give the same text, also with another case of letters on a disk that ignores the case.
 */
export function diskIdentity(path: string): Result<string | undefined> {
  try {
    const { dev, ino } = statSync(path, { bigint: true });
    return ok(`${dev}:${ino}`);
  } catch (cause) {
    return errorCode(cause) === 'ENOENT' ? ok(undefined) : err('UNTRUSTED_FILE');
  }
}

/**
 * Select the first program on the bounded list. Keep the launcher path for a link or a Windows program.
 * On Windows, `null` means that the search found only an unknown launcher.
 */
export function findOnPath(
  dirs: readonly string[], name: string, windows = false,
): Result<{ readonly path: string; readonly link: boolean } | null> {
  if (windows) return findWindowsProgram(dirs, name);
  for (const dir of dirs) {
    const candidate = join(dir, name);
    let link: boolean;
    try {
      link = lstatSync(candidate).isSymbolicLink();
    } catch {
      continue;
    }
    try {
      const path = link ? join(realpathSync(dirname(candidate)), name) : realpathSync(candidate);
      return ok({ path, link });
    } catch {
      return err('UNTRUSTED_FILE');
    }
  }
  return err('NOT_FOUND');
}

function npmClaude(launcher: string): string {
  return join(dirname(launcher), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
}

function windowsShim(path: string): Result<boolean> {
  if (basename(path).toLowerCase() === 'volta-shim.exe') return ok(true);
  if (!/\.exe$/iu.test(path)) return ok(false);
  try {
    return ok(lstatSync(`${path.slice(0, -4)}.shim`, { throwIfNoEntry: false })?.isFile() === true);
  } catch {
    return err('UNTRUSTED_FILE');
  }
}

/** An unknown launcher does not hide a program further along the search path. */
function findWindowsProgram(dirs: readonly string[], name: string): Result<{ path: string; link: boolean } | null> {
  if (!/^[a-z0-9_-]{1,64}$/iu.test(name)) return err('BAD_INPUT');
  let unknown = false;
  for (const dir of dirs) {
    for (const suffix of ['exe', 'cmd']) {
      const file = `${name}.${suffix}`;
      const candidate = join(dir, file);
      try {
        lstatSync(candidate);
      } catch (cause) {
        if (errorCode(cause) === 'ENOENT') continue;
        return err('UNTRUSTED_FILE');
      }
      try {
        const path = join(realpathSync(dirname(candidate)), file);
        if (suffix === 'exe') {
          const target = physicalPath(path);
          const shim = target.ok ? windowsShim(target.value) : ok(false);
          if (!shim.ok) return shim;
          if (!shim.value) return ok({ path, link: true });
        } else if (file.toLowerCase() === 'claude.cmd' && lstatSync(npmClaude(path))) {
          return ok({ path, link: true });
        }
      } catch (cause) {
        if (suffix === 'exe' || errorCode(cause) !== 'ENOENT') return err('UNTRUSTED_FILE');
      }
      unknown = true;
    }
  }
  return unknown ? ok(null) : err('NOT_FOUND');
}

const ownsExecutable = (stat: BigIntStats): boolean => stat.uid === BigInt(currentUid()) || stat.uid === ROOT_UID;

/**
 * Check the launcher and its physical parent before and after the lookup. On POSIX the user or root must own the link.
 * On Windows use the executable itself or the npm program next to the launcher. Never read or start the command file.
 */
export function launcherTarget(path: string, windows = false): Result<string> {
  const parent = dirname(path);
  const npm = windows && /\\claude\.cmd$/iu.test(path);
  const accepted = (stat: BigIntStats): boolean => {
    if (!windows) return stat.isSymbolicLink() && ownsExecutable(stat);
    if (npm) return stat.isFile();
    return /\.exe$/iu.test(path) && (stat.isFile() || stat.isSymbolicLink());
  };
  try {
    if (realpathSync(parent) !== parent) return err('UNTRUSTED_FILE');
    const before = lstatSync(path, { bigint: true });
    if (!accepted(before)) return err('UNTRUSTED_FILE');
    const target = physicalPath(npm ? npmClaude(path) : path);
    if (!target.ok) return target;
    const after = lstatSync(path, { bigint: true });
    const stable = sameFile(before, after) && accepted(after) && realpathSync(parent) === parent;
    return stable ? target : err('UNTRUSTED_FILE');
  } catch (cause) {
    return errorCode(cause) === 'ENOENT' ? err('NOT_FOUND') : err('UNTRUSTED_FILE');
  }
}

/**
 * Require a regular file at its own physical path. On POSIX the user or root must own it, with an execute bit
 * and no write bit for the group or for others. On Windows require an `.exe`. The caller checks its location.
 * An absent file is `NOT_FOUND`. Any other doubt is `UNTRUSTED_FILE`.
 */
export function inspectExecutable(path: string, windows = false): Result<BigIntStats> {
  if (!isAbsolute(path) || INVALID_PATH.test(path)) return err('UNTRUSTED_FILE');
  let stat: BigIntStats;
  try {
    if (realpathSync(path) !== path) return err('UNTRUSTED_FILE');
    stat = lstatSync(path, { bigint: true });
  } catch (cause) {
    return errorCode(cause) === 'ENOENT' ? err('NOT_FOUND') : err('UNTRUSTED_FILE');
  }
  if (windows) {
    if (!stat.isFile() || !/\.exe$/iu.test(path)) return err('UNTRUSTED_FILE');
    const shim = windowsShim(path);
    return shim.ok && !shim.value ? ok(stat) : err('UNTRUSTED_FILE');
  }
  const safe = stat.isFile() && ownsExecutable(stat) && (stat.mode & GROUP_OTHER_WRITE) === 0n && (stat.mode & EXECUTE_BITS) !== 0n;
  return safe ? ok(stat) : err('UNTRUSTED_FILE');
}

// ---- The working folder of the model child ----
// The folder lies under the temp root of the user, outside the project, so no project path guard covers it.
const MAX_WORK_ENTRIES = 1_024;
const MAX_WORK_DEPTH = 8;

const STICKY = 0o1000n;
const MAX_ANCESTORS = 64;

/** A folder that no other account can swap or rewrite: root or this user owns it, and other write needs the sticky bit. */
function isSafeAncestor(path: string): boolean {
  try {
    const stat = lstatSync(path, { bigint: true });
    const owned = stat.uid === ROOT_UID || stat.uid === BigInt(currentUid());
    return stat.isDirectory() && owned && ((stat.mode & OTHER_WRITE) === 0n || (stat.mode & STICKY) !== 0n);
  } catch {
    return false;
  }
}

/**
 * The shared temp root of the system, such as `/tmp`: a real folder that root owns, with the sticky bit, so no
 * other account can remove or rename the folders that this user makes in it. Every parent must be safe as well.
 */
function isSharedTempRoot(physical: string): boolean {
  try {
    const stat = lstatSync(physical, { bigint: true });
    if (!stat.isDirectory() || stat.uid !== ROOT_UID || (stat.mode & STICKY) === 0n) return false;
  } catch {
    return false;
  }
  let parent = dirname(physical);
  for (let depth = 0; depth < MAX_ANCESTORS; depth += 1) {
    if (!isSafeAncestor(parent)) return false;
    const next = dirname(parent);
    if (next === parent) return true;
    parent = next;
  }
  return false;
}

/**
 * The physical path of a temp root: an absolute path whose folder this user owns and no other account can write,
 * or the shared temp root of the system that root owns with the sticky bit. Links on the way resolve once, and the
 * folder that results is the one that is checked.
 */
export function inspectTempRoot(path: string): Result<string> {
  if (!isAbsolute(path) || INVALID_PATH.test(path)) return err('UNTRUSTED_FILE');
  let physical: string;
  try {
    physical = realpathSync(path);
  } catch {
    return err('UNTRUSTED_FILE');
  }
  const chain = inspectUserChain(physical, []);
  if (chain.ok) return ok(physical);
  return isSharedTempRoot(physical) ? ok(physical) : chain;
}

/** Make a new folder with exclusive creation and mode 0700. It is empty and private, or the call fails and leaves nothing. */
export function createWorkFolder(path: string): Result<BigIntStats> {
  const made = createUserDirectory(path, DIR_MODE);
  if (!made.ok) return made;
  const checked = inspectLeaf(path, 'directory');
  if (checked.ok && sameFile(checked.value, made.value)) return ok(made.value);
  try {
    rmdirSync(path);
  } catch { /* the folder is empty and ours: the failed check below is the result */ }
  return err('UNTRUSTED_FILE');
}

/**
 * Make a new private file of mode 0600 with a plain name in a working folder. An existing file is never adopted, and a
 * failed write leaves none.
 */
export function createWorkFile(folder: string, name: string, bytes: Uint8Array): Result<BigIntStats> {
  const path = join(folder, name);
  if (dirname(path) !== folder) return err('UNTRUSTED_FILE');
  return createUserFile(path, bytes, FILE_MODE, 'discard', 'no-sync');
}

/** The names in a folder, or undefined when there are more than `max`. */
function boundedNames(path: string, max: number): string[] | undefined {
  const dir = opendirSync(path);
  try {
    const names: string[] = [];
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      if (names.length >= max) return undefined;
      names.push(entry.name);
    }
    return names;
  } finally {
    dir.closeSync();
  }
}

/** Remove what is below a folder. A link is removed and never followed. False when a bound is reached. */
function emptyFolder(path: string, depth: number, budget: { left: number }): boolean {
  if (depth > MAX_WORK_DEPTH) return false;
  const names = boundedNames(path, budget.left);
  if (names === undefined) return false;
  budget.left -= names.length;
  for (const name of names) {
    const entry = join(path, name);
    if (lstatSync(entry).isDirectory()) {
      if (!emptyFolder(entry, depth + 1, budget)) return false;
      rmdirSync(entry);
    } else {
      unlinkSync(entry);
    }
  }
  return true;
}

/**
 * Remove the folder that `createWorkFolder` made, with everything that the child left in it. The path must still
 * be that folder. At most 1,024 entries and 8 levels are removed: a larger tree stays and the call fails.
 */
export function removeWorkFolder(path: string, created: FileIdentity): Result<void> {
  const top = inspectLeaf(path, 'directory');
  if (!top.ok) return top;
  if (top.value === undefined) return ok(undefined);
  if (!sameFile(top.value, created)) return err('UNTRUSTED_FILE');
  try {
    if (!emptyFolder(path, 0, { left: MAX_WORK_ENTRIES })) return err('LIMIT_TOO_LARGE');
    rmdirSync(path);
    return ok(undefined);
  } catch {
    return err('IO_ERROR');
  }
}

// ---- Private files that the purge removes ----

/** Remove a private file. An absent file is `false`. A link, a file of another owner or any other leaf is refused and stays. */
export function removePrivateFile(path: string): Result<boolean> {
  const current = inspectLeaf(path, 'file');
  if (!current.ok) return current;
  if (current.value === undefined) return ok(false);
  try {
    unlinkSync(path);
    return ok(true);
  } catch (cause) {
    return errorCode(cause) === 'ENOENT' ? ok(false) : err('IO_ERROR');
  }
}

/** The sorted names in a private folder, or undefined when it is absent. More than `max` names are refused. */
export function listPrivateDirectory(path: string, max: number): Result<readonly string[] | undefined> {
  const dir = inspectLeaf(path, 'directory');
  if (!dir.ok) return dir;
  if (dir.value === undefined) return ok(undefined);
  let names: string[];
  try {
    names = readdirSync(path).sort();
  } catch {
    return err('IO_ERROR');
  }
  return names.length > max ? err('INPUT_TOO_LARGE') : ok(names);
}

/** Remove a private folder that holds nothing. A folder with an entry stays. */
export function removeEmptyPrivateDirectory(path: string): Result<void> {
  const dir = inspectLeaf(path, 'directory');
  if (!dir.ok) return dir;
  if (dir.value === undefined) return ok(undefined);
  try {
    rmdirSync(path);
    return ok(undefined);
  } catch (cause) {
    return errorCode(cause) === 'ENOENT' ? ok(undefined) : err('IO_ERROR');
  }
}
