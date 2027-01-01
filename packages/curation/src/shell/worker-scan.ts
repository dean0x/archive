import { err, ok } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, SessionHeader, SessionId } from '@internal/contract';
import { packBatch } from '../core/curator-io.js';
import type { ContextItem, PackEntry, PackedBatch } from '../core/curator-io.js';
import type { ShellResult } from '../core/errors.js';
import {
  MAX_EVENT_READS, MAX_HEADER_PAGES, advanceDelivery, advanceScan, canDeliver, canScan, classOfRun, passedSessions, projectCursor,
} from '../core/schedule.js';
import type { ReadUse, SessionCursor } from '../core/schedule.js';
import { pendingText, promptSpans, sessionEntries, textEntries } from '../core/session-entries.js';
import type { OriginFacts, PendingText, TextEntry, TrustClass } from '../core/session-entries.js';
import type { ArchivePort } from './ports.js';
import type { HeaderScan, ParkedBatch, SessionMove } from './store.js';
import { UNREADABLE_ROW } from './worker-facts.js';

// A run reads at most five header pages and 20 event pages. Ten event reads are reserved for delivery.
// For other agents, the origin gives the prompt count. The scan reads their text to measure its size and age.

export type ScanArchive = Pick<ArchivePort, 'listRecentSessions' | 'listSessions' | 'readEvents' | 'sessionOrigins'>;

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
/**
 * The sessions of each list that show that a session of class 1 is there, the most that a list gives. An accepted
 * limit: once 50 newer sessions are there, a session of class 1 with nothing to deliver keeps no reserve.
 */
const RESERVE_SESSIONS = 50;
/** The newest captures, then the newest starts that may give notes. */
const RESERVE_LISTS = [{ limit: RESERVE_SESSIONS }, { limit: RESERVE_SESSIONS, forNotes: true }] as const;
/** The archive maximum of one list call. It holds the sessions that wait for delivery and the pages of new ones. */
const MAX_LISTED = 1_000;
const SCAN_KINDS = ['user'] as const;
const DELIVERY_KINDS = ['user', 'assistant', 'summary'] as const;
/** Another agent stores most of its prompts as `system`. */
const OTHER_AGENT_KINDS = [...DELIVERY_KINDS, 'system'] as const;
const NO_TEXT: PendingText = Object.freeze({ chars: 0, oldestMs: null });
const START: MeasuredCursor = Object.freeze({ scanSeq: 0, deliverSeq: 0, userEvents: 0, ...NO_TEXT });

/** One session of the run, in capture order, with the position that the run reached. */
export interface TrackedSession {
  readonly sessionId: SessionId;
  readonly captureSeq: number;
  readonly eventCount: number;
  readonly position: MeasuredCursor;
  readonly origin: OriginFacts;
  readonly text?: TextWindow;
}

interface TextWindow {
  readonly entries: readonly TextEntry[];
  readonly complete: boolean;
}

type MeasuredCursor = SessionCursor & PendingText;

export interface ScanInput {
  readonly nowMs: number;
  readonly header: HeaderScan;
  /** The project delivery cursor. Zero before the first run. */
  readonly delivery: number;
  /** The stored positions of the named sessions. A session with no row is left out. */
  readonly positionsOf: (ids: readonly SessionId[]) => ShellResult<ReadonlyMap<SessionId, MeasuredCursor>>;
}

export interface ScanOutcome {
  readonly tracked: readonly TrackedSession[];
  /** The header scan position and the frozen upper cursor to store. */
  readonly header: { readonly position: number; readonly upper: number };
  /** The delivery cursor to store. It moves at the bootstrap and when the scan passes a session. */
  readonly delivery: number;
  /** The positions that changed. */
  readonly moves: readonly SessionMove[];
  readonly use: ReadUse;
  /** The trust class of the run. `null`: no class has enough counted messages. */
  readonly trust: TrustClass | null;
  /** The counted user messages of that class that no pack delivered, over the tracked sessions. */
  readonly eligible: number;
  /** The code of a read that failed after progress. The progress is valid and the run stops there. */
  readonly fault: string | null;
}

function moveOf(sessionId: SessionId, position: MeasuredCursor): SessionMove {
  return { sessionId, scanSeq: position.scanSeq, deliverSeq: position.deliverSeq, userEvents: position.userEvents,
    chars: position.chars, oldestMs: position.oldestMs };
}

