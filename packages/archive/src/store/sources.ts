import { join } from 'node:path';
import { err, ok, parseEvent, parseSrc } from '@internal/contract';
import type { ProjectRef, Result, SourceOffsets } from '@internal/contract';
import { atomicWrite } from '../fsx.js';
import { guardPath } from '../guards.js';
import { readJsonRecord, readTail, scanJsonl } from './jsonl.js';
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
export function writeSource(p: ProjectRef, paths: SessionPaths, input: SourceOffsets): Result<void> {
  const source = parseSrc(input);
  if (!source.ok) return source;
  const guard = guardPath(p, paths.source, 'write');
  if (!guard.ok) return guard;
  const bytes = `${JSON.stringify(source.value)}\n`;
  if (Buffer.byteLength(bytes) > MAX_SOURCE_BYTES) return err('INPUT_TOO_LARGE');
  return atomicWrite(join(p.root, paths.source), bytes);
}

/**
 * A string that changes when a stored offset, a counter or an open pair changes. A session with no offsets file gives
 * `none`. A parser puts it into its batch, and the writer compares it under the lock (see `CaptureBatch.sourceBase`).
 */
export function sourceDigest(source: SourceOffsets | undefined): string {
  if (source === undefined) return 'none';
  const files = Object.keys(source.files).sort().map(name => {
    const file = source.files[name];
    return [
      name, file?.offset, file?.size, file?.mtime_ms, file?.head_fingerprint, file?.tail_fingerprint,
      Object.keys(file?.open_tool_pairs ?? {}).sort(),
    ];
  });
  return JSON.stringify([source.unknown_entries, source.oversize_entries, files]);
}

/** The highest seq that the stored offsets cover. An event above it comes from a capture that stopped before step 4. */
export function coveredSeq(source: SourceOffsets | undefined): number {
  return Object.values(source?.files ?? {}).reduce((most, file) => Math.max(most, file.last_seq), 0);
}

/**
 * The `source_uid` values that a capture must not store again. After a normal resume these are the events above
 * the covered seq. After a rescan (the source changed) these are all stored events of the session.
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
