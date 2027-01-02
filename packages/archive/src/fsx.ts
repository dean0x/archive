import { randomBytes } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, ftruncateSync, futimesSync, linkSync, lstatSync, mkdirSync,
  opendirSync, openSync, readdirSync, readSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { NAMES, err, ok, parseStagingName } from '@internal/contract';
import type { Result } from '@internal/contract';
import { HOOK_FILE_WAIT_MS, system, whileBusy } from './system.js';
import type { BusyRules, SystemRules } from './system.js';

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const CREATE = constants.O_CREAT | constants.O_EXCL | system.noFollow;
const BLOCK_BYTES = 64 * 1024;
const REPAIR_BLOCKS = 256;
const LOOKS_AGAIN = 3;
const INVALID_PATH = /[\u0000-\u001f\u007f]/;

process.umask(0o077);

export type PathStat = (path: string) => BigIntStats;
export type PathKind = 'file' | 'directory';
export type FileAccess = 'read' | 'update' | 'append' | 'exclusive';

/**
 * How a written file reaches the disk. `flush`: `fsyncSync` on the file. `through`: the file is open with O_SYNC, so
 * its bytes are at the drive when the write returns, and a later full flush of the drive must cover them.
 */
export type FileSync = 'flush' | 'through';

/**
 * How the files of one phase of a group write reach the disk. Each phase ends with a flush of the folder of its files.
 * On macOS `fsyncSync` is a full flush of the drive (about 5 ms), and a write with O_SYNC costs about 0.1 ms: there
 * the files are written through, and the one flush of the folder covers all of them. Each other system flushes each
 * file, as a flush of its folder does not cover the bytes of the files there.
 */
export function phaseSync(platform: NodeJS.Platform): FileSync {
  return platform === 'darwin' ? 'through' : 'flush';
}

function errorCode(cause: unknown): unknown {
  return typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
}

/** True for an absolute path with no control character. No other path is looked at. */
export const isPlainPath = (path: string): boolean => isAbsolute(path) && !INVALID_PATH.test(path);

/**
 * The status of a path, never through a link. While a rename puts a new file over an old one, the path can still give
 * the old file, with a link count of 0. Only then it looks again, a few times. The caller judges what the last look gave.
 */
export function statPath(path: string, stat: PathStat = p => lstatSync(p, { bigint: true })): Result<BigIntStats | undefined> {
  if (!isPlainPath(path)) return err('UNTRUSTED_FILE');
  try {
    let found = stat(path);
    for (let again = 0; again < LOOKS_AGAIN && found.nlink === 0n && found.isFile(); again += 1) found = stat(path);
    return ok(found);
  } catch (cause) {
    return errorCode(cause) === 'ENOENT' ? ok(undefined) : err('UNTRUSTED_FILE');
  }
}

function isPrivate(stat: BigIntStats, kind?: PathKind, links = 1n): boolean {
  if (!system.isOwn(stat)) return false;
  if (stat.isDirectory()) return kind !== 'file' && system.hasMode(stat, DIR_MODE);
  return kind !== 'directory' && stat.isFile() && stat.nlink === links && system.hasMode(stat, FILE_MODE);
}

export function inspectPrivate(path: string, kind?: PathKind, stat?: PathStat, links = 1n): Result<BigIntStats | undefined> {
  const current = statPath(path, stat);
  if (!current.ok || current.value === undefined) return current;
  if (isPrivate(current.value, kind, links)) return current;
  return err(isPrivate(current.value, kind, 0n) ? 'CONCURRENT_CHANGE' : 'UNTRUSTED_FILE');
}

export function sameFile(a: BigIntStats | undefined, b: BigIntStats | undefined) {
  if (a === undefined || b === undefined) return ok(a === b);
  return ok(a.dev === b.dev && a.ino === b.ino);
}

export function sameFileVersion(a: BigIntStats | undefined, b: BigIntStats | undefined): boolean {
  return sameFile(a, b).value && a?.size === b?.size && a?.mtimeNs === b?.mtimeNs;
}