const changed = (before: MeasuredCursor, after: MeasuredCursor): boolean =>
  before.scanSeq !== after.scanSeq || before.deliverSeq !== after.deliverSeq || before.userEvents !== after.userEvents ||
  before.chars !== after.chars || before.oldestMs !== after.oldestMs;

interface Start {
  readonly header: { readonly position: number; readonly upper: number };
  readonly delivery: number;
  /** The header pages that the start used: one for the bootstrap call. */
  readonly pages: number;
  /** The sessions that the first run takes. `null`: not the first run. */
  readonly newest: ReadonlySet<SessionId> | null;
}

/**
 * The first run freezes the upper cursor and takes the ten sessions that started last and may give notes. The delivery
 * cursor starts below the lowest capture of them. While two sessions share a number it ends as busy and stores nothing:
 * a list after a cursor stops below them, so the sessions above would not be passed. The capture worker repairs that.
 */
function bootstrap(p: ProjectRef, archive: ScanArchive, input: ScanInput): ShellResult<Start> {
  const { position, upper } = input.header;
  if (upper !== null) return ok({ header: { position, upper }, delivery: input.delivery, pages: 0, newest: null });
  const recent = archive.listRecentSessions(p, { limit: BOOTSTRAP_SESSIONS, forNotes: true });
  if (!recent.ok) return recent;
  if (recent.value.sharedNumber === true) return err('LOCK_BUSY');
  const { sessions, upperCursor } = recent.value;
  const oldest = sessions.reduce((least, header) => Math.min(least, header.capture_seq), Number.POSITIVE_INFINITY);
  return ok({
    header: { position: upperCursor, upper: upperCursor },
    delivery: sessions.length === 0 ? upperCursor : Math.max(input.delivery, oldest - 1),
    pages: 1,
    newest: new Set(sessions.map(header => header.session_id)),
  });
}

interface Listed {
  readonly header: SessionHeader;
  readonly origin: OriginFacts;
}

/** A session that the list gave, with its stored position. */
interface Known extends Listed {
  readonly stored: MeasuredCursor;
}

/** The end of a session that no read is spent on. A stored position never moves back. */
function passedTo(position: SessionCursor, eventCount: number): MeasuredCursor {
  return { scanSeq: Math.max(position.scanSeq, eventCount), deliverSeq: Math.max(position.deliverSeq, eventCount),
    userEvents: 0, ...NO_TEXT };
}

/**
 * The listed sessions that move to their end in this run. The first run leaves out each session up to the upper cursor
 * that is not one of the ten. A session of another agent with no prompt that counts gives nothing to any run.
 */
function passedBy(known: readonly Known[], start: Start, listed: readonly SessionHeader[]): ReadonlySet<SessionId> {
  const olderHalfEnd = listed.length < MAX_LISTED ? 0 : listed[MAX_LISTED / 2 - 1]?.capture_seq ?? 0;
  const waiting = known.filter(({ header, stored }) => stored.deliverSeq < header.event_count);
  return passedSessions(waiting.map(({ header, origin }) => ({
    sessionId: header.session_id, captureSeq: header.capture_seq, trust: origin.class,
    never: (start.newest !== null && header.capture_seq <= start.header.position && !start.newest.has(header.session_id)) ||
      (origin.prompts !== null && promptSpans(origin, header.event_count).size === 0),
  })), olderHalfEnd);
}

/** The counted user messages of one session after its delivery position. */
function countedOf({ origin, position, eventCount }: TrackedSession): number {
  if (origin.prompts === null) return position.userEvents;
  return [...promptSpans(origin, eventCount).keys()].filter(first => first > position.deliverSeq).length;
}

function textWindowOf(
  p: ProjectRef, archive: ScanArchive, limits: ScanLimits, session: TrackedSession, use: ReadUse, scanReadLimit: number,
): { readonly text: TextWindow; readonly use: ReadUse } {
  const { eventCount, origin, position, sessionId } = session;
  const kinds = origin.prompts === null ? DELIVERY_KINDS : OTHER_AGENT_KINDS;
  const events: ArchiveEvent[] = [];
  let afterSeq = position.deliverSeq;
  let complete = afterSeq >= eventCount;
  while (!complete && use.scanReads < scanReadLimit && canScan(use)) {
    const page = archive.readEvents(p, sessionId, { afterSeq, limit: limits.eventPage, kinds: [...kinds] });
    use = { ...use, scanReads: use.scanReads + 1 };
    if (!page.ok) break;
    events.push(...page.value.events.filter(event => event.seq <= eventCount));
    afterSeq = page.value.lastSeq;
    complete = page.value.events.length < limits.eventPage || afterSeq >= eventCount;
  }
  const entries = textEntries(sessionEntries({ sessionId, origin, events, eventCount, complete }));
  return { text: { entries, complete }, use };
}

