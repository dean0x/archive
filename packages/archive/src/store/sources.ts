import { err, isSourceUid, ok, parseEvent, parseSrc } from '@internal/contract';
import type { ProjectRef, Result, SourceOffsets } from '@internal/contract';
import { atomicWrite } from '../fsx.js';
import type { FileSync, ReplaceFile } from '../fsx.js';
import { guardPath, storePath } from '../guards.js';
import { readJsonRecord, readTail, scanJsonl, scanLines } from './jsonl.js';
import { createKeyTable } from './key-table.js';
import type { KeyTable } from './key-table.js';
import type { SessionPaths } from './paths.js';

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_KNOWN_UIDS = 1_000_000;

/** An absent file gives `undefined`: the session has no offsets yet. */
export function readSource(p: ProjectRef, paths: SessionPaths): Result<SourceOffsets | undefined> {
  const source = readJsonRecord(p, paths.source, MAX_SOURCE_BYTES, parseSrc);
  if (source.ok) return source;
  return source.error.code === 'NOT_FOUND' ? ok(undefined) : source;
}

/** Replace the offsets under the main lock. The month folder exists once the header exists. */
export function writeSource(
  p: ProjectRef, paths: SessionPaths, input: SourceOffsets, sync: FileSync = 'flush', replace: ReplaceFile = atomicWrite,
): Result<void> {
  const source = parseSrc(input);
  if (!source.ok) return source;
  const guard = guardPath(p, paths.source, 'write');
  if (!guard.ok) return guard;
  const bytes = `${JSON.stringify(source.value)}\n`;
  if (Buffer.byteLength(bytes) > MAX_SOURCE_BYTES) return err('INPUT_TOO_LARGE');
  return replace(storePath(p, paths.source), bytes, undefined, sync === 'flush' ? true : sync);
}

/**
 * A string that changes when a stored offset, a counter, an open pair or its verdict changes. A session with no offsets
 * file gives `none`. A parser puts it into its batch, and the writer compares it under the lock (see
 * `CaptureBatch.sourceBase`).
 */
export function sourceDigest(source: SourceOffsets | undefined): string {
  if (source === undefined) return 'none';
  const files = Object.keys(source.files).sort().map(name => {
    const file = source.files[name];
    return [
      name, file?.offset, file?.size, file?.mtime_ms, file?.head_fingerprint, file?.tail_fingerprint,
      Object.entries(file?.open_tool_pairs ?? {}).toSorted(([a], [b]) => (a < b ? -1 : Number(a > b))),
    ];
  });
  return JSON.stringify([source.unknown_entries, source.oversize_entries, files]);
}

/** The highest seq that the stored offsets cover. An event above it comes from a capture that stopped before step 4. */
export function coveredSeq(source: SourceOffsets | undefined): number {
  return Object.values(source?.files ?? {}).reduce((most, file) => Math.max(most, file.last_seq), 0);
}

/** The keys of all stored events of a session, with their seq numbers. */
export interface StoredKeys {
  /** A read of the session takes this table and adds its own keys. */
  readonly keys: KeyTable;
  /** The count of complete lines, which is the seq of the newest event. */
  readonly lastSeq: number;
}

// Text in an event can not hold these bytes, because its quotes are escaped.
const UID_FIELD = Buffer.from('"source_uid":"');
const QUOTE = 0x22;
const CLOSE_BRACE = 0x7d;
/** The longest key that `isSourceUid` accepts. */
const MAX_UID_BYTES = 53;

/**
 * Where the key starts in a line that ends with `"source_uid":"<key>"}`, else -1. The writer makes each line so:
 * `parseEvent` gives the fields in the order of its shape, and this field is the last one. The key then ends two bytes
 * before the end of the line. Only the end of the line is read.
 */
function lastFieldKey(line: Buffer): number {
  const end = line.length - 2;
  if (line[end] !== QUOTE || line[end + 1] !== CLOSE_BRACE) return -1;
  const lowest = Math.max(0, end - MAX_UID_BYTES);
  let from = end;
  while (from > lowest && line[from - 1] !== QUOTE) from -= 1;
  const field = from - UID_FIELD.length;
  if (field < 0) return -1;
  for (let at = 0; at < UID_FIELD.length; at += 1) {
    if (line[field + at] !== UID_FIELD[at]) return -1;
  }
  return from;
}

/**
 * One pass over the events file of a session of another agent. It takes the key of each line and parses no text. An
 * absent file has no key. A session with more lines than `max` gives `over`: a part of the keys would let a row be
 * stored two times. `max` is at most 1,000,000. `expected` is the count of events that the header gives. It sets only
 * the size of the table at the start.
 */
export function storedSourceKeys(
  p: ProjectRef, paths: SessionPaths, max: number = MAX_KNOWN_UIDS, expected = 0,
): Result<StoredKeys | 'over'> {
  const limit = Math.min(max, MAX_KNOWN_UIDS);
  const keys = createKeyTable(Math.min(expected, limit));
  let lastSeq = 0;
  let over = false;
  const scanned = scanLines(p, paths.events, line => {
    lastSeq += 1;
    over = lastSeq > limit;
    if (over) return ok(false);
    let from = lastFieldKey(line);
    let end = line.length - 2;
    if (from < 0) {
      const found = line.indexOf(UID_FIELD);
      from = found + UID_FIELD.length;
      end = found < 0 ? -1 : line.indexOf(QUOTE, from);
    }
    if (end >= 0 && keys.setBytes(line, from, end, lastSeq)) return ok(true);
    const uid = end < 0 ? '' : line.toString('latin1', from, end);
    if (!isSourceUid(uid)) return err('IO_ERROR');
    keys.set(uid, lastSeq);
    return ok(true);
  });
  if (!scanned.ok && scanned.error.code !== 'NOT_FOUND') return scanned;
  return ok(over ? 'over' : { keys, lastSeq });
}

/**
 * The `source_uid` values that a capture must not store again. After a normal resume these are the events above
 * the covered seq. In each batch of a rescan (the source changed) these are all stored events of the session.
 */
export function knownSourceUids(
  p: ProjectRef, paths: SessionPaths, covered: number, rescan: boolean,
): Result<ReadonlySet<string>> {
  const known = new Set<string>();
  if (!rescan) {
    const tail = readTail(p, paths.events, covered);
    if (!tail.ok) return tail;
    for (const event of tail.value.events) known.add(event.source_uid);
    return ok(known);
  }
  const scanned = scanJsonl(p, paths.events, parseEvent, event => {
    // A set over the cap would miss events and store them twice. Refuse instead of returning part of it.
    if (known.size >= MAX_KNOWN_UIDS) return err('INPUT_TOO_LARGE');
    known.add(event.source_uid);
    return ok(true);
  });
  if (scanned.ok || scanned.error.code === 'NOT_FOUND') return ok(known);
  return scanned;
}