export function makePrivateDir(path: string): Result<void> {
  const before = inspectPrivate(path, 'directory');
  if (!before.ok) return before;
  if (before.value !== undefined) return ok(undefined);
  try {
    mkdirSync(path, DIR_MODE);
  } catch (cause) {
    if (errorCode(cause) !== 'EEXIST') return err('IO_ERROR');
  }
  const after = inspectPrivate(path, 'directory');
  return after.ok && after.value !== undefined ? ok(undefined) : err('UNTRUSTED_FILE');
}

export function stagingName(base: string): Result<string> {
  try {
    return parseStagingName(`${base}.${process.pid}.${randomBytes(12).toString('hex')}${NAMES.stagingSuffix}`);
  } catch {
    return err('IO_ERROR');
  }
}

interface OpenPrivate {
  readonly fd: number;
  readonly stat: BigIntStats;
}

/**
 * Open the leaf. Another process can replace the file while a read opens it: the read then opens the new one, which
 * passes the full check, and a few changes in a row give `CONCURRENT_CHANGE`. A write never moves on to another file.
 */
function openPrivate(path: string, access: FileAccess, through = false): Result<OpenPrivate> {
  let opened = openOnce(path, access, through);
  for (let again = 0; again < LOOKS_AGAIN && access === 'read' && !opened.ok && opened.error.code === 'CONCURRENT_CHANGE'; again += 1) {
    opened = openOnce(path, access, through);
  }
  return opened;
}

/** Open the leaf and check it again on its open handle. A refused handle is closed here. The caller closes an accepted one. */
function openOnce(path: string, access: FileAccess, through: boolean, links = 1n): Result<OpenPrivate> {
  const before = inspectPrivate(path, 'file', undefined, links);
  if (!before.ok) return before;
  const missing = before.value === undefined;
  if (access === 'exclusive' && !missing) return err('CONCURRENT_CHANGE');
  if (missing && (access === 'read' || access === 'update')) return err('NOT_FOUND');
  let flags = constants.O_RDONLY;
  if (access === 'update') flags = constants.O_RDWR;
  if (access === 'append') flags = constants.O_WRONLY | constants.O_APPEND;
  if (access === 'exclusive') flags = constants.O_WRONLY;
  if (through) flags |= constants.O_SYNC;
  let fd: number;
  try {
    fd = openSync(path, flags | (missing ? CREATE : system.noFollow), FILE_MODE);
  } catch (cause) {
    switch (errorCode(cause)) {
      case 'EEXIST': case 'ENOENT': return err('CONCURRENT_CHANGE');
      case 'ELOOP': case 'ENOTDIR': return err('UNTRUSTED_FILE');
      default: return err('IO_ERROR');
    }
  }
  let verdict: Result<BigIntStats>;
  try {
    const current = fstatSync(fd, { bigint: true });
    const previous = before.value;
    const same = previous === undefined || (previous.dev === current.dev && previous.ino === current.ino);
    // A writer can publish a new inode between lstat, open and fstat. Never read that handle.
    if (access === 'read' && (current.nlink === 0n || (!same && isPrivate(current, 'file')))) {
      verdict = err('CONCURRENT_CHANGE');
    } else {
      verdict = same && isPrivate(current, 'file', links) ? ok(current) : err('UNTRUSTED_FILE');
    }
  } catch {
    verdict = err('IO_ERROR');
  }
  if (verdict.ok) return ok({ fd, stat: verdict.value });
  try { closeSync(fd); } catch { return err('IO_ERROR'); }
  return verdict;
}

/** The caller checks ancestors. This function checks the leaf again on its open handle. */
export function withPrivateHandle<T>(
  path: string, access: FileAccess, fn: (fd: number, stat: BigIntStats) => Result<T>, through = false,
): Result<T> {
  const opened = openPrivate(path, access, through);
  if (!opened.ok) return opened;
  const { fd, stat } = opened.value;
  let result: Result<T>;
  try {
    result = fn(fd, stat);
  } catch {
    result = err('IO_ERROR');
  }
  try { closeSync(fd); } catch { result = err('IO_ERROR'); }
  return result;
}

