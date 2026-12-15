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

export interface SourceLine {
  /** The line without its newline. It is valid during the visit only. */
  readonly bytes: Buffer;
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
  readonly previous: SourceFileOffset | undefined;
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

function fingerprint(fd: number, key: Buffer, label: 'head' | 'tail', start: number, end: number): Result<string> {
  const bytes = Buffer.allocUnsafe(end - start);
  if (readSync(fd, bytes, 0, bytes.length, start) !== bytes.length) return err('CONCURRENT_CHANGE');
  return ok(createHmac('sha256', key).update(label).update('\n').update(bytes).digest('hex'));
}

const headFingerprint = (fd: number, key: Buffer, offset: number) =>
  fingerprint(fd, key, 'head', 0, Math.min(FINGERPRINT_BYTES, offset));
const tailFingerprint = (fd: number, key: Buffer, offset: number) =>
  fingerprint(fd, key, 'tail', Math.max(0, offset - FINGERPRINT_BYTES), offset);

/** A source that shrank, or whose head or tail fingerprint changed, is read again from its start. */
function changed(fd: number, size: number, key: Buffer, previous: SourceFileOffset | undefined): Result<boolean> {
  if (previous === undefined) return ok(false);
  if (size < previous.size || size < previous.offset) return ok(true);
  const head = headFingerprint(fd, key, previous.offset);
  if (!head.ok) return head;
  if (head.value !== previous.head_fingerprint) return ok(true);
  const tail = tailFingerprint(fd, key, previous.offset);
  return tail.ok ? ok(tail.value !== previous.tail_fingerprint) : tail;
}

/**
 * True if the file is not what the stored offsets describe: another size, another mtime, or another head or tail
 * fingerprint. The catch-up uses it to find a source that has bytes to capture. It reads nothing but the fingerprints.
 */
export function sourceDiffers(path: string, key: Buffer, previous: SourceFileOffset): Result<boolean> {
  return withSourceHandle(path, (fd, stat) => {
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size)) return err('INPUT_TOO_LARGE');
    if (size !== previous.size || Number(stat.mtimeMs) !== previous.mtime_ms) return ok(true);
    return changed(fd, size, key, previous);
  });
}

function countLines(fd: number, end: number): Result<number> {
  const block = Buffer.allocUnsafe(BLOCK_BYTES);
  let lines = 0;
  for (let position = 0; position < end; position += BLOCK_BYTES) {
    const length = Math.min(BLOCK_BYTES, end - position);
    if (readSync(fd, block, 0, length, position) !== length) return err('CONCURRENT_CHANGE');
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
  fd: number, first: number, size: number, maxBytes: number, visit: (bytes: Buffer, index: number) => Result<boolean>,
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
    if (readSync(fd, block, 0, length, position) !== length) return err('CONCURRENT_CHANGE');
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
        const taken = visit(Buffer.concat(parts, used), passed);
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

/**
 * Read the complete lines of a source file from its stored offset, or from the start if the file changed.
 * `begin` runs once, before the first line, and says whether the run started over: its visitor then takes the lines.
 */
export function readSourceLines(
  path: string, options: ReadOptions, begin: (rescanned: boolean) => Result<LineVisitor>,
): Result<ReadOutcome> {
  const { key, name, previous, maxBytes } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) return err('BAD_INPUT');
  return withSourceHandle(path, (fd, stat) => {
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size)) return err('INPUT_TOO_LARGE');
    const rescan = changed(fd, size, key, previous);
    if (!rescan.ok) return rescan;
    const first = rescan.value || previous === undefined ? 0 : previous.offset;
    const visitor = begin(rescan.value);
    if (!visitor.ok) return visitor;
    let base: Result<number> | undefined;
    const walk = walkLines(fd, first, size, maxBytes, (bytes, index) => visitor.value({
      bytes,
      hashKey: () => {
        base ??= countLines(fd, first);
        return base.ok ? ok(hashKey(key, name, base.value + index + 1, bytes)) : base;
      },
    }));
    if (!walk.ok) return walk;
    const { offset, oversize, complete } = walk.value;

    const head = headFingerprint(fd, key, offset);
    if (!head.ok) return head;
    const tail = tailFingerprint(fd, key, offset);
    if (!tail.ok) return tail;
    return ok({
      offsets: {
        offset, size, mtime_ms: Number(stat.mtimeMs), fingerprint: null,
        head_fingerprint: head.value, tail_fingerprint: tail.value,
      },
      rescanned: rescan.value, oversize, complete,
    });
  });
}
