import { createHmac } from 'node:crypto';
import { readSync } from 'node:fs';
import { err, ok } from '@internal/contract';
import type { Result, SourceFileOffset } from '@internal/contract';
import { withSourceHandle } from '../fsx.js';

/** A longer line gives no event. The reader skips it and keeps at most this many bytes of it. */
export const MAX_LINE_BYTES = 8 * 1024 * 1024;
/** The head and the tail fingerprint each cover at most this many bytes. */
export const FINGERPRINT_BYTES = 4096;
const BLOCK_BYTES = 64 * 1024;
const LF = 0x0a;
const KEY_CHARS = 32;

/** The offsets that the reader owns. The writer sets `last_seq`, and rule 7 sets `open_tool_pairs`. */
export type ReadOffsets = Omit<SourceFileOffset, 'last_seq' | 'open_tool_pairs'>;

/** What the change test and the read take from the offsets of the last run. */
export type LinePlace = Pick<SourceFileOffset, 'offset' | 'size' | 'head_fingerprint' | 'tail_fingerprint'>;

export interface SourceLine {
  /** The line without its newline. It is valid during the visit only. */
  readonly bytes: Buffer;
  /** The offset of the first byte of the line in the source. */
  readonly start: number;
  /**
   * The entry key of a line that has no uuid: `h:` and the first 32 hex chars of the HMAC over
   * `<name>\n<line number>\n<raw line>`. The line number counts from the file start. It is counted on first use.
   */
  hashKey(): Result<string>;
}

/** Return ok(true) to take the line. Return ok(false) to stop before it: the offset then stays at its start. */
export type LineVisitor = (line: SourceLine) => Result<boolean>;

export interface ReadOptions {
  /** The HMAC key from `state.json`, as bytes. */
  readonly key: Buffer;
  /** The name of the file relative to its session. It is part of the `h:` key. */
  readonly name: string;
  readonly previous: LinePlace | undefined;
  /** The run stops at a line boundary once it took this many bytes. */
  readonly maxBytes: number;
}

export interface ReadOutcome {
  readonly offsets: ReadOffsets;
  /** True if the stored offsets did not fit the file, so the run started at the file start. */
  readonly rescanned: boolean;
  /** The lines over the line cap that this run passed. */
  readonly oversize: number;
  /** False if the run stopped before the last complete line. */
  readonly complete: boolean;
}

/** Copy `length` bytes from `position` of a source into the start of `target`. It gives the count of bytes copied. */
type ReadAt = (target: Buffer, length: number, position: number) => number;

const fileBytes = (fd: number): ReadAt => (target, length, position) => readSync(fd, target, 0, length, position);
const heldBytes = (bytes: Buffer): ReadAt => (target, length, position) => bytes.copy(target, 0, position, position + length);

function fingerprint(read: ReadAt, key: Buffer, label: 'head' | 'tail', start: number, end: number): Result<string> {
  const bytes = Buffer.allocUnsafe(end - start);
  if (read(bytes, bytes.length, start) !== bytes.length) return err('CONCURRENT_CHANGE');
  return ok(createHmac('sha256', key).update(label).update('\n').update(bytes).digest('hex'));
}

const headFingerprint = (read: ReadAt, key: Buffer, offset: number) =>
  fingerprint(read, key, 'head', 0, Math.min(FINGERPRINT_BYTES, offset));
const tailFingerprint = (read: ReadAt, key: Buffer, offset: number) =>
  fingerprint(read, key, 'tail', Math.max(0, offset - FINGERPRINT_BYTES), offset);

/** A source that shrank, or whose head or tail fingerprint changed, is read again from its start. */
function changed(read: ReadAt, size: number, key: Buffer, previous: LinePlace | undefined): Result<boolean> {
  if (previous === undefined) return ok(false);
  if (size < previous.size || size < previous.offset) return ok(true);
  const head = headFingerprint(read, key, previous.offset);
  if (!head.ok) return head;
  if (head.value !== previous.head_fingerprint) return ok(true);
  const tail = tailFingerprint(read, key, previous.offset);
  return tail.ok ? ok(tail.value !== previous.tail_fingerprint) : tail;
}