export function readPrivate(path: string, maxBytes: number): Result<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes >= 0x7fffffff) return err('BAD_INPUT');
  return withPrivateHandle(path, 'read', (fd, stat) => {
    if (stat.size > BigInt(maxBytes)) return err('INPUT_TOO_LARGE');
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    if (BigInt(count) !== stat.size) return err('CONCURRENT_CHANGE');
    return ok(bytes.subarray(0, count));
  });
}

function inspectPublishFolder(folder: string): Result<BigIntStats | undefined> {
  const dir = statPath(folder);
  if (!dir.ok || dir.value === undefined) return dir;
  return dir.value.isDirectory() && system.isOwn(dir.value) && system.modeBits(dir.value, 0o022) === 0
    ? dir : err('UNTRUSTED_FILE');
}

/** The caller checks ancestors. Only remove a proven staging name, never the published name. */
export function repairPublishedFile(
  path: string, maxBytes: number, matches: (bytes: Buffer) => boolean,
): boolean {
  const prefix = `${basename(path)}.`;
  const isStage = (name: string): boolean => name.startsWith(prefix) &&
    /^[1-9][0-9]{0,15}\.[0-9a-f]{24}\.tmp(?![\s\S])/u.test(name.slice(prefix.length));
  const opened = openOnce(path, 'read', false, 2n);
  if (!opened.ok) return false;
  const { fd, stat } = opened.value;
  const folder = dirname(path);
  try {
    if (stat.size > BigInt(maxBytes)) return false;
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    const matchesFile = (): boolean => {
      try {
        const count = readSync(fd, bytes, 0, bytes.length, 0);
        return BigInt(count) === stat.size && matches(bytes.subarray(0, count));
      } catch { return false; }
    };
    if (!matchesFile()) return false;
    const inspectFolder = () => inspectPublishFolder(folder);
    const names = listNames(folder, 100_000, inspectFolder);
    if (!names.ok) return false;
    const original = (name: string): boolean => {
      const found = inspectPrivate(name, 'file', undefined, 2n);
      return found.ok && found.value !== undefined && sameFile(found.value, stat).value &&
        found.value.size === stat.size && found.value.mtimeNs === stat.mtimeNs;
    };
    const stage = names.value.find(name => isStage(name) && original(join(folder, name)));
    if (stage === undefined) return false;
    const staged = join(folder, stage);
    return removeWithWait(() => {
      if (system.busyLimitMs > 0) {
        const dir = inspectFolder();
        if (!dir.ok) return dir;
        if (dir.value === undefined || !isStage(stage) || !original(staged) || !matchesFile()) return err('CONCURRENT_CHANGE');
      }
      if (!original(path)) return err('CONCURRENT_CHANGE');
      unlinkSync(staged);
      return ok(undefined);
    }, { limitMs: HOOK_FILE_WAIT_MS }).ok;
  } catch {
    return false;
  } finally {
    try { closeSync(fd); } catch { /* The result stands. */ }
  }
}

export function unlinkIfPresent(path: string): Result<void> {
  if (system.busyLimitMs === 0) return removeWithWait(() => { unlinkSync(path); return ok(undefined); });
  const inspect = (): Result<BigIntStats | undefined> => {
    const current = statPath(path);
    if (!current.ok || current.value === undefined) return current;
    return current.value.isFile() ? current : err('UNTRUSTED_FILE');
  };
  return removeChecked(inspect, () => unlinkSync(path), { limitMs: HOOK_FILE_WAIT_MS });
}

/** Read at most `maxBytes` from the start of a private file. A shorter file gives all its bytes. */
export function readPrivateHead(path: string, maxBytes: number): Result<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > BLOCK_BYTES) return err('BAD_INPUT');
  return withPrivateHandle(path, 'read', (fd, stat) => {
    const length = Number(stat.size < BigInt(maxBytes) ? stat.size : BigInt(maxBytes));
    const bytes = Buffer.alloc(length);
    if (readSync(fd, bytes, 0, length, 0) !== length) return err('CONCURRENT_CHANGE');
    return ok(bytes);
  });
}

/**
 * The `lstat` of a source file of another program: a regular file with one link, owned by this user, never a link. Its
 * owner is that program, so its mode is not held to 0600. A missing file gives `undefined`. A file that its program
 * removes at that moment can show no link, and gives `CONCURRENT_CHANGE`.
 */
