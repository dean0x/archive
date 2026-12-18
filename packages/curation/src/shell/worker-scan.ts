import { ok } from '@internal/contract';
import type { ProjectRef, SessionId } from '@internal/contract';
import { packBatch } from '../core/curator-io.js';
import type { ContextItem, PackEntry, PackedBatch } from '../core/curator-io.js';
import type { ShellResult } from '../core/errors.js';
import {
  MAX_HEADER_PAGES, advanceDelivery, advanceScan, canDeliver, canScan, countEligible, projectCursor,
} from '../core/schedule.js';
import type { ReadUse, SessionCursor } from '../core/schedule.js';
import type { ArchivePort } from './ports.js';
import type { HeaderScan, SessionMove } from './store.js';

// The archive reads of one worker run (AC-7). A run reads at most five header pages and 20 event reads. Ten of the
// reads belong to delivery, so a scan of pages with no user event can never starve it. The positions are durable:
// the header scan position, the position of each session and the project delivery cursor.

export type ScanArchive = Pick<ArchivePort, 'listRecentSessions' | 'listSessions' | 'readEvents'>;

export interface ScanLimits {
  /** The sessions of one header page. A run discovers at most five pages of new sessions. */
  readonly headerPage: number;
  /** The events of one read, in the scan and in the delivery. */
  readonly eventPage: number;
}

export const DEFAULT_SCAN_LIMITS: ScanLimits = Object.freeze({ headerPage: 100, eventPage: 100 });
/** The name of the project delivery cursor in the store. */
export const DELIVERY_CURSOR = 'delivery';

const BOOTSTRAP_SESSIONS = 10;
/** The archive maximum of one list call. It holds the sessions that wait for delivery and the pages of new ones. */
const MAX_LISTED = 1_000;
const SCAN_KINDS = ['user'] as const;
const DELIVERY_KINDS = ['user', 'assistant', 'summary'] as const;
const START: SessionCursor = Object.freeze({ scanSeq: 0, deliverSeq: 0, userEvents: 0 });

/** One session of the run, in capture order, with the position that the run reached. */
export interface TrackedSession {
  readonly sessionId: SessionId;
  readonly captureSeq: number;
  readonly eventCount: number;
  readonly position: SessionCursor;
}

export interface ScanInput {
  readonly header: HeaderScan;
  /** The project delivery cursor. Zero before the first run. */
  readonly delivery: number;
  /** The stored positions of the named sessions. A session with no row is left out. */
  readonly positionsOf: (ids: readonly SessionId[]) => ShellResult<ReadonlyMap<SessionId, SessionCursor>>;
}

export interface ScanOutcome {
  readonly tracked: readonly TrackedSession[];
  /** The header scan position and the frozen upper cursor to store. */
  readonly header: { readonly position: number; readonly upper: number };
  /** The delivery cursor to store. It moves only at the bootstrap. */
  readonly delivery: number;
  /** The positions that changed. */
  readonly moves: readonly SessionMove[];
  readonly use: ReadUse;
  /** The eligible user events that no pack delivered, over the tracked sessions. */
  readonly eligible: number;
  /** The code of a read that failed after progress. The progress is valid and the run stops there. */
  readonly fault: string | null;
}

function moveOf(sessionId: SessionId, position: SessionCursor): SessionMove {
  return { sessionId, scanSeq: position.scanSeq, deliverSeq: position.deliverSeq, userEvents: position.userEvents };
}

const changed = (before: SessionCursor, after: SessionCursor): boolean =>
  before.scanSeq !== after.scanSeq || before.deliverSeq !== after.deliverSeq || before.userEvents !== after.userEvents;

interface Start {
  readonly header: { readonly position: number; readonly upper: number };
  readonly delivery: number;
  /** The header pages that the start used: one for the bootstrap call. */
  readonly pages: number;
}