/** A partial window keeps the age and the largest known size of its waiting text. */
function measuredAt(session: TrackedSession, text: TextWindow | undefined, nowMs: number): PendingText {
  const { position, eventCount } = session;
  if (position.deliverSeq >= eventCount) return NO_TEXT;
  const measured = pendingText(text?.entries ?? [], position.deliverSeq, nowMs);
  if (text?.complete === true) return measured;
  const mayHaveUser = countedOf(session) > 0 || (session.origin.prompts === null && position.scanSeq < eventCount);
  return {
    chars: Math.max(position.chars, measured.chars),
    oldestMs: position.oldestMs ?? measured.oldestMs ?? (mayHaveUser ? nowMs : null),
  };
}

/**
 * Scan the archive of one run. The first run bootstraps from the ten sessions that started last. A list call from the
 * delivery cursor returns the sessions that wait for delivery and the new ones, without those that may give no notes.
 * The scan counts the user messages of each session in capture order: of Claude Code with the scan reads that are
 * left, of another agent from its origin. The header position passes a new session of Claude Code only when its scan
 * reached the end, so a session is never skipped. A failed read keeps the progress.
 */
export function scanArchive(
  p: ProjectRef, archive: ScanArchive, limits: ScanLimits, input: ScanInput,
): ShellResult<ScanOutcome> {
  const first = bootstrap(p, archive, input);
  if (!first.ok) return first;
  const { header, delivery } = first.value;
  let use: ReadUse = { headerPages: first.value.pages, scanReads: 0, deliveryReads: 0 };

  const listed = archive.listSessions(p, { afterCursor: delivery, limit: MAX_LISTED, forNotes: true });
  if (!listed.ok) return listed;
  use = { ...use, headerPages: use.headerPages + 1 };
  const waiting = listed.value.sessions.filter(session => session.capture_seq <= header.position);
  const fresh = listed.value.sessions.filter(session => session.capture_seq > header.position)
    .slice(0, (MAX_HEADER_PAGES - use.headerPages) * limits.headerPage);
  const found = archive.sessionOrigins(p, listed.value.sessions.map(session => session.session_id));
  if (!found.ok) return found;
  // A session that the answer does not name is deleted, or it has a newer capture that a later list gives.
  const present: Listed[] = listed.value.sessions.flatMap(session => {
    const origin = found.value.get(session.session_id);
    return origin === undefined ? [] : [{ header: session, origin }];
  });
  const stored = input.positionsOf(present.map(session => session.header.session_id));
  if (!stored.ok) return stored;
  const known = present.map((session): Known => ({ ...session, stored: stored.value.get(session.header.session_id) ?? START }));
  const passed = new Set(passedBy(known, first.value, listed.value.sessions));
  const after = new Map(known.filter(({ header: session }) => passed.has(session.session_id))
    .map(({ header: session, stored: before }) => [session.session_id, passedTo(before, session.event_count)]));

  const named = new Set([...waiting, ...fresh].map(session => session.session_id));
  const tracked: TrackedSession[] = [];
  let fault: string | null = null;
  for (const { header: session, origin, stored: before } of known) {
    if (!named.has(session.session_id)) continue;
    let position = after.get(session.session_id) ?? before;
    const events: ArchiveEvent[] = [];
    while (fault === null && origin.prompts === null && position.scanSeq < session.event_count && canScan(use)) {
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
      position = { ...position, ...next.value };
      events.push(...page.value.events);
    }
    after.set(session.session_id, position);
    const { session_id: sessionId, event_count: eventCount } = session;
    const allRows = before.scanSeq === before.deliverSeq && events.length > 0 &&
      events.length === eventCount - before.deliverSeq && events.at(-1)?.seq === eventCount;
    const text = allRows ? {
      entries: textEntries(sessionEntries({ sessionId, origin, events, eventCount, complete: true })), complete: true,
    } : undefined;
    tracked.push({ sessionId, captureSeq: session.capture_seq, eventCount, position, origin, ...(text === undefined ? {} : { text }) });
  }

  let reached = header.position;
  for (const session of tracked.filter(entry => entry.captureSeq > header.position)) {
    if (session.origin.prompts === null && session.position.scanSeq < session.eventCount) break;
    reached = session.captureSeq;
  }
  const run = classOfRun(tracked.map(session => ({ trust: session.origin.class, count: countedOf(session) })));
  if (!run.ok) return run;
  // Text measurements use only reads that the selected class can spare for delivery.
  const deliveryPages = tracked.reduce((sum, { origin, position, eventCount }) =>
    origin.class === run.value?.trust && position.deliverSeq < eventCount
      ? sum + Math.floor((eventCount - position.deliverSeq) / limits.eventPage) + 1 : sum, 0);
  const scanReadLimit = MAX_EVENT_READS - deliveryPages;
  // A session can end with a long run of answers. If no earlier user text waits, pass its tail without a call.
  const waitingClasses = new Set<TrustClass>();
  const measured = tracked.map(session => {
    const { sessionId, position, eventCount, origin } = session;
    const userWaits = countedOf(session) > 0 || (origin.prompts === null && position.scanSeq < eventCount);
    if (userWaits) waitingClasses.add(origin.class);
    if (fault === null && run.value === null && position.deliverSeq < eventCount && !waitingClasses.has(origin.class)) {
      const next = passedTo(position, eventCount);
      passed.add(sessionId);
      after.set(sessionId, next);
      return { ...session, position: next };
    }
    if (position.deliverSeq >= eventCount || fault !== null) return session;
    const window = session.text === undefined
      ? textWindowOf(p, archive, limits, session, use, scanReadLimit) : { text: session.text, use };
    use = window.use;
    const next = { ...position, ...measuredAt(session, window.text, input.nowMs) };
    after.set(sessionId, next);
    return { ...session, text: window.text, position: next };
  });
  const moves = known.flatMap(({ header: session, stored: before }) => {
    const position = after.get(session.session_id) ?? before;
    return changed(before, position) ? [moveOf(session.session_id, position)] : [];
  });
  // A passed session no longer holds the delivery cursor, so the cursor moves in the same commit. It looks at each
  // listed session, also at one past the header pages of this run.
  const cursor = passed.size === 0 ? ok(delivery) : projectCursor(delivery, known.map(({ header: session, stored: before }) => ({
    captureSeq: session.capture_seq, eventCount: session.event_count,
    deliverSeq: (after.get(session.session_id) ?? before).deliverSeq,
  })));
  if (!cursor.ok) return cursor;
  return ok({
    tracked: measured, header: { position: reached, upper: header.upper }, delivery: cursor.value, moves, use,
    trust: run.value?.trust ?? null, eligible: run.value?.count ?? 0, fault,
  });
}

