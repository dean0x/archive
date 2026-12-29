import { isUtf8 } from 'node:buffer';
import { readSync } from 'node:fs';
import { err, ok, parseEvent, parseJson } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, Result } from '@internal/contract';
import { readPrivate, withPrivateHandle } from '../fsx.js';
import { guardPath, storePath } from '../guards.js';
import { sessionPaths } from './paths.js';

const BLOCK_BYTES = 64 * 1024;
const LINE_BYTES = 256 * 1024;
const MAX_SCAN_BYTES = 1024 ** 3;
const LF = 0x0a;

type Parser<T> = (data: unknown) => Result<T>;
/** The visitor gets each record and the byte offset after its line. */
type Visitor<T> = (value: T, end: number) => Result<boolean>;

function decode<T>(bytes: Buffer, parse: Parser<T>): Result<T> {
  if (!isUtf8(bytes)) return err('IO_ERROR');
  const json = parseJson(bytes.toString('utf8'));
  if (!json.ok) return err('IO_ERROR');
  const record = parse(json.value);
  return record.ok ? record : err('IO_ERROR');
}

/** Read one bounded JSON document at a path from paths.ts. */
export function readJsonRecord<T>(p: ProjectRef, relPath: string, maxBytes: number, parse: Parser<T>): Result<T> {
  const guard = guardPath(p, relPath, 'read');
  if (!guard.ok) return guard;
  const bytes = readPrivate(storePath(p, relPath), maxBytes);
  return bytes.ok ? decode(bytes.value, parse) : bytes;
}

/** The visitor gets the bytes of each complete line, valid only during the call, and the byte offset after it. */
type LineVisitor = (line: Buffer, end: number) => Result<boolean>;

function scan(fd: number, size: bigint, visit: LineVisitor, start: number): Result<void> {
  const block = Buffer.alloc(BLOCK_BYTES);
  const line = Buffer.alloc(LINE_BYTES);
  const end = size > BigInt(MAX_SCAN_BYTES) ? MAX_SCAN_BYTES : Number(size);
  let used = 0;
  for (let position = start; position < end; position += BLOCK_BYTES) {
    const length = Math.min(BLOCK_BYTES, end - position);
    if (readSync(fd, block, 0, length, position) !== length) return err('CONCURRENT_CHANGE');
    const chunk = block.subarray(0, length);
    for (let start = 0; start < length;) {
      const newline = chunk.indexOf(LF, start);
      const stop = newline === -1 ? length : newline;
      const next = used + stop - start;
      if (next <= LINE_BYTES) chunk.copy(line, used, start, stop);
      used = Math.min(next, LINE_BYTES + 1);
      start = stop + 1;
      if (newline === -1) break;
      if (used > LINE_BYTES) return err('INPUT_TOO_LARGE');
      const result = visit(line.subarray(0, used), position + stop + 1);
      if (!result.ok) return result;
      if (!result.value) return ok(undefined);
      used = 0;
    }
  }
  // The file size at open bounds the scan. An append can leave an incomplete line.
  return size > BigInt(MAX_SCAN_BYTES) ? err('INPUT_TOO_LARGE') : ok(undefined);
}

/** Pass a path from paths.ts. Returning ok(false) stops the scan. `start` is the offset of the first line to read. */
export function scanLines(p: ProjectRef, relPath: string, visit: LineVisitor, start = 0): Result<void> {
  const guard = guardPath(p, relPath, 'read');
  if (!guard.ok) return guard;
  if (!Number.isSafeInteger(start) || start < 0) return err('BAD_INPUT');
  return withPrivateHandle(storePath(p, relPath), 'read', (fd, stat) => scan(fd, stat.size, visit, start));
}

/** `scanLines` with each line parsed as one record. */
export function scanJsonl<T>(p: ProjectRef, relPath: string, parse: Parser<T>, visit: Visitor<T>, start = 0): Result<void> {
  return scanLines(p, relPath, (line, end) => {
    const record = decode(line, parse);
    return record.ok ? visit(record.value, end) : record;
  }, start);
}

