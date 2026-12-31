import { err, ok, parseJson } from '@internal/contract';
import type { Result, SourceOffsets } from '@internal/contract';
import { readSourceHead, statPath } from '../fsx.js';
import type { SourceLine } from '../parser/source-reader.js';
import type { FormChunk, FormFile, FormRow } from './form.js';
import { openLineFile } from './lines.js';
import type { LineFile } from './lines.js';
import { placeOf } from './rows.js';

/**
 * The most source bytes whose rows a read from the start holds at one time. The rows of a whole batch of source would
 * take several times as much memory.
 */
const SLICE_BYTES = 4 * 1024 * 1024;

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
 * first line of that file, and gives the visitor of its lines. A visitor that gives false ends the read for good: that
 * line and the ones after it wait for the next read.
 *
 * A batch of source is the lines up to `maxBytes`. A read from the start gives a batch in chunks of about `sliceBytes`,
 * and each batch ends after the same line as with one chunk. A normal read gives a batch in one chunk, so that a row
 * that asks for a read from the start is seen before the first write of its batch.
 */
export function fileChunks<F extends NamedFile>(
  files: readonly OpenedFile<F>[], maxBytes: number,
  begin: (opened: OpenedFile<F>, first: boolean, rows: FormRow[]) => (line: SourceLine) => Result<boolean>,
  sliceBytes: number = SLICE_BYTES,
): () => Result<FormChunk> {
  const slice = files.every(file => file.previous === undefined) ? sliceBytes : maxBytes;
  let index = 0;
  /** The place in the file of `index` after the last chunk. */
  let place: FormFile | undefined;
  /** The source bytes of the present batch that the chunks before held. */
  let batched = 0;
  return () => {
    const rows: FormRow[] = [];
    const places: Record<string, FormFile> = {};
    let oversize = 0;
    let used = 0;
    let ended = false;
    const most = Math.min(slice, maxBytes - batched);
    for (let at = index; at < files.length && used < most; at += 1) {
      const opened = files[at] as OpenedFile<F>;
      const from = place ?? opened.previous;
      const visit = begin(opened, place === undefined, rows);
      const read = opened.lines.read(from, most - used, rewritten => (rewritten ? err('CONCURRENT_CHANGE') : ok(line => {
        const taken = visit(line);
        ended = taken.ok && !taken.value;
        return taken;
      })));
      if (!read.ok) return read;
      const { offsets, complete } = read.value;
      used += offsets.offset - (from?.offset ?? 0);
      oversize += read.value.oversize;
      places[opened.file.name] = placeOf(offsets);
      place = complete ? undefined : places[opened.file.name];
      if (!complete) break;
      index = at + 1;
    }
    const done = ended || index === files.length;
    batched += used;
    const batchGoesOn = !done && batched < maxBytes;
    if (!batchGoesOn) batched = 0;
    return ok({ rows, files: places, oversize, done, ...(batchGoesOn ? { batchGoesOn } : {}) });
  };
}
