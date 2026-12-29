import { isUtf8 } from 'node:buffer';
import { createHmac } from 'node:crypto';
import {
  SIDE_FILE_MAX_BYTES, SIDE_LIST_MAX, err, isRowTypeName, isStoredNativeId, ok, parseJson, parseSideFile,
} from '@internal/contract';
import type {
  DroppedCounts, ProjectRef, PromptEntry, ReplacedPair, Result, SeqRange, SideFile, UnknownRows,
} from '@internal/contract';
import { atomicWrite, readPrivate } from '../fsx.js';
import { guardPath, storePath } from '../guards.js';
import { redactText } from '../redact/engine.js';
import type { SessionPaths } from './paths.js';

/**
 * The side file of a session of another agent: `<session id>.agent.json`, next to the header. The writer of the
 * record writes it, in the lock hold of a batch and before the events of the batch. `redact --rerun` changes only
 * its tool table version.
 */

/** A row that a mark names: a row of this batch by its index, or a stored event by its seq. */
export type RowRef = { readonly index: number } | { readonly seq: number };

/**
 * A row of a list of facts: the index of a row of this batch, or a stored event by its seq. A read from the start
 * states the facts of stored events again, so that a lost side file gets them back.
 */
export type ListedRow = number | { readonly seq: number };

/**
 * How the batch was read. `resume` goes on from the stored offsets. `part` is a batch of a read from the start that
 * is not the last one. `last` is the last batch of such a read, and only it states the marks.
 */
export type SideRead =
  | { readonly read: 'resume' | 'part' }
  | (SideMarks & { readonly read: 'last' });

/** Which rows are replaced, each with the row that is present, and which rows are not on the present branch. */
export interface SideMarks {
  readonly replaced: readonly (readonly [old: RowRef, present: RowRef])[];
  readonly undone: readonly RowRef[];
}

/**
 * What a batch says for the side file. The writer gives the seqs, so the batch names its new rows by their index in
 * `events`, and a stored event by its seq. `native_id` and each `unknown[].type` are the text of the agent, or its
 * stored form: the writer makes the stored forms, with the rules that run with no thread.
 * `unknown` and `dropped` are added to the stored counts for `resume`, and are the totals of the whole read for
 * `last`. A `part` batch changes neither.
 */
export type SideBatch = Pick<
  SideFile,
  'agent' | 'way' | 'native_id' | 'product_version' | 'reader' | 'tools' | 'copy_of' | 'parent' | 'notes' | 'unknown' | 'dropped'
> & SideRead & {
  /** The last seq that the key set of the reader knows. A newer line in the store refuses the batch. */
  readonly knownSeq: number;
  readonly imported: readonly ListedRow[];
  readonly estimated: readonly ListedRow[];
  readonly prompts: readonly (readonly [first: ListedRow, pieces: number, mark: PromptEntry[2]])[];
};

export interface StoredSideFile {
  readonly state: 'known';
  readonly side: SideFile;
  /** The whole document, with the fields that this version does not know. */
  readonly raw: Readonly<Record<string, unknown>>;
}

/**
 * `unknown`: the file is missing, damaged or too large, so the agent is not known. `later`: a later version wrote
 * it. A reader treats both as agent not known. A writer replaces the first and leaves the second.
 */
export type SideRecord = StoredSideFile | { readonly state: 'unknown' } | { readonly state: 'later' };

const UNKNOWN: SideRecord = Object.freeze({ state: 'unknown' });
const LATER: SideRecord = Object.freeze({ state: 'later' });
const HASH_LABEL = 'archive-side-v1';
const HASH_CHARS = 32;
const VERSION = /^[^\u0000-\u001f\u007f-\u009f]{1,40}$/;
const NO_DROPS: DroppedCounts = Object.freeze({ pictures: 0, encoded: 0, reasoning: 0, results_without_call: 0 });

function decode(bytes: Buffer): SideRecord {
  if (!isUtf8(bytes)) return UNKNOWN;
  const json = parseJson(bytes.toString('utf8'));
  if (!json.ok || typeof json.value !== 'object' || json.value === null) return UNKNOWN;
  const raw = json.value as Readonly<Record<string, unknown>>;
  if (Number.isSafeInteger(raw.v) && (raw.v as number) > 1) return LATER;
  const side = parseSideFile(raw);
  return side.ok ? { state: 'known', side: side.value, raw } : UNKNOWN;
}

/** A link, another owner, another mode or a read error is an error, not an unknown agent. */
export function readSideFile(p: ProjectRef, paths: SessionPaths): Result<SideRecord> {
  const guard = guardPath(p, paths.side, 'read');
  if (!guard.ok) return guard;
  const bytes = readPrivate(storePath(p, paths.side), SIDE_FILE_MAX_BYTES);
  if (bytes.ok) return ok(decode(bytes.value));
  return bytes.error.code === 'NOT_FOUND' || bytes.error.code === 'INPUT_TOO_LARGE' ? ok(UNKNOWN) : bytes;
}

