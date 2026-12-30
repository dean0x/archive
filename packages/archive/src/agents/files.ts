import { err, ok, parseJson } from '@internal/contract';
import type { Result, SourceOffsets } from '@internal/contract';
import { readSourceHead, statPath } from '../fsx.js';
import type { SourceLine } from '../parser/source-reader.js';
import type { FormChunk, FormFile, FormRow } from './form.js';
import { openLineFile } from './lines.js';
import type { LineFile } from './lines.js';
import { placeOf } from './rows.js';

/**
 * The read of a session that can have several files. A normal read goes on at the stored places. A file with no stored
 * place, or a file that was rewritten, asks for a read of all files from their start.
 */

/** One file of a session, with its name in the session: `main` or `agent-<id>.jsonl`. */
export interface NamedFile {
  readonly path: string;
  readonly name: string;
}

export interface OpenedFile<F extends NamedFile> {
  readonly file: F;
  readonly lines: LineFile;
  /** The stored place for a normal read. */
  readonly previous: FormFile | undefined;
}

export interface OpenedFiles<F extends NamedFile> {
  readonly fromStart: boolean;
  readonly files: readonly OpenedFile<F>[];
}

/**
 * A JSON file beside a session. Its program writes it again from time to time, so a file that is not there or is no
 * JSON gives a code that passes, and a later scan tries again. A file over its limit gives `INPUT_TOO_LARGE`.
 */
export function readSideJson(path: string, maxBytes: number): Result<unknown> {
  const stat = statPath(path);
  if (!stat.ok) return stat;
  if (stat.value === undefined) return err('CONCURRENT_CHANGE');
  if (stat.value.size > BigInt(maxBytes)) return err('INPUT_TOO_LARGE');
  const bytes = readSourceHead(path, maxBytes);
  if (!bytes.ok) return bytes.error.code === 'NOT_FOUND' ? err('CONCURRENT_CHANGE') : bytes;
  const parsed = parseJson(bytes.value.toString('utf8'));
  return parsed.ok ? parsed : err('CONCURRENT_CHANGE');
}

/** Open the files in the order in which they are read. */
export function openFiles<F extends NamedFile>(
  files: readonly F[], key: Buffer, offsets: SourceOffsets | undefined,
): Result<OpenedFiles<F>> {
  const opened: OpenedFile<F>[] = [];
  let fromStart = offsets === undefined;
  for (const file of files) {
    const lines = openLineFile(file.path, key, file.name);
    const previous = offsets?.files[file.name];
    if (!fromStart) {
      // The files are read in their order, so the first one is read next.
      const rewritten = previous === undefined ? ok(true) : lines.rewritten(previous, opened.length === 0);
      if (!rewritten.ok) return rewritten;
      fromStart = rewritten.value;
    }
    opened.push({ file, lines, previous });
  }
  return ok({ fromStart, files: fromStart ? opened.map(file => ({ ...file, previous: undefined })) : opened });
}

/**
 * The rows of the files, chunk by chunk. `begin` runs for each file that a chunk reads, with `first` true before the
 * first line of that file, and gives the visitor of its lines.
 */
export function fileChunks<F extends NamedFile>(
  files: readonly OpenedFile<F>[], maxBytes: number,
  begin: (opened: OpenedFile<F>, first: boolean, rows: FormRow[]) => (line: SourceLine) => Result<boolean>,
): () => Result<FormChunk> {
  let index = 0;
  /** The place in the file of `index` after the last chunk. */
  let place: FormFile | undefined;
  return () => {
    const rows: FormRow[] = [];
    const places: Record<string, FormFile> = {};
    let oversize = 0;
    let used = 0;
    for (let at = index; at < files.length && used < maxBytes; at += 1) {
      const opened = files[at] as OpenedFile<F>;
      const from = place ?? opened.previous;
      const visit = begin(opened, place === undefined, rows);
      const read = opened.lines.read(from, maxBytes - used, rewritten => (rewritten ? err('CONCURRENT_CHANGE') : ok(visit)));
      if (!read.ok) return read;
      const { offsets, complete } = read.value;
      used += offsets.offset - (from?.offset ?? 0);
      oversize += read.value.oversize;
      places[opened.file.name] = placeOf(offsets);
      place = complete ? undefined : places[opened.file.name];
      if (!complete) break;
      index = at + 1;
    }
    return ok({ rows, files: places, oversize, done: index === files.length });
  };
}
