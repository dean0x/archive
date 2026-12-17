import { join } from 'node:path';
import { NAMES, ok } from '@internal/contract';
import type { ProjectRef, Result, SessionHeader } from '@internal/contract';
import { removePrivate } from '../fsx.js';
import { guardPath } from '../guards.js';
import { scanHeaders } from '../store/headers.js';
import { indexStagingPath } from '../store/paths.js';
import { readTombstones } from '../store/tombstones.js';
import { WRITE_WAIT_MS, openIndexFile } from './db.js';
import type { Database } from './db.js';
import { eventSink, feedEvents } from './writer.js';

declare const maintenanceHold: unique symbol;

/**
 * Proof that the caller holds `maint.db`. Only a maintenance run creates staging files, so `withMaintenance` is the
 * one place that makes this value.
 */
export interface MaintenanceHold {
  readonly [maintenanceHold]: true;
}

export interface StagedIndex {
  /** The staging file, relative to the project root. */
  readonly relPath: string;
  /** The generation that a publish gives the file. */
  readonly generation: number;
  readonly sessions: number;
  readonly events: number;
}

export interface BuildOptions {
  /** The generation that the file will get: one above the sampled `index_gen`. */
  readonly generation: number;
  /** Sessions left out of the new index, besides the tombstoned ones. */
  readonly exclude?: ReadonlySet<string>;
}

/** Remove a staging file that this process made, and its journal. A guard failure leaves the file in place. */
export function discardStaging(p: ProjectRef, relPath: string): void {
  for (const name of [relPath, relPath + NAMES.journalSuffix]) {
    if (guardPath(p, name, 'write').ok) removePrivate(join(p.root, name));
  }
}

function indexSession(db: Database, p: ProjectRef, header: SessionHeader): Result<number> {
  const sink = eventSink(db, header, 0);
  if (!sink.ok) return sink;
  const fed = feedEvents(p, header, 0, sink.value);
  // A session whose events file is gone has no rows. Repair reports it as damaged.
  if (!fed.ok) return fed.error.code === 'NOT_FOUND' ? ok(0) : fed;
  const done = sink.value.finish();
  return done.ok ? ok(done.value.indexed) : done;
}

function fill(db: Database, p: ProjectRef, skip: ReadonlySet<string>): Result<{ sessions: number; events: number }> {
  const headers = scanHeaders(p);
  if (!headers.ok) return headers;
  let sessions = 0;
  let events = 0;
  for (const header of headers.value) {
    if (skip.has(header.session_id) || header.event_count === 0) continue;
    const indexed = indexSession(db, p, header);
    if (!indexed.ok) return indexed;
    if (indexed.value > 0) sessions += 1;
    events += indexed.value;
  }
  return ok({ sessions, events });
}

/**
 * Build a whole new index from the record in a private staging file, in transactions of at most 1,000 rows. It reads
 * only the record, so it runs outside the main lock; the caller publishes it under the lock if the record did not
 * change (`publishStaged`). Sessions that a tombstone names, and the excluded ones, are left out. A failed build
 * removes its file.
 */
export function buildStagingIndex(p: ProjectRef, _hold: MaintenanceHold, options: BuildOptions): Result<StagedIndex> {
  const relPath = indexStagingPath(options.generation);
  if (!relPath.ok) return relPath;
  const tombstones = readTombstones(p);
  if (!tombstones.ok) return tombstones;
  const skip = new Set<string>([...tombstones.value.map(item => item.session_id), ...(options.exclude ?? [])]);
  const opened = openIndexFile(p, relPath.value, { create: true, readOnly: false, waitMs: WRITE_WAIT_MS });
  if (!opened.ok) {
    discardStaging(p, relPath.value);
    return opened;
  }
  const { db } = opened.value;
  let counts = fill(db, p, skip);
  const closed = db.close();
  if (counts.ok && !closed.ok) counts = closed;
  if (!counts.ok) {
    discardStaging(p, relPath.value);
    return counts;
  }
  return ok({ relPath: relPath.value, generation: options.generation, ...counts.value });
}