/**
 * Scan the events file at a path from paths.ts, from the line that has seq `from.seq` and begins at byte `from.offset`
 * (the start of the file for seq 1, or the offset that an earlier visit reported). A gap or a repeat in the seqs gives
 * `IO_ERROR`.
 */
export function scanEventsFrom(
  p: ProjectRef, relPath: string, from: { readonly offset: number; readonly seq: number }, visit: Visitor<ArchiveEvent>,
): Result<void> {
  let expected = from.seq;
  return scanJsonl(p, relPath, parseEvent, (event, end) => {
    if (event.seq !== expected) return err('IO_ERROR');
    expected += 1;
    return visit(event, end);
  }, from.offset);
}

/** Scan the events file at a path from paths.ts, from seq 1. */
export function scanEventsFile(p: ProjectRef, relPath: string, visit: Visitor<ArchiveEvent>): Result<void> {
  return scanEventsFrom(p, relPath, { offset: 0, seq: 1 }, visit);
}

/** Scan physical events. The caller applies the header's visibility limit. */
export function scanEvents(
  p: ProjectRef, id: unknown, year: number, month: number, visit: Visitor<ArchiveEvent>,
): Result<void> {
  const paths = sessionPaths(id, year, month);
  return paths.ok ? scanEventsFile(p, paths.value.events, visit) : paths;
}

const MAX_TAIL_BYTES = 64 * 1024 * 1024;
const MAX_TAIL_EVENTS = 10_000;

export interface EventTail {
  /** The seq of the newest complete line, or 0 if the file has none. */
  readonly lastSeq: number;
  /** The complete lines with a seq above the stop seq, oldest first. */
  readonly events: readonly ArchiveEvent[];
}

/** A result of `undefined` means that a line may begin before the window. */
function readWindow(fd: number, size: number, width: number, stopSeq: number): Result<EventTail | undefined> {
  const start = Math.max(0, size - width);
  const bytes = Buffer.alloc(size - start);
  if (readSync(fd, bytes, 0, bytes.length, start) !== bytes.length) return err('CONCURRENT_CHANGE');
  const newest: ArchiveEvent[] = [];
  let lastSeq = 0;
  let previous: number | undefined;
  // A partial last line has no newline. Only the complete lines before it count.
  let end = bytes.lastIndexOf(LF);
  if (end < 0 && start > 0) return ok(undefined);
  while (end >= 0) {
    const before = end === 0 ? -1 : bytes.lastIndexOf(LF, end - 1);
    if (before < 0 && start > 0) return ok(undefined);
    if (end - (before + 1) > LINE_BYTES) return err('INPUT_TOO_LARGE');
    const event = decode(bytes.subarray(before + 1, end), parseEvent);
    if (!event.ok) return event;
    const { seq } = event.value;
    if (previous === undefined) lastSeq = seq;
    else if (seq !== previous - 1) return err('IO_ERROR');
    previous = seq;
    if (seq <= stopSeq) break;
    if (newest.length === MAX_TAIL_EVENTS) return err('INPUT_TOO_LARGE');
    newest.push(event.value);
    end = before;
  }
  return ok({ lastSeq, events: newest.toReversed() });
}

/**
 * Read the end of an events file without a scan from the start. A missing file is an empty tail.
 * The caller holds the main lock when a repair or an append depends on the result.
 */
export function readTail(p: ProjectRef, relPath: string, stopSeq: number): Result<EventTail> {
  if (!Number.isSafeInteger(stopSeq) || stopSeq < 0) return err('BAD_INPUT');
  const guard = guardPath(p, relPath, 'read');
  if (!guard.ok) return guard;
  const tail = withPrivateHandle(storePath(p, relPath), 'read', (fd, stat) => {
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size)) return err('INPUT_TOO_LARGE');
    // The window doubles up to a fixed cap, so the loop has a fixed bound.
    for (let width = BLOCK_BYTES; width <= MAX_TAIL_BYTES; width *= 2) {
      const found = readWindow(fd, size, width, stopSeq);
      if (!found.ok) return found;
      if (found.value !== undefined) return ok(found.value);
    }
    return err('INPUT_TOO_LARGE');
  });
  if (tail.ok || tail.error.code !== 'NOT_FOUND') return tail;
  return ok({ lastSeq: 0, events: [] });
}