/** True if a file no longer holds the bytes that the offsets describe. A file that only grew does. */
export function sourceRewritten(path: string, key: Buffer, previous: LinePlace): Result<boolean> {
  return withSourceHandle(path, (fd, stat) => changed(fileBytes(fd), Number(stat.size), key, previous));
}

/**
 * The complete line that ends at `end`, without its newline, for a reader that needs the row before a stored offset.
 * Undefined if no line ends there, or if that line is over the line cap.
 */
export function readLineBefore(path: string, end: number): Result<Buffer | undefined> {
  if (!Number.isSafeInteger(end) || end < 1) return ok(undefined);
  return withSourceHandle(path, fd => {
    // Each window is twice as large as the one before it, up to the first one that can hold a line at the cap.
    for (let window = BLOCK_BYTES; window <= 4 * MAX_LINE_BYTES; window *= 2) {
      const from = Math.max(0, end - window);
      const bytes = Buffer.allocUnsafe(end - from);
      if (readSync(fd, bytes, 0, bytes.length, from) !== bytes.length) return err('CONCURRENT_CHANGE');
      if (bytes[bytes.length - 1] !== LF) return ok(undefined);
      const body = bytes.subarray(0, -1);
      const newline = body.lastIndexOf(LF);
      if (newline < 0 && from > 0) continue;
      const line = body.subarray(newline + 1);
      return ok(line.length > MAX_LINE_BYTES ? undefined : line);
    }
    return ok(undefined);
  });
}

/** `sourceRewritten` for a source that is held in memory, such as a decompressed file. */
export const heldRewritten = (bytes: Buffer, key: Buffer, previous: LinePlace): Result<boolean> =>
  changed(heldBytes(bytes), bytes.length, key, previous);

/**
 * True if the file is not what the stored offsets describe: another size, another mtime, or another head or tail
 * fingerprint. The catch-up uses it to find a source that has bytes to capture. It reads nothing but the fingerprints.
 */
export function sourceDiffers(path: string, key: Buffer, previous: SourceFileOffset): Result<boolean> {
  return withSourceHandle(path, (fd, stat) => {
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size)) return err('INPUT_TOO_LARGE');
    if (size !== previous.size || Number(stat.mtimeMs) !== previous.mtime_ms) return ok(true);
    return changed(fileBytes(fd), size, key, previous);
  });
}

function countLines(read: ReadAt, end: number): Result<number> {
  const block = Buffer.allocUnsafe(BLOCK_BYTES);
  let lines = 0;
  for (let position = 0; position < end; position += BLOCK_BYTES) {
    const length = Math.min(BLOCK_BYTES, end - position);
    if (read(block, length, position) !== length) return err('CONCURRENT_CHANGE');
    const view = block.subarray(0, length);
    for (let at = view.indexOf(LF); at >= 0; at = view.indexOf(LF, at + 1)) lines += 1;
  }
  return ok(lines);
}

function hashKey(key: Buffer, name: string, lineNumber: number, bytes: Buffer): string {
  const hmac = createHmac('sha256', key).update(name).update('\n').update(String(lineNumber)).update('\n');
  return `h:${hmac.update(bytes).digest('hex').slice(0, KEY_CHARS)}`;
}

interface Walk {
  /** The end of the last line that the walk took or skipped. */
  readonly offset: number;
  readonly oversize: number;
  readonly complete: boolean;
}

/**
 * Split the bytes from `first` to `size` into complete lines and visit each one with its index from `first`. A line
 * over the line cap is skipped and counted. The walk stops before a line that the visitor refuses, or once it passed
 * `maxBytes`. It never holds more than one line, and never more than the line cap of it.
 */
