import { err, ok } from '@internal/contract';
import type { Result, SourceOffsets } from '@internal/contract';
import { MAX_BATCH_BYTES } from '../parser/session.js';
import { readLineBefore } from '../parser/source-reader.js';
import type { SourceLine } from '../parser/source-reader.js';
import type { FormChunk, FormFile, FormRead, FormRow } from './form.js';
import { openLineFile } from './lines.js';
import type { LineFile } from './lines.js';
import { parsedLine, placeOf, undoneRow } from './rows.js';
import type { Fields } from './tools.js';

/**
 * The read of a session file that holds a tree of entries: each entry names its parent. The agent takes the last entry of
 * the file as the leaf of the tree, so the present branch is that entry and each entry above it. Each line is given one
 * time in file order, and the rows off the present branch are marked as undone.
 */

const MAX_ENTRIES = 1_000_000;
/** The most lines that are no entry that a normal read goes back over. */
const MAX_LINES_BACK = 100;

export interface Entry {
  readonly id: string;
  readonly parentId: string | null;
}

export interface TreeFile {
  readonly file: string;
  /** The HMAC key from `state.json`, as bytes. */
  readonly key: Buffer;
  /** The most source bytes of one chunk. A test passes less. */
  readonly maxBytes?: number;
  /** The entry of a line, or undefined for a line that is not part of the tree. */
  entryOf(line: Fields): Entry | undefined;
  /** True for a line that stands before the root of the tree. */
  isHeader(line: Fields): boolean;
  /** The rows of one line. A line that is no JSON object is given as undefined. */
  rowsOf(line: Fields | undefined, source: SourceLine): readonly FormRow[];
}

/** The first line of a file, and nothing else of it. */
export function firstLine(path: string, key: Buffer): Result<Fields | undefined> {
  let first: Fields | undefined;
  const read = openLineFile(path, key, 'main').read(undefined, 1, () => ok(line => {
    if (line.start === 0) first = parsedLine(line.bytes);
    return ok(true);
  }));
  return read.ok ? ok(first) : read;
}

const entryOfLine = (tree: TreeFile, value: Fields | undefined): Entry | undefined =>
  value === undefined ? undefined : tree.entryOf(value);

/** The ids of the present branch of the entries, which are in file order. */
function branchOf(entries: readonly Entry[]): ReadonlySet<string> {
  const places = new Map(entries.map((entry, at) => [entry.id, at]));
  const seen = new Set<number>();
  const ids = new Set<string>();
  for (let at = entries.length - 1; at >= 0 && !seen.has(at);) {
    const { id, parentId } = entries[at] as Entry;
    seen.add(at);
    ids.add(id);
    if (parentId === null) break;
    // A parent that was not read, such as one on a line that is too long: the walk goes on with the entry before.
    at = places.get(parentId) ?? at - 1;
  }
  return ids;
}

interface Branch {
  readonly ids: ReadonlySet<string>;
  /** Where the lines end that the branch was found in. */
  readonly end: number;
}

/** The first pass of a read from the start. */
function presentBranch(tree: TreeFile, lines: LineFile): Result<Branch> {
  const entries: Entry[] = [];
  const read = lines.read(undefined, Number.MAX_SAFE_INTEGER, () => ok(line => {
    const entry = entryOfLine(tree, parsedLine(line.bytes));
    if (entry !== undefined) entries.push(entry);
    return ok(entries.length <= MAX_ENTRIES);
  }));
  if (!read.ok) return read;
  return read.value.complete ? ok({ ids: branchOf(entries), end: read.value.offsets.offset }) : err('INPUT_TOO_LARGE');
}

/** What the lines of one read say about the lines that come after them. */
interface ReadState {
  /** The count of rows that were given, which is the position of the next one. */
  given: number;
  /**
   * For a normal read, the id of the entry before the next one: null at the root, '' if the line before is no entry, and
   * undefined before it was read from the source.
   */
  before: string | null | undefined;
  /** For a read from the start, the position of the first row of the entries off the present branch that still go on. */
  off: number | undefined;
}