/** The first run freezes the upper cursor and starts the delivery cursor below the ten newest live sessions. */
function bootstrap(p: ProjectRef, archive: ScanArchive, input: ScanInput): ShellResult<Start> {
  const { position, upper } = input.header;
  if (upper !== null) return ok({ header: { position, upper }, delivery: input.delivery, pages: 0 });
  const recent = archive.listRecentSessions(p, { limit: BOOTSTRAP_SESSIONS });
  if (!recent.ok) return recent;
  const { sessions, upperCursor } = recent.value;
  const oldest = sessions.reduce((least, header) => Math.min(least, header.capture_seq), Number.POSITIVE_INFINITY);
  return ok({
    header: { position: upperCursor, upper: upperCursor },
    delivery: sessions.length === 0 ? upperCursor : Math.max(input.delivery, oldest - 1),
    pages: 1,
  });
}

/**
 * Scan the archive of one run. The first run bootstraps from the ten newest live sessions. A list call from the
 * delivery cursor returns the sessions that wait for delivery and the new ones. The scan counts the eligible user
 * events of each session in capture order with the scan reads that are left. The header position passes a new
 * session only when its scan reached the end, so a session is never skipped. A failed read keeps the progress.
 */
export function scanArchive(
  p: ProjectRef, archive: ScanArchive, limits: ScanLimits, input: ScanInput,
): ShellResult<ScanOutcome> {
  const first = bootstrap(p, archive, input);
  if (!first.ok) return first;
  const { header, delivery } = first.value;
  let use: ReadUse = { headerPages: first.value.pages, scanReads: 0, deliveryReads: 0 };

  const listed = archive.listSessions(p, { afterCursor: delivery, limit: MAX_LISTED });
  if (!listed.ok) return listed;
  use = { ...use, headerPages: use.headerPages + 1 };
  const waiting = listed.value.sessions.filter(session => session.capture_seq <= header.position);
  const fresh = listed.value.sessions.filter(session => session.capture_seq > header.position)
    .slice(0, (MAX_HEADER_PAGES - use.headerPages) * limits.headerPage);
  const named = [...waiting, ...fresh];
  const stored = input.positionsOf(named.map(session => session.session_id));
  if (!stored.ok) return stored;

  const tracked: TrackedSession[] = [];
  let fault: string | null = null;
  for (const session of named) {
    let position = stored.value.get(session.session_id) ?? START;
    while (fault === null && position.scanSeq < session.event_count && canScan(use)) {
      const page = archive.readEvents(p, session.session_id, {
        afterSeq: position.scanSeq, limit: limits.eventPage, kinds: [...SCAN_KINDS],
      });
      use = { ...use, scanReads: use.scanReads + 1 };
      if (!page.ok) {
        fault = page.error.code;
        break;
      }
      const reachedEnd = page.value.events.length < limits.eventPage;
      const next = advanceScan(position, {
        events: page.value.events, lastSeq: page.value.lastSeq, endSeq: reachedEnd ? session.event_count : null,
      });
      if (!next.ok) return next;
      position = next.value;
    }
    tracked.push({ sessionId: session.session_id, captureSeq: session.capture_seq, eventCount: session.event_count, position });
  }

  let passed = header.position;
  for (const session of tracked.filter(entry => entry.captureSeq > header.position)) {
    if (session.position.scanSeq < session.eventCount) break;
    passed = session.captureSeq;
  }
  const counted = countEligible(tracked.map(session => session.position));
  if (!counted.ok) return counted;
  const moves = tracked.filter(session => changed(stored.value.get(session.sessionId) ?? START, session.position))
    .map(session => moveOf(session.sessionId, session.position));
  return ok({
    tracked, header: { position: passed, upper: header.upper }, delivery, moves, use, eligible: counted.value, fault,
  });
}

export interface DeliveryInput {
  readonly mode: PackedBatch['mode'];
  readonly items: readonly ContextItem[];
  readonly tracked: readonly TrackedSession[];
  readonly use: ReadUse;
  readonly delivery: number;
}

export interface DeliveryOutcome {
  readonly batch: PackedBatch;
  /** The new positions of the sessions that the pack consumed. */
  readonly moves: readonly SessionMove[];
  /** The project delivery cursor after the pack. */
  readonly delivery: number;
  readonly use: ReadUse;
  /** The code of a read that failed after progress. A pack with no event is not sent. */
  readonly fault: string | null;
}

interface Stream {
  readonly entries: PackEntry[];
  /** The event count of each session that a read followed to its end. */
  readonly ends: Map<SessionId, number>;
  readonly read: SessionId[];
  readonly use: ReadUse;
  readonly fault: string | null;
}