export function inspectSource(path: string): Result<BigIntStats | undefined> {
  const current = statPath(path);
  if (!current.ok || current.value === undefined) return current;
  const { nlink } = current.value;
  if (nlink === 0n) return err('CONCURRENT_CHANGE');
  return current.value.isFile() && system.isOwn(current.value) && nlink === 1n ? current : err('UNTRUSTED_FILE');
}

/** Open a source file for reading. A file that `inspectSource` refuses is not opened. A missing file gives `NOT_FOUND`. */
export function withSourceHandle<T>(path: string, fn: (fd: number, stat: BigIntStats) => Result<T>): Result<T> {
  const before = inspectSource(path);
  // A scan of many files skips a file that is refused. A file that goes away must not stop it.
  if (!before.ok) return before.error.code === 'CONCURRENT_CHANGE' ? err('UNTRUSTED_FILE') : before;
  if (before.value === undefined) return err('NOT_FOUND');
  try {
    const fd = openSync(path, constants.O_RDONLY | system.noFollow);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || !system.isOwn(stat) || stat.nlink !== 1n ||
          stat.dev !== before.value.dev || stat.ino !== before.value.ino) return err('UNTRUSTED_FILE');
      return fn(fd, stat);
    } finally {
      closeSync(fd);
    }
  } catch {
    return err('IO_ERROR');
  }
}

/** The first bytes of a user-owned source file, at most `maxBytes`. The caller takes only the complete lines. */
export function readSourceHead(path: string, maxBytes: number): Result<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > BLOCK_BYTES * 16) return err('BAD_INPUT');
  return withSourceHandle(path, fd => {
    const bytes = Buffer.allocUnsafe(maxBytes);
    return ok(bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0)));
  });
}

/** Read only the first complete line of a user-owned source file. */
export function readSourceFirstLine(path: string): Result<string> {
  const line = withSourceHandle(path, fd => {
    const bytes = Buffer.allocUnsafe(BLOCK_BYTES);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    const end = bytes.subarray(0, count).indexOf(0x0a);
    return end < 0 ? err('BAD_INPUT') : ok(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end)));
  });
  return !line.ok && line.error.code === 'NOT_FOUND' ? err('UNTRUSTED_FILE') : line;
}

function persist(fd: number, bytes: string | Uint8Array, sync: FileSync = 'flush'): Result<void> {
  writeFileSync(fd, bytes);
  if (sync === 'flush') fsyncSync(fd);
  return ok(undefined);
}

export function createPrivate(path: string, bytes: string | Uint8Array): Result<void> {
  return withPrivateHandle(path, 'exclusive', fd => persist(fd, bytes));
}

/** Create a complete private file for the hook. The worker syncs published files. */
export function createPrivateUnsynced(path: string, bytes: string | Uint8Array): Result<void> {
  const written = writePrivateUnsynced(path, bytes);
  return written.ok ? ok(undefined) : written;
}

export function writePrivateUnsynced(path: string, bytes: string | Uint8Array): Result<BigIntStats> {
  return withPrivateHandle(path, 'exclusive', (fd, stat) => {
    writeFileSync(fd, bytes);
    return ok(stat);
  });
}

export function syncPrivate(path: string): Result<void> {
  return withPrivateHandle(path, system.flushAccess, fd => {
    fsyncSync(fd);
    return ok(undefined);
  });
}

export function appendPrivate(path: string, bytes: string | Uint8Array, sync: FileSync = 'flush'): Result<void> {
  return withPrivateHandle(path, 'append', fd => persist(fd, bytes, sync), sync === 'through');
}

/** Set the modification time of a private file to now. A live worker does this to keep its pid file fresh. */
export function touchPrivate(path: string, now: Date = new Date()): Result<void> {
  return withPrivateHandle(path, 'update', fd => {
    futimesSync(fd, now, now);
    return ok(undefined);
  });
}

interface RemoveOptions {
  readonly expected?: BigIntStats;
  readonly limitMs?: number | undefined;
  readonly rules?: BusyRules;
}

