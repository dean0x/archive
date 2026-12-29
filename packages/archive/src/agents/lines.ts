import { readSync } from 'node:fs';
import { constants, zstdDecompressSync } from 'node:zlib';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { withSourceHandle } from '../fsx.js';
import { heldRewritten, readHeldLines, readSourceLines, sourceRewritten } from '../parser/source-reader.js';
import type { LinePlace, LineVisitor, ReadOutcome } from '../parser/source-reader.js';
import type { FormFile } from './form.js';

/**
 * The complete lines of a session file of another agent, plain or `.zst`, with a place that `.src.json` can hold. For a
 * `.zst` file, `offset` and `size` are plain bytes and the fingerprints are over plain bytes. Its plain bytes are held
 * in memory only, until its last line was read. All chunks of one read need one decompression, and a file whose time is
 * the stored one needs none. A file that is tested for a rewrite and is not read next needs one more.
 */

/** A `.zst` file with more plain bytes, or more compressed bytes, is refused. */
export const MAX_PLAIN_BYTES = 256 * 1024 * 1024;

export interface LineFile {
  /**
   * True if the file no longer holds the bytes that the offsets describe, so it is read from its start. `readNext` is
   * true for the file that is read next: only its plain bytes stay in memory.
   */
  rewritten(previous: FormFile, readNext: boolean): Result<boolean>;
  /** The next complete lines after `previous`, or from the start, as `readSourceLines` gives them. */
  read(previous: FormFile | undefined, maxBytes: number, begin: (rescanned: boolean) => Result<LineVisitor>): Result<ReadOutcome>;
}

interface Plain {
  readonly bytes: Buffer;
  /** The time of the file when its bytes were read. */
  readonly mtimeMs: number;
}

function decompressed(path: string, maxPlain: number): Result<Plain> {
  return withSourceHandle(path, (fd, stat) => {
    const size = Number(stat.size);
    if (size > maxPlain) return err('INPUT_TOO_LARGE');
    const packed = Buffer.allocUnsafe(size);
    if (readSync(fd, packed, 0, size, 0) !== size) return err('CONCURRENT_CHANGE');
    try {
      // A frame that has no end gives the bytes that it has. Without this flush mode, newer Node versions refuse it.
      const options = { maxOutputLength: maxPlain, finishFlush: constants.ZSTD_e_flush };
      return ok({ bytes: zstdDecompressSync(packed, options), mtimeMs: Number(stat.mtimeMs) });
    } catch (error) {
      return err((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' ? 'INPUT_TOO_LARGE' : 'IO_ERROR');
    }
  });
}

const timeOf = (path: string): Result<number> => withSourceHandle(path, (_fd, stat) => ok(Number(stat.mtimeMs)));

function compressedFile(path: string, key: Buffer, name: string, maxPlain: number): LineFile {
  let held: Plain | undefined;
  const load = (): Result<Plain> => {
    if (held !== undefined) return ok(held);
    const made = decompressed(path, maxPlain);
    if (made.ok) held = made.value;
    return made;
  };
  /**
   * True if the file has the time that was stored after its last line, and it was not read since. A place in a plain
   * file that was not read to its end has bytes left.
   */
  const unchanged = (previous: FormFile): Result<boolean> => {
    if (held !== undefined || previous.mtime_ms === 0 || previous.offset !== previous.size) return ok(false);
    const time = timeOf(path);
    return time.ok ? ok(time.value === previous.mtime_ms) : time;
  };
  return {
    rewritten(previous, readNext) {
      const same = unchanged(previous);
      if (!same.ok || same.value) return same.ok ? ok(false) : same;
      const plain = load();
      if (!plain.ok) return plain;
      const found = heldRewritten(plain.value.bytes, key, previous);
      // A thread can have many files, and each one can be large.
      if (!readNext) held = undefined;
      return found;
    },
    read(previous, maxBytes, begin) {
      const same = previous === undefined ? ok(false) : unchanged(previous);
      if (!same.ok) return same;
      if (previous !== undefined && same.value) {
        const visitor = begin(false);
        if (!visitor.ok) return visitor;
        return ok({ offsets: { ...previous, fingerprint: null }, rescanned: false, oversize: 0, complete: true });
      }
      const plain = load();
      if (!plain.ok) return plain;
      const { bytes, mtimeMs } = plain.value;
      const place: LinePlace | undefined = previous;
      const read = readHeldLines(bytes, mtimeMs, { key, name, previous: place, maxBytes }, begin);
      if (!read.ok) return read;
      const { offsets, complete } = read.value;
      // A thread can have many files, so the bytes of a file go after its last line.
      if (complete) held = undefined;
      // `size` is the plain bytes that were read until now, and the time counts only after the last line.
      return ok({ ...read.value, offsets: { ...offsets, size: offsets.offset, mtime_ms: complete ? mtimeMs : 0 } });
    },
  };
}

/** `name` is the name of the file in its session. */
export function openLineFile(path: string, key: Buffer, name: string, maxPlain: number = MAX_PLAIN_BYTES): LineFile {
  if (path.endsWith('.zst')) return compressedFile(path, key, name, maxPlain);
  return {
    rewritten: previous => sourceRewritten(path, key, previous),
    read: (previous, maxBytes, begin) => readSourceLines(path, { key, name, previous, maxBytes }, begin),
  };
}
