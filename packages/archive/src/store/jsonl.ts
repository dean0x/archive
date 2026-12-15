import { isUtf8 } from 'node:buffer';
import { readSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, parseEvent, parseJson } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, Result } from '@internal/contract';
import { readPrivate, withPrivateHandle } from '../fsx.js';
import { guardPath } from '../guards.js';
import { sessionPaths } from './paths.js';

const BLOCK_BYTES = 64 * 1024;
const LINE_BYTES = 256 * 1024;
const MAX_SCAN_BYTES = 1024 ** 3;
const LF = 0x0a;

type Parser<T> = (data: unknown) => Result<T>;
type Visitor<T> = (value: T) => Result<boolean>;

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
  const bytes = readPrivate(join(p.root, relPath), maxBytes);
  return bytes.ok ? decode(bytes.value, parse) : bytes;
}

function scan<T>(fd: number, size: bigint, parse: Parser<T>, visit: Visitor<T>): Result<void> {
  const block = Buffer.alloc(BLOCK_BYTES);
  const line = Buffer.alloc(LINE_BYTES);
  const end = size > BigInt(MAX_SCAN_BYTES) ? MAX_SCAN_BYTES : Number(size);
  let used = 0;
  for (let position = 0; position < end; position += BLOCK_BYTES) {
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
      const record = decode(line.subarray(0, used), parse);
      if (!record.ok) return record;
      const result = visit(record.value);
      if (!result.ok) return result;
      if (!result.value) return ok(undefined);
      used = 0;
    }
  }
  // The file size at open bounds the scan. An append can leave an incomplete line.
  return size > BigInt(MAX_SCAN_BYTES) ? err('INPUT_TOO_LARGE') : ok(undefined);
}

/** Pass a path from paths.ts. Returning ok(false) stops the scan. */
export function scanJsonl<T>(p: ProjectRef, relPath: string, parse: Parser<T>, visit: Visitor<T>): Result<void> {
  const guard = guardPath(p, relPath, 'read');
  if (!guard.ok) return guard;
  return withPrivateHandle(join(p.root, relPath), 'read', (fd, stat) => scan(fd, stat.size, parse, visit));
}

/** Scan physical events. The caller applies the header's visibility limit. */
export function scanEvents(
  p: ProjectRef, id: unknown, year: number, month: number, visit: Visitor<ArchiveEvent>,
): Result<void> {
  const paths = sessionPaths(id, year, month);
  if (!paths.ok) return paths;
  let expected = 1;
  return scanJsonl(p, paths.value.events, parseEvent, event => {
    if (event.seq !== expected) return err('IO_ERROR');
    expected += 1;
    return visit(event);
  });
}