/**
 * True when a session of class 1 is there: a tracked one that waits for delivery, one of the newest captures, or one
 * of the newest starts that may give notes. An old session that a person goes on with is only in the captures, and
 * after an import of old sessions a new one is only in the starts. The lists are read only when the tracked sessions
 * do not decide it.
 */
export function hasClassOne(p: ProjectRef, archive: ScanArchive, tracked: readonly TrackedSession[]): ShellResult<boolean> {
  if (tracked.some(({ origin, position, eventCount }) => origin.class === 1 && position.deliverSeq < eventCount)) return ok(true);
  for (const list of RESERVE_LISTS) {
    const recent = archive.listRecentSessions(p, list);
    if (!recent.ok) return recent;
    const origins = archive.sessionOrigins(p, recent.value.sessions.map(session => session.session_id));
    if (!origins.ok) return origins;
    if ([...origins.value.values()].some(origin => origin.class === 1)) return ok(true);
  }
  return ok(false);
}

export interface DeliveryInput {
  readonly nowMs: number;
  readonly mode: PackedBatch['mode'];
  readonly items: readonly ContextItem[];
  readonly tracked: readonly TrackedSession[];
  /** The trust class of the run. Only its sessions are read. */
  readonly trust: TrustClass;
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
  /** The ranges of the sessions that could not be read. Their moves, to their end, are in `moves`. */
  readonly passed: readonly ParkedBatch[];
}

interface Stream {
  readonly entries: readonly PackEntry[];
  /** The event count of each session that a read followed to its end. */
  readonly ends: Map<SessionId, number>;
  readonly read: SessionId[];
  readonly use: ReadUse;
  readonly fault: string | null;
  readonly passed: readonly ParkedBatch[];
}

/**
 * Read the events after the delivery position of each session of the run's class, in capture order, until the pack is
 * full or the delivery reads are spent. A session is read from its delivery position whatever its scan reached, so a
 * long scan never holds back a delivery, and a later session of the class is never read before an earlier one. A
 * session of class 2 or 3 that cannot be read gives no event of this run, and the next one is read. Each such session
 * takes a read, so the read budget bounds their number.
 */