function removeWithWait(run: () => Result<void>, options: RemoveOptions = {}): Result<void> {
  try { return whileBusy(run, options.limitMs, options.rules); }
  catch (cause) { return errorCode(cause) === 'ENOENT' ? ok(undefined) : err('IO_ERROR'); }
}

function removeChecked(
  inspect: () => Result<BigIntStats | undefined>, remove: () => void, options: RemoveOptions = {},
): Result<void> {
  let previous: BigIntStats | undefined;
  return removeWithWait(() => {
    const current = inspect();
    if (!current.ok) return current;
    if (previous !== undefined && !sameFileVersion(current.value, previous)) return err('CONCURRENT_CHANGE');
    if (current.value === undefined) return ok(undefined);
    if (options.expected !== undefined && !sameFile(current.value, options.expected).value) return err('CONCURRENT_CHANGE');
    previous = current.value;
    remove();
    return ok(undefined);
  }, options);
}

export function removePrivate(path: string, options?: RemoveOptions): Result<void> {
  return removeChecked(() => inspectPrivate(path, 'file'), () => unlinkSync(path), options);
}

/** A temp file that holds the new bytes of a private file and is not yet in its place. */
export interface StagedFile {
  /** Check the target and the temp file, then rename. A refusal removes the temp file. */
  readonly commit: () => Result<void>;
  /** Remove the temp file. After a commit it does nothing. */
  readonly discard: () => void;
}

function stagingPath(path: string, nameFor: (base: string) => Result<string>): Result<string> {
  try {
    const name = nameFor(basename(path));
    if (!name.ok) return name;
    const parsed = parseStagingName(name.value);
    if (!parsed.ok) return parsed;
    const temp = join(dirname(path), parsed.value);
    return temp === path ? err('BAD_INPUT') : ok(temp);
  } catch {
    return err('IO_ERROR');
  }
}

/** The first half of `atomicWrite`: the temp file. The caller commits it or discards it. */
export function stageWrite(
  path: string, bytes: string | Uint8Array, nameFor: (base: string) => Result<string> = stagingName,
  sync: boolean | 'through' = true,
): Result<StagedFile> {
  const before = inspectPrivate(path, 'file');
  if (!before.ok) return before;
  const name = stagingPath(path, nameFor);
  if (!name.ok) return name;
  const temp = name.value;
  let created: BigIntStats | undefined;
  // Only the file that this call made is removed. A file of another writer at the temp name stays.
  const hookLimit = sync === false && system.busyLimitMs > 0 ? HOOK_FILE_WAIT_MS : undefined;
  const discard = (limitMs = hookLimit): void => {
    if (created === undefined) return;
    removePrivate(temp, { expected: created, limitMs });
    created = undefined;
  };
  const commit = (): Result<void> => {
    let previous: { target: BigIntStats | undefined; temp: BigIntStats } | undefined;
    const move = (): Result<void> => {
      const after = inspectPrivate(path, 'file');
      if (!after.ok) return after;
      const current = after.value;
      if (previous === undefined && !sameFile(current, before.value).value) return err('CONCURRENT_CHANGE');
      const staged = inspectPrivate(temp, 'file');
      if (staged.ok && previous !== undefined && !sameFileVersion(staged.value, previous.temp)) {
        created = undefined;
        return err('CONCURRENT_CHANGE');
      }
      if (previous !== undefined && !sameFileVersion(current, previous.target)) return err('CONCURRENT_CHANGE');
      if (!staged.ok || created === undefined || staged.value?.dev !== created.dev || staged.value.ino !== created.ino) {
        return err('UNTRUSTED_FILE');
      }
      previous = { target: current, temp: staged.value };
      renameSync(temp, path);
      created = undefined;
      return ok(undefined);
    };
    const end = hookLimit === undefined ? undefined : performance.now() + hookLimit;
    try {
      return whileBusy(move, hookLimit);
    } catch {
      return err('IO_ERROR');
    } finally {
      discard(end === undefined ? undefined : end - performance.now());
    }
  };
  const write = withPrivateHandle(temp, 'exclusive', (fd, stat) => {
    created = stat;
    writeFileSync(fd, bytes);
    if (sync === true) fsyncSync(fd);
    return ok(undefined);
  }, sync === 'through');
  if (write.ok) return ok({ commit, discard });
  discard();
  return write;
}