function walkLines(
  read: ReadAt, first: number, size: number, maxBytes: number,
  visit: (bytes: Buffer, index: number, start: number) => Result<boolean>,
): Result<Walk> {
  const block = Buffer.allocUnsafe(BLOCK_BYTES);
  let parts: Buffer[] = [];
  let used = 0;
  let skipping = false;
  let passed = 0;
  let oversize = 0;
  let offset = first;
  // The block loop is bounded by the file size at open. A line that grows later is left for the next run.
  for (let position = first; position < size; position += BLOCK_BYTES) {
    const length = Math.min(BLOCK_BYTES, size - position);
    if (read(block, length, position) !== length) return err('CONCURRENT_CHANGE');
    const chunk = block.subarray(0, length);
    for (let start = 0; start < length;) {
      const newline = chunk.indexOf(LF, start);
      const stop = newline === -1 ? length : newline;
      if (!skipping && used + (stop - start) > MAX_LINE_BYTES) {
        skipping = true;
        parts = [];
        used = 0;
      } else if (!skipping) {
        // The block buffer is reused, so the piece is copied.
        parts.push(Buffer.from(chunk.subarray(start, stop)));
        used += stop - start;
      }
      if (newline === -1) break;
      start = newline + 1;
      if (skipping) {
        oversize += 1;
        skipping = false;
      } else {
        const taken = visit(Buffer.concat(parts, used), passed, offset);
        if (!taken.ok) return taken;
        if (!taken.value) return ok({ offset, oversize, complete: false });
      }
      parts = [];
      used = 0;
      passed += 1;
      offset = position + start;
      if (offset - first >= maxBytes) return ok({ offset, oversize, complete: false });
    }
  }
  return ok({ offset, oversize, complete: true });
}

function readLines(
  read: ReadAt, size: number, mtimeMs: number, options: ReadOptions,
  begin: (rescanned: boolean) => Result<LineVisitor>,
): Result<ReadOutcome> {
  const { key, name, previous, maxBytes } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) return err('BAD_INPUT');
  if (!Number.isSafeInteger(size)) return err('INPUT_TOO_LARGE');
  const rescan = changed(read, size, key, previous);
  if (!rescan.ok) return rescan;
  const first = rescan.value || previous === undefined ? 0 : previous.offset;
  const visitor = begin(rescan.value);
  if (!visitor.ok) return visitor;
  let base: Result<number> | undefined;
  const walk = walkLines(read, first, size, maxBytes, (bytes, index, start) => visitor.value({
    bytes,
    start,
    hashKey: () => {
      base ??= countLines(read, first);
      return base.ok ? ok(hashKey(key, name, base.value + index + 1, bytes)) : base;
    },
  }));
  if (!walk.ok) return walk;
  const { offset, oversize, complete } = walk.value;

  const head = headFingerprint(read, key, offset);
  if (!head.ok) return head;
  const tail = tailFingerprint(read, key, offset);
  if (!tail.ok) return tail;
  return ok({
    offsets: {
      offset, size, mtime_ms: mtimeMs, fingerprint: null, head_fingerprint: head.value, tail_fingerprint: tail.value,
    },
    rescanned: rescan.value, oversize, complete,
  });
}

/**
 * Read the complete lines of a source file from its stored offset, or from the start if the file changed.
 * `begin` runs once, before the first line, and says whether the run started over: its visitor then takes the lines.
 */
export function readSourceLines(
  path: string, options: ReadOptions, begin: (rescanned: boolean) => Result<LineVisitor>,
): Result<ReadOutcome> {
  return withSourceHandle(path, (fd, stat) =>
    readLines(fileBytes(fd), Number(stat.size), Number(stat.mtimeMs), options, begin));
}

/** `readSourceLines` for a source that is held in memory, such as a decompressed file. */
export function readHeldLines(
  bytes: Buffer, mtimeMs: number, options: ReadOptions, begin: (rescanned: boolean) => Result<LineVisitor>,
): Result<ReadOutcome> {
  return readLines(heldBytes(bytes), bytes.length, mtimeMs, options, begin);
}