function readStream(
  p: ProjectRef, archive: ScanArchive, limits: ScanLimits, input: DeliveryInput,
): ShellResult<Stream> {
  let entries: readonly PackEntry[] = [];
  const ends = new Map<SessionId, number>();
  const read: SessionId[] = [];
  let use = input.use;
  let full = false;
  let fault: string | null = null;
  const passed: ParkedBatch[] = [];
  for (const session of input.tracked) {
    if (full || fault !== null) break;
    const { sessionId, eventCount, position, origin } = session;
    if (origin.class !== input.trust || position.deliverSeq >= eventCount) continue;
    read.push(sessionId);
    const earlier = entries;
    const events: ArchiveEvent[] = [];
    const kinds = origin.prompts === null ? DELIVERY_KINDS : OTHER_AGENT_KINDS;
    let after = position.deliverSeq;
    for (let reachedEnd = false; !reachedEnd && !full && fault === null;) {
      if (!canDeliver(use)) {
        full = true;
        break;
      }
      const page = archive.readEvents(p, sessionId, { afterSeq: after, limit: limits.eventPage, kinds: [...kinds] });
      use = { ...use, deliveryReads: use.deliveryReads + 1 };
      if (!page.ok) {
        const { code } = page.error;
        if (input.trust !== 1 && UNREADABLE_ROW.has(code)) {
          entries = earlier;
          passed.push({ sessionId, fromSeq: position.deliverSeq + 1, toSeq: eventCount, code });
        } else {
          fault = code;
        }
        break;
      }
      events.push(...page.value.events);
      after = page.value.lastSeq;
      reachedEnd = page.value.events.length < limits.eventPage || (origin.prompts !== null && after >= eventCount);
      if (reachedEnd) ends.set(sessionId, eventCount);
      entries = [...earlier, ...sessionEntries({ sessionId, origin, events, eventCount, complete: reachedEnd })];
      const packed = packBatch({ mode: input.mode, items: input.items, entries });
      if (!packed.ok) return packed;
      full = packed.value.consumed < entries.length;
    }
  }
  return ok({ entries, ends, read, use, fault, passed });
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
  const { entries, ends, read, use, fault, passed } = stream.value;
  const packed = packBatch({ mode: input.mode, items: input.items, entries });
  if (!packed.ok) return packed;
  const batch = packed.value;
  const unconsumed = new Set(entries.slice(batch.consumed).map(entry => entry.sessionId));
  const byId = new Map(input.tracked.map(session => [session.sessionId, session]));
  const ranges = new Map(batch.ranges.map(range => [range.sessionId, range]));
  const after = new Map<SessionId, SessionCursor>();
  const moves: SessionMove[] = [];
  for (const { sessionId, toSeq } of passed) {
    const session = byId.get(sessionId);
    if (session === undefined) continue;
    const next = passedTo(session.position, toSeq);
    after.set(sessionId, next);
    moves.push(moveOf(sessionId, next));
  }
  for (const sessionId of read) {
    const session = byId.get(sessionId);
    if (session === undefined || after.has(sessionId)) continue;
    const range = ranges.get(sessionId);
    const end = ends.get(sessionId);
    const toSeq = Math.max(range?.toSeq ?? 0, unconsumed.has(sessionId) ? 0 : end ?? 0);
    if (toSeq <= session.position.deliverSeq) continue;
    const next = advanceDelivery(session.position, { toSeq, userEvents: range?.userEvents ?? 0 });
    if (!next.ok) return next;
    const delivered = { ...session, position: { ...next.value, chars: 0, oldestMs: session.position.oldestMs } };
    const window = end === undefined && session.text?.complete === true ? session.text : {
      entries: textEntries(entries.filter(entry => entry.sessionId === sessionId)), complete: end !== undefined,
    };
    const position = { ...next.value, ...measuredAt(delivered, window, input.nowMs) };
    after.set(sessionId, position);
    moves.push(moveOf(sessionId, position));
  }
  const cursor = projectCursor(input.delivery, input.tracked.map(session => ({
    captureSeq: session.captureSeq, eventCount: session.eventCount,
    deliverSeq: (after.get(session.sessionId) ?? session.position).deliverSeq,
  })));
  if (!cursor.ok) return cursor;
  return ok({ batch, moves, delivery: cursor.value, use, fault, passed });
}