export function atomicWrite(
  path: string, bytes: string | Uint8Array, nameFor: (base: string) => Result<string> = stagingName,
  sync: boolean | 'through' = true,
): Result<void> {
  const staged = stageWrite(path, bytes, nameFor, sync);
  return staged.ok ? staged.value.commit() : staged;
}

/** How the owner of a store file replaces it: at once, or as a temp file that its caller renames later. */
export type ReplaceFile = typeof atomicWrite;

export interface UserFile {
  readonly bytes: Buffer;
  readonly stat: BigIntStats;
}

/**
 * Read a file that this user owns and another tool created, so its mode is free. It is a regular file with one link and
 * never a link. A missing file gives `undefined`. The handle is checked again after the open.
 */
export function readUserFile(path: string, maxBytes: number): Result<UserFile | undefined> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes >= 0x7fffffff) return err('BAD_INPUT');
  const before = statPath(path);
  if (!before.ok) return before;
  if (before.value === undefined) return ok(undefined);
  if (!before.value.isFile() || !system.isOwn(before.value) || before.value.nlink !== 1n) return err('UNTRUSTED_FILE');
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | system.noFollow);
  } catch (cause) {
    switch (errorCode(cause)) {
      case 'ENOENT': return err('CONCURRENT_CHANGE');
      case 'ELOOP': case 'ENOTDIR': return err('UNTRUSTED_FILE');
      default: return err('IO_ERROR');
    }
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || !system.isOwn(stat) || stat.nlink !== 1n || stat.dev !== before.value.dev || stat.ino !== before.value.ino) {
      return err('CONCURRENT_CHANGE');
    }
    if (stat.size > BigInt(maxBytes)) return err('INPUT_TOO_LARGE');
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    return BigInt(count) === stat.size ? ok({ bytes: bytes.subarray(0, count), stat }) : err('CONCURRENT_CHANGE');
  } catch {
    return err('IO_ERROR');
  } finally {
    try { closeSync(fd); } catch { /* The read result stands. */ }
  }
}

/**
 * Replace a file of this user through an exclusive temp file and a rename. The temp file gets `mode` and its bytes are
 * on disk before `beforeRename` runs. A failed check leaves the old file in place and removes the temp file.
 */
export function replaceUserFile(
  path: string, bytes: Uint8Array, mode: number, beforeRename: () => Result<void>, rules: BusyRules = system,
): Result<void> {
  const name = stagingName(basename(path));
  if (!name.ok) return name;
  const temp = join(dirname(path), name.value);
  let created: BigIntStats | undefined;
  try {
    const written = withPrivateHandle(temp, 'exclusive', (fd, stat) => {
      created = stat;
      fchmodSync(fd, mode);
      return persist(fd, bytes);
    });
    if (!written.ok) return written;
    return whileBusy((): Result<void> => {
      let check: Result<void>;
      try { check = beforeRename(); } catch { return err('IO_ERROR'); }
      if (!check.ok) return check;
      const staged = statPath(temp);
      if (!staged.ok || created === undefined || staged.value?.dev !== created.dev || staged.value.ino !== created.ino) {
        return err('UNTRUSTED_FILE');
      }
      renameSync(temp, path);
      created = undefined;
      return ok(undefined);
    }, undefined, rules);
  } catch {
    return err('IO_ERROR');
  } finally {
    if (created !== undefined) removeChecked(() => statPath(temp), () => unlinkSync(temp), { expected: created, rules });
  }
}

/**
 * Make a private file that appears complete or not at all: the bytes go to a temp file in the same folder, and a hard
 * link publishes it, which fails if the name is there. `taken`: a file of another writer is there, and it stays.
 * `refused`: `mayPublish`, asked directly before the link, said no. No failure removes a file at `path`.
 */
