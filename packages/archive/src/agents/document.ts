import { readSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { err, ok, parseJson } from '@internal/contract';
import type { Result } from '@internal/contract';
import { statPath, withSourceHandle } from '../fsx.js';
import { MAX_BATCH_BYTES } from '../parser/session.js';
import { DATABASE_FILES } from './database.js';
import type { FormChunk, FormRead, FormRow, FormSession, FormSource } from './form.js';

/**
 * The reader of a session that is one document, which its program writes again in place. So a read can see an empty or
 * cut file. A file that changed during a read gives a code that passes. A file that did not change and can not be taken
 * holds its fault until it changes. Each read is from the start.
 */

/** A larger document is not opened. */
export const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;
/** The text of the rows of one chunk. Each chunk is a batch, so it is below the most bytes of a batch. */
const CHUNK_BYTES = MAX_BATCH_BYTES / 4;
/** The size of a row with no text. */
const ROW_BYTES = 256;

export interface ReadOptions {
  /** Called between the read and the second look at the file. A test changes the file here. */
  readonly afterRead?: () => void;
}

/** The bytes of a file, and what its size, times and inode were while it was read. */
export interface StableFile {
  readonly bytes: Buffer;
  readonly stamp: string;
  readonly mtimeMs: number;
}

const stampOf = ({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats): string => `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;

/** `size` bytes and one more, so that a file that grew is seen. */
function bytesOf(fd: number, size: number): Buffer {
  const bytes = Buffer.allocUnsafe(size + 1);
  let count = 0;
  while (count < bytes.length) {
    const read = readSync(fd, bytes, count, bytes.length - count, count);
    if (read <= 0) break;
    count += read;
  }
  return bytes.subarray(0, count);
}

const gone = (code: string): boolean => code === 'NOT_FOUND';

/** The bytes of a file that did not change while it was read. A file over `maxBytes` is not opened. */
export function readStable(path: string, maxBytes: number, { afterRead }: ReadOptions = {}): Result<StableFile> {
  const before = statPath(path);
  if (!before.ok) return before;
  if (before.value === undefined) return err('CONCURRENT_CHANGE');
  if (before.value.size > BigInt(maxBytes)) return err('INPUT_TOO_LARGE');
  const size = Number(before.value.size);
  const stamp = stampOf(before.value);
  const read = withSourceHandle(path, (fd, open) => (stampOf(open) === stamp ? ok(bytesOf(fd, size)) : err('CONCURRENT_CHANGE')));
  if (!read.ok) return gone(read.error.code) ? err('CONCURRENT_CHANGE') : read;
  afterRead?.();
  const after = statPath(path);
  if (!after.ok) return after;
  if (after.value === undefined || stampOf(after.value) !== stamp || read.value.length !== size) {
    return err('CONCURRENT_CHANGE');
  }
  return ok({ bytes: read.value, stamp, mtimeMs: Number(before.value.mtimeNs / 1_000_000n) });
}

/** The value of a JSON document. A file that did not change and is no JSON gives `BAD_INPUT`. */
export function readDocument(path: string, maxBytes: number = MAX_DOCUMENT_BYTES, options: ReadOptions = {}): Result<unknown> {
  const file = readStable(path, maxBytes, options);
  return file.ok ? parseJson(file.value.bytes.toString('utf8')) : file;
}

/** The rows of one item of a document, such as one message. */
export interface DocumentItem {
  readonly rows: readonly FormRow[];
  /** True if a part of the item is not in the rows, so the read did not give each one. */
  readonly partial?: boolean;
}

export interface DocumentRows {
  readonly items: number;
  /** Asked one time for each item, in order. */
  item(index: number): DocumentItem;
}

export interface DocumentOptions extends ReadOptions {
  readonly session: FormSession;
  readonly reader: string;
  readonly path: string;
  /** The items of the value of the document, or the fault of its form. */
  rows(document: unknown): Result<DocumentRows>;
  readonly maxBytes?: number;
  /** The text of the rows of one chunk. A test passes less. */
  readonly chunkBytes?: number;
}

interface Held {
  readonly stamp: string;
  readonly value: unknown;
  readonly size: number;
  readonly mtimeMs: number;
}

/** A value of a document as JSON, or undefined for one that nests too deep to be written. */
export function jsonText(value: unknown, replacer?: (key: string, value: unknown) => unknown): string | undefined {
  try {
    return JSON.stringify(value, replacer);
  } catch {
    return undefined;
  }
}

const bytesOfRow = (row: FormRow): number => {
  if ('text' in row) return ROW_BYTES + Buffer.byteLength(row.text);
  return row.type === 'tool_call' ? ROW_BYTES + Buffer.byteLength(jsonText(row.input) ?? '') : ROW_BYTES;
};

/**
 * The read of rows that are at hand, from the start. The files of a chunk have the form of a database reader, with the
 * size of the document as the place, so that a scan counts the bytes that were read. No read goes on from such a place.
 * A listed file with a `signal` gives size 0, as a scan counts its listed size.
 */
export function documentRead(
  { size, mtimeMs }: Pick<StableFile, 'mtimeMs'> & { readonly size: number }, rows: DocumentRows,
  chunkBytes: number = CHUNK_BYTES,
): FormRead {
  const main = { ...DATABASE_FILES['main']!, offset: size, size, mtime_ms: mtimeMs };
  let index = 0;
  let partial = false;
  const next = (): Result<FormChunk> => {
    const given: FormRow[] = [];
    let bytes = 0;
    while (index < rows.items && bytes < chunkBytes) {
      const made = rows.item(index);
      index += 1;
      partial ||= made.partial === true;
      for (const row of made.rows) {
        given.push(row);
        bytes += bytesOfRow(row);
      }
    }
    const done = index >= rows.items;
    // A program can write a document with no item before it writes the session again, so that is never a whole read.
    const whole = done && !partial && rows.items > 0;
    return ok({ rows: given, files: { main }, oversize: 0, done, ...(whole ? { whole } : {}) });
  };
  return { fromStart: true, next };
}

/** The source of one document. An unchanged document is opened one time for all reads of the source. */
export function documentSource(options: DocumentOptions): FormSource {
  const { session, reader, path, maxBytes = MAX_DOCUMENT_BYTES, chunkBytes = CHUNK_BYTES } = options;
  let held: Held | undefined;
  const load = (): Result<Held> => {
    const now = statPath(path);
    if (!now.ok) return now;
    if (held !== undefined && now.value !== undefined && stampOf(now.value) === held.stamp) return ok(held);
    held = undefined;
    const file = readStable(path, maxBytes, options);
    if (!file.ok) return file;
    const { bytes, stamp, mtimeMs } = file.value;
    const value = parseJson(bytes.toString('utf8'));
    if (!value.ok) return value;
    held = { stamp, value: value.value, size: bytes.length, mtimeMs };
    return ok(held);
  };
  return {
    session, reader,
    open() {
      const document = load();
      if (!document.ok) return document;
      const rows = options.rows(document.value.value);
      return rows.ok ? ok(documentRead(document.value, rows.value, chunkBytes)) : rows;
    },
  };
}