/**
 * The last entry before `end`, for the parent test of the first new entry: null for the header, and '' if none stands
 * among the last `MAX_LINES_BACK` lines, so that the file is read from its start.
 */
function entryBefore(tree: TreeFile, end: number): Result<string | null> {
  let at = end;
  for (let lines = 0; at > 0 && lines < MAX_LINES_BACK; lines += 1) {
    const line = readLineBefore(tree.file, at);
    if (!line.ok) return line;
    if (line.value === undefined) return ok('');
    const value = parsedLine(line.value);
    if (value !== undefined && tree.isHeader(value)) return ok(null);
    const entry = entryOfLine(tree, value);
    if (entry !== undefined) return ok(entry.id);
    at -= line.value.length + 1;
  }
  return ok(at === 0 ? null : '');
}

interface Pass {
  readonly tree: TreeFile;
  readonly lines: LineFile;
  /** The stored place for a normal read. */
  readonly previous: FormFile | undefined;
  /** For a read from the start, the present branch and where the read ends. */
  readonly branch: Branch | undefined;
}

function reader(pass: Pass): FormRead {
  const { tree, lines, branch } = pass;
  const state: ReadState = { given: 0, before: undefined, off: undefined };
  let place = pass.previous;

  const take = (line: SourceLine, rows: FormRow[]): Result<boolean> => {
    // A blank line is no entry.
    if (line.bytes.length === 0) return ok(true);
    const value = parsedLine(line.bytes);
    const entry = entryOfLine(tree, value);
    if (entry !== undefined && branch !== undefined) {
      if (!branch.ids.has(entry.id)) state.off ??= state.given;
      else if (state.off !== undefined) {
        // The rows from `off` up to here are not on the present branch.
        if (state.given > state.off) {
          rows.push(undoneRow(state.off));
          state.given += 1;
        }
        state.off = undefined;
      }
    } else if (entry !== undefined) {
      if (state.before === undefined) {
        const found = entryBefore(tree, pass.previous?.offset ?? 0);
        if (!found.ok) return found;
        state.before = found.value;
      }
      // A new branch: the marks of the whole session change, so this row asks for a read from the start.
      if (entry.parentId !== state.before) {
        rows.push(undoneRow(state.given));
        state.given += 1;
      }
      state.before = entry.id;
    }
    const made = tree.rowsOf(value, line);
    rows.push(...made);
    state.given += made.length;
    return ok(true);
  };

  const next = (): Result<FormChunk> => {
    const rows: FormRow[] = [];
    let ended = false;
    const read = lines.read(place, tree.maxBytes ?? MAX_BATCH_BYTES, rewritten => (rewritten ? err('CONCURRENT_CHANGE') : ok(line => {
      // Lines that were added after the first pass wait for the next read: their branch is not known.
      if (branch !== undefined && line.start >= branch.end) {
        ended = true;
        return ok(false);
      }
      return take(line, rows);
    })));
    if (!read.ok) return read;
    const { offsets, oversize, complete } = read.value;
    place = placeOf(offsets);
    return ok({ rows, files: { main: place }, oversize, done: complete || ended });
  };
  return { fromStart: branch !== undefined, next };
}

/** A normal read goes on at the stored place. A file that was rewritten is read from its start. */
export function openTree(tree: TreeFile, offsets: SourceOffsets | undefined): Result<FormRead> {
  const lines = openLineFile(tree.file, tree.key, 'main');
  const previous = offsets?.files['main'];
  const rewritten = previous === undefined ? ok(true) : lines.rewritten(previous, true);
  if (!rewritten.ok) return rewritten;
  if (!rewritten.value) return ok(reader({ tree, lines, previous, branch: undefined }));
  const branch = presentBranch(tree, lines);
  return branch.ok ? ok(reader({ tree, lines, previous: undefined, branch: branch.value })) : branch;
}