export function publishNewFile(
  path: string, bytes: Uint8Array, mayPublish: () => boolean,
): Result<'made' | 'taken' | 'refused'> {
  const name = stagingName(basename(path));
  if (!name.ok) return name;
  const temp = join(dirname(path), name.value);
  const folder = dirname(path);
  let outcome: 'made' | 'taken' | 'refused';
  try {
    const written = createPrivate(temp, bytes);
    if (!written.ok) return written;
    if (!mayPublish()) return ok('refused');
    try {
      linkSync(temp, path);
      outcome = 'made';
    } catch (cause) {
      if (errorCode(cause) !== 'EEXIST') return err('IO_ERROR');
      repairPublishedFile(path, bytes.length, found => found.equals(bytes));
      outcome = 'taken';
    }
  } catch {
    return err('IO_ERROR');
  } finally {
    // The name is random and ours. After the link it is the second name of the new file.
    try { unlinkSync(temp); } catch { /* A leftover temp file is harmless. */ }
  }
  if (outcome === 'taken') return ok(outcome);
  const synced = syncDirectory(folder);
  return synced.ok ? ok(outcome) : synced;
}

/** Flush the entries of a folder to disk, so a rename or a create in it survives a crash. */
export function syncDirectory(path: string): Result<void> {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | system.folderOnly);
  } catch {
    return err('IO_ERROR');
  }
  try {
    if (system.flushesFolders) fsyncSync(fd);
    return ok(undefined);
  } catch {
    return err('IO_ERROR');
  } finally {
    try { closeSync(fd); } catch { /* The sync result stands. */ }
  }
}

/**
 * Move a private file to a name in the same folder, then flush the folder. The name may be absent or a private file,
 * which the move replaces. The caller guards both paths.
 */
export function renamePrivate(from: string, to: string): Result<void> {
  if (dirname(from) !== dirname(to)) return err('BAD_INPUT');
  let before: { readonly source: BigIntStats; readonly target: BigIntStats | undefined } | undefined;
  let moved: Result<void>;
  try {
    moved = whileBusy(() => {
      const source = inspectPrivate(from, 'file');
      if (!source.ok) return source;
      if (source.value === undefined) return err(before === undefined ? 'NOT_FOUND' : 'CONCURRENT_CHANGE');
      const target = inspectPrivate(to, 'file');
      if (!target.ok) return target;
      if (before !== undefined && (!sameFileVersion(source.value, before.source) || !sameFileVersion(target.value, before.target))) {
        return err('CONCURRENT_CHANGE');
      }
      before = { source: source.value, target: target.value };
      renameSync(from, to);
      return ok(undefined);
    });
  } catch {
    return err('IO_ERROR');
  }
  return moved.ok ? syncDirectory(dirname(to)) : moved;
}

/** Remove an empty private folder. A missing folder is ok; a link or a foreign folder is refused. */
export function removePrivateDir(path: string): Result<void> {
  return removeChecked(() => inspectPrivate(path, 'directory'), () => rmdirSync(path));
}

/** Remove a partial last line from a private file. */
export function truncateToLastNewline(path: string): Result<void> {
  const result = withPrivateHandle(path, 'update', (fd, stat) => {
    if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) return err('INPUT_TOO_LARGE');
    const size = Number(stat.size);
    if (size === 0) return ok(undefined);
    const bytes = Buffer.alloc(BLOCK_BYTES);
    let end = size;
    // Bound the scan even if a damaged file has no complete line near its tail.
    for (let block = 0; block < REPAIR_BLOCKS && end > 0; block += 1) {
      const start = Math.max(0, end - BLOCK_BYTES);
      const length = end - start;
      if (readSync(fd, bytes, 0, length, start) !== length) return err('CONCURRENT_CHANGE');
      const last = bytes.subarray(0, length).lastIndexOf(0x0a);
      if (last >= 0) {
        const cut = start + last + 1;
        if (cut !== size) { ftruncateSync(fd, cut); fsyncSync(fd); }
        return ok(undefined);
      }
      end = start;
    }
    if (end !== 0) return err('INPUT_TOO_LARGE');
    ftruncateSync(fd, 0);
    fsyncSync(fd);
    return ok(undefined);
  });
  return !result.ok && result.error.code === 'NOT_FOUND' ? ok(undefined) : result;
}