/**
 * Read the events after the delivery position of each session, in capture order, until the pack is full or the
 * delivery reads are spent. A session is read from its delivery position whatever its scan reached, so a long
 * scan never holds back a delivery, and a later session is never read before an earlier one.
 */
function readStream(
  p: ProjectRef, archive: ScanArchive, limits: ScanLimits, input: DeliveryInput,
): ShellResult<Stream> {
  const entries: PackEntry[] = [];
  const ends = new Map<SessionId, number>();
  const read: SessionId[] = [];
  let use = input.use;
  let full = false;
  let fault: string | null = null;
  for (const session of input.tracked) {
    if (full || fault !== null) break;
    const { sessionId, eventCount, position } = session;
    if (position.deliverSeq >= eventCount) continue;
    read.push(sessionId);
    let after = position.deliverSeq;
    for (let reachedEnd = false; !reachedEnd && !full && fault === null;) {
      if (!canDeliver(use)) {
        full = true;
        break;
      }
      const page = archive.readEvents(p, sessionId, { afterSeq: after, limit: limits.eventPage, kinds: [...DELIVERY_KINDS] });
      use = { ...use, deliveryReads: use.deliveryReads + 1 };
      if (!page.ok) {
        fault = page.error.code;
        break;
      }
      entries.push(...page.value.events.map(event => ({ sessionId, event })));
      reachedEnd = page.value.events.length < limits.eventPage;
      if (reachedEnd) ends.set(sessionId, eventCount);
      after = page.value.lastSeq;
      const packed = packBatch({ mode: input.mode, items: input.items, entries });
      if (!packed.ok) return packed;
      full = packed.value.consumed < entries.length;
    }
  }
  return ok({ entries, ends, read, use, fault });
}

/**
 * Pack the delivery stream and compute the positions that the pack moves. A session that the pack consumed to the
 * last entry and that a read followed to its end moves to its event count, so events that are never eligible do not
 * hold the project cursor back. The project cursor passes only headers that are delivered to the last event.
 */
export function deliverArchive(
  p: ProjectRef, archive: ScanArchive, limits: ScanLimits, input: DeliveryInput,
): ShellResult<DeliveryOutcome> {
  const stream = readStream(p, archive, limits, input);
  if (!stream.ok) return stream;
  const { entries, ends, read, use, fault } = stream.value;
  const packed = packBatch({ mode: input.mode, items: input.items, entries });
  if (!packed.ok) return packed;
  const batch = packed.value;
  const unconsumed = new Set(entries.slice(batch.consumed).map(entry => entry.sessionId));
  const byId = new Map(input.tracked.map(session => [session.sessionId, session]));
  const ranges = new Map(batch.ranges.map(range => [range.sessionId, range]));
  const after = new Map<SessionId, SessionCursor>();
  const moves: SessionMove[] = [];
  for (const sessionId of read) {
    const session = byId.get(sessionId);
    if (session === undefined || unconsumed.has(sessionId)) continue;
    const range = ranges.get(sessionId);
    const end = ends.get(sessionId);
    const toSeq = Math.max(range?.toSeq ?? 0, end ?? 0);
    if (toSeq <= session.position.deliverSeq) continue;
    const next = advanceDelivery(session.position, { toSeq, userEvents: range?.userEvents ?? 0 });
    if (!next.ok) return next;
    after.set(sessionId, next.value);
    moves.push(moveOf(sessionId, next.value));
  }
  for (const range of batch.ranges.filter(entry => unconsumed.has(entry.sessionId))) {
    const session = byId.get(range.sessionId);
    if (session === undefined) continue;
    const next = advanceDelivery(session.position, { toSeq: range.toSeq, userEvents: range.userEvents });
    if (!next.ok) return next;
    after.set(range.sessionId, next.value);
    moves.push(moveOf(range.sessionId, next.value));
  }
  const cursor = projectCursor(input.delivery, input.tracked.map(session => ({
    captureSeq: session.captureSeq, eventCount: session.eventCount,
    deliverSeq: (after.get(session.sessionId) ?? session.position).deliverSeq,
  })));
  if (!cursor.ok) return cursor;
  return ok({ batch, moves, delivery: cursor.value, use, fault });
}