/** Replace the side file under the main lock, with the bytes of `nextSideFile`. */
export function writeSideFile(p: ProjectRef, paths: SessionPaths, bytes: string): Result<void> {
  const guard = guardPath(p, paths.side, 'write');
  return guard.ok ? atomicWrite(storePath(p, paths.side), bytes) : guard;
}

/**
 * Store the version of the tool table that judged every stored row of a session, under the main lock. Every other
 * field stays. A file that this version can not read is not changed.
 */
export function writeSideTools(p: ProjectRef, paths: SessionPaths, tools: string): Result<void> {
  const record = readSideFile(p, paths);
  if (!record.ok || record.value.state !== 'known') return record.ok ? ok(undefined) : record;
  const bytes = `${JSON.stringify({ ...record.value.raw, tools: storedVersion(tools) })}\n`;
  return Buffer.byteLength(bytes) > SIDE_FILE_MAX_BYTES ? err('INPUT_TOO_LARGE') : writeSideFile(p, paths, bytes);
}

function holdsSecret(text: string): boolean {
  const redacted = redactText(text, text.length);
  return !redacted.ok || redacted.value.redactions > 0;
}

function keyedHash(key: Buffer, value: string): string {
  const digest = createHmac('sha256', key).update(HASH_LABEL).update('\n').update(value).digest('hex');
  return `h:${digest.slice(0, HASH_CHARS)}`;
}

// The rules read a keyed hash as a secret, so a stored hash is known by its form.
const isKeyedHash = (value: string): boolean => value.startsWith('h:') && isStoredNativeId(value);

/**
 * A native id as the store holds it: the plain text if it has the strict form and no secret, else its keyed hash.
 * `clean` is false if a rule of the runner found a secret, or could not test the value. A stored form stays as it is.
 */
export function storedNativeId(key: Buffer, value: string, clean = true): string {
  return clean && (isKeyedHash(value) || (isStoredNativeId(value) && !holdsSecret(value))) ? value : keyedHash(key, value);
}

/** The name of a row type as the store holds it, by the same rule. */
export function storedRowType(key: Buffer, value: string, clean = true): string {
  return clean && (isKeyedHash(value) || (isRowTypeName(value) && !holdsSecret(value))) ? value : keyedHash(key, value);
}

/** A version text as the file holds it. Text that has not its form, or that holds a secret, gives null. */
export function storedVersion(value: string | null): string | null {
  return value !== null && VERSION.test(value) && !holdsSecret(value) ? value : null;
}

/**
 * The file with only the entries up to `lastSeq`. A stop between the side file and the events leaves entries above
 * the event count of the session: a reader ignores them, and the next write replaces them. A prompt counts by the
 * seq of its first piece.
 */
export function sideFileUpTo(side: SideFile, lastSeq: number): SideFile {
  const cut = (ranges: readonly SeqRange[]): readonly SeqRange[] => ranges
    .filter(([first]) => first <= lastSeq)
    .map(([first, last]): SeqRange => [first, Math.min(last, lastSeq)]);
  return {
    ...side,
    imported: cut(side.imported),
    estimated: cut(side.estimated),
    undone: cut(side.undone),
    prompts: side.prompts.filter(([seq]) => seq <= lastSeq),
    replaced: side.replaced.filter(([old, present]) => old <= lastSeq && present <= lastSeq),
  };
}

/**
 * The lists that are at their limit. Such a list can lack entries, so a session with one is in class 3 for lessons.
 * Test the file as it was read, not a cut copy.
 */
export function fullSideLists(side: SideFile): readonly (keyof typeof SIDE_LIST_MAX)[] {
  const names = Object.keys(SIDE_LIST_MAX) as (keyof typeof SIDE_LIST_MAX)[];
  return names.filter(name => side[name].length >= SIDE_LIST_MAX[name]);
}

// A list keeps its lowest entries: each entry that it drops is newer than each entry that it holds.
function joined(ranges: readonly SeqRange[], seqs: readonly number[], max: number): readonly SeqRange[] {
  const all = [...ranges, ...seqs.map((seq): SeqRange => [seq, seq])].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [first, last] of all) {
    const open = out.at(-1);
    if (open !== undefined && first <= open[1] + 1) open[1] = Math.max(open[1], last);
    else out.push([first, last]);
  }
  return out.slice(0, max);
}

function counted(kept: readonly UnknownRows[], added: readonly UnknownRows[], key: Buffer): readonly UnknownRows[] {
  const byType = new Map(kept.map(item => [item.type, item]));
  for (const item of added) {
    const type = storedRowType(key, item.type);
    const old = byType.get(type);
    byType.set(type, {
      type, count: item.count + (old?.count ?? 0), bytes: item.bytes + (old?.bytes ?? 0),
      first: Math.min(item.first, old?.first ?? item.first),
    });
  }
  return [...byType.values()].slice(0, SIDE_LIST_MAX.unknown);
}