export function pidAlive(pid: number, signal: (pid: number, signal: 0) => void = process.kill): Result<boolean> {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return err('BAD_INPUT');
  try {
    signal(pid, 0);
    return ok(true);
  } catch (cause) {
    switch (errorCode(cause)) {
      case 'EPERM': return ok(true);
      case 'ESRCH': return ok(false);
      default: return err('IO_ERROR');
    }
  }
}

function listNames(
  path: string, maxEntries: number, inspect: () => Result<BigIntStats | undefined>,
): Result<readonly string[]> {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 0 || maxEntries > 1_000_000) return err('BAD_INPUT');
  const before = inspect();
  if (!before.ok) return before;
  if (before.value === undefined) return err('NOT_FOUND');
  try {
    const dir = opendirSync(path);
    try {
      const after = inspect();
      if (!after.ok || after.value?.ino !== before.value.ino || after.value.dev !== before.value.dev) return err('UNTRUSTED_FILE');
      const names: string[] = [];
      for (let i = 0; i <= maxEntries; i += 1) {
        const entry = dir.readSync();
        if (entry === null) return ok(names);
        if (i === maxEntries) return err('INPUT_TOO_LARGE');
        names.push(entry.name);
      }
      return err('INTERNAL');
    } finally {
      dir.closeSync();
    }
  } catch {
    return err('IO_ERROR');
  }
}

export function listPrivateDir(path: string, maxEntries: number): Result<readonly string[]> {
  return listNames(path, maxEntries, () => inspectPrivate(path, 'directory'));
}

/** List a user-owned folder of Claude Code: a real folder of this user, never a link. Its mode is not held to 0700. */
export function listSourceDir(path: string, maxEntries: number): Result<readonly string[]> {
  return listNames(path, maxEntries, () => {
    const stat = statPath(path);
    if (!stat.ok || stat.value === undefined) return stat;
    return stat.value.isDirectory() && system.isOwn(stat.value) ? stat : err('UNTRUSTED_FILE');
  });
}

export function descriptorStat(fd: number): Result<BigIntStats> {
  try {
    return ok(fstatSync(fd, { bigint: true }));
  } catch (cause) {
    return errorCode(cause) === 'EBADF' ? err('NOT_FOUND') : err('IO_ERROR');
  }
}

export type DescriptorLister = (path: string) => readonly string[];

// List names only. A Dir read also runs lstat on each /dev/fd entry, and that fails with EBADF
// on some macOS versions (seen on Darwin 25), so every read fails. A names-only listing makes no per-entry call.
// A listed descriptor that closes before fstat is skipped by the caller.
// The listing reads all names before the 4,096 count check. Its cost is bounded by the descriptor limit of the
// process, not by this code. The scan fails closed above the cap. Do not read each entry (per-entry stat) to bound it.
function descriptorIds(path: string, list: DescriptorLister): Result<readonly number[]> {
  const limit = 4_096;
  let names: readonly string[];
  try {
    names = list(path);
  } catch {
    return err('IO_ERROR');
  }
  if (names.length > limit) return err('IO_ERROR');
  const ids: number[] = [];
  for (const name of names) {
    if (!/^\d{1,10}$/.test(name)) return err('IO_ERROR');
    const fd = Number(name);
    if (fd > 0x7fffffff) return err('IO_ERROR');
    ids.push(fd);
  }
  return ok(ids);
}

// Node does not expose SQLite's file descriptor. List open descriptors on supported hosts.
export function openFileDescriptors(
  list: DescriptorLister = readdirSync, rules: Pick<SystemRules, 'openFilesFolder'> = system,
): Result<ReadonlyMap<number, BigIntStats>> {
  if (rules.openFilesFolder === undefined) return err('IO_ERROR');
  const ids = descriptorIds(rules.openFilesFolder, list);
  if (!ids.ok) return ids;
  const files = new Map<number, BigIntStats>();
  for (const fd of ids.value) {
    const stat = descriptorStat(fd);
    if (stat.ok && stat.value.isFile()) files.set(fd, stat.value);
    if (!stat.ok && stat.error.code !== 'NOT_FOUND') return stat;
  }
  return ok(files);
}