function added(kept: DroppedCounts, more: DroppedCounts): DroppedCounts {
  return {
    pictures: kept.pictures + more.pictures, encoded: kept.encoded + more.encoded,
    reasoning: kept.reasoning + more.reasoning,
    results_without_call: kept.results_without_call + more.results_without_call,
  };
}

/** The counts of the file after the batch. */
function counts(kept: SideFile | undefined, batch: SideBatch, key: Buffer): Pick<SideFile, 'unknown' | 'dropped'> {
  const unknown = kept?.unknown ?? [];
  const dropped = kept?.dropped ?? NO_DROPS;
  if (batch.read === 'part') return { unknown, dropped };
  if (batch.read === 'last') return { unknown: counted([], batch.unknown, key), dropped: batch.dropped };
  return { unknown: counted(unknown, batch.unknown, key), dropped: added(dropped, batch.dropped) };
}

// The fields that this version does not know stay: at the top, in `dropped` and in each `unknown` item.
function withStoredFields(next: SideFile, raw: Readonly<Record<string, unknown>>): object {
  const items = new Map(((raw.unknown ?? []) as readonly UnknownRows[]).map(item => [item.type, item]));
  return {
    ...raw, ...next,
    dropped: { ...(raw.dropped as object | undefined), ...next.dropped },
    unknown: next.unknown.map(item => ({ ...items.get(item.type), ...item })),
  };
}

/**
 * The bytes of the side file after a batch of `count` events. `batch.knownSeq` is the last seq of the record, so the
 * row at index `i` gets the seq `knownSeq + 1 + i`. A row outside the batch or the record, or a value that the file
 * can not hold, gives `BAD_INPUT`.
 */
export function nextSideFile(
  stored: StoredSideFile | undefined, batch: SideBatch, count: number, key: Buffer,
): Result<string> {
  const before = batch.knownSeq;
  let bad = false;
  const seqOf = (index: number): number => {
    bad ||= !Number.isSafeInteger(index) || index < 0 || index >= count;
    return before + 1 + index;
  };
  const seqOfRef = (ref: RowRef): number => {
    if ('index' in ref) return seqOf(ref.index);
    bad ||= !Number.isSafeInteger(ref.seq) || ref.seq < 1 || ref.seq > before;
    return ref.seq;
  };
  const seqOfListed = (row: ListedRow): number => (typeof row === 'number' ? seqOf(row) : seqOfRef(row));
  const kept = stored === undefined ? undefined : sideFileUpTo(stored.side, before);
  const prompts = new Map((kept?.prompts ?? []).map(entry => [entry[0], entry]));
  for (const [first, pieces, mark] of batch.prompts) prompts.set(seqOfListed(first), [seqOfListed(first), pieces, mark]);
  const marks = batch.read === 'last'
    ? {
      replaced: batch.replaced
        .map(([old, present]): ReplacedPair => [seqOfRef(old), seqOfRef(present)])
        .sort((a, b) => Math.max(...a) - Math.max(...b))
        .slice(0, SIDE_LIST_MAX.replaced),
      undone: joined([], batch.undone.map(seqOfRef), SIDE_LIST_MAX.undone),
    }
    : { replaced: kept?.replaced ?? [], undone: kept?.undone ?? [] };
  // A part of a read from the start does not say yet which reader and which tool table made the whole session. The
  // first batch of a session of `add` can name its table, because each of its rows is judged by it, so a stop after it
  // does not lose the version.
  const first = batch.way === 'add' && before === 0;
  const versions = batch.read === 'part'
    ? { reader: kept?.reader ?? null, tools: kept?.tools ?? (first ? storedVersion(batch.tools) : null) }
    : { reader: storedVersion(batch.reader), tools: storedVersion(batch.tools) };
  const next = parseSideFile({
    v: 1, agent: batch.agent, way: batch.way, native_id: storedNativeId(key, batch.native_id),
    product_version: storedVersion(batch.product_version) ?? kept?.product_version ?? null,
    ...versions,
    copy_of: batch.copy_of ?? kept?.copy_of ?? null,
    parent: batch.parent ?? kept?.parent ?? null,
    imported: joined(kept?.imported ?? [], batch.imported.map(seqOfListed), SIDE_LIST_MAX.imported),
    prompts: [...prompts.values()].sort((a, b) => a[0] - b[0]).slice(0, SIDE_LIST_MAX.prompts),
    estimated: joined(kept?.estimated ?? [], batch.estimated.map(seqOfListed), SIDE_LIST_MAX.estimated),
    ...marks,
    ...counts(kept, batch, key),
    notes: batch.notes,
  } satisfies SideFile);
  if (bad || !next.ok) return err('BAD_INPUT');
  const bytes = `${JSON.stringify(withStoredFields(next.value, stored?.raw ?? {}))}\n`;
  return Buffer.byteLength(bytes) > SIDE_FILE_MAX_BYTES ? err('INPUT_TOO_LARGE') : ok(bytes);
}
