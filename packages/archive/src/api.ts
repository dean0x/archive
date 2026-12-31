import {
  err, ok, parseCitation, parseCursorOptions, parseReadEventsOptions, parseRecentSessionOptions, parseSessionId,
} from '@internal/contract';
import type {
  ArchiveEvent, EventKind, ProjectRef, ReadEventsOptions, Result, SessionHeader, SessionId, Tombstone,
} from '@internal/contract';
import { originReader } from './agents/origin.js';
import { recheckProject } from './project.js';
import { findHeader, sharedNumbers } from './store/headers.js';
import { scanEvents } from './store/jsonl.js';
import { stableSessions } from './store/snapshot.js';
import { readPublished } from './store/state.js';
import { readTombstones } from './store/tombstones.js';

type CursorInput = { afterCursor?: number; limit?: number };
type SessionsInput = CursorInput & { forNotes?: boolean };
type RecentInput = { limit?: number; forNotes?: boolean };
type EventsInput = { afterSeq?: number; limit?: number; kinds?: EventKind[] };
type EventPage = { events: ArchiveEvent[]; lastSeq: number };
type Deletion = Omit<Tombstone, 'n'>;

export function currentCursor(p: ProjectRef): Result<number> {
  const project = recheckProject(p);
  return project.ok ? readPublished(p) : project;
}

const newestStart = (a: SessionHeader, b: SessionHeader): number =>
  Date.parse(b.started_at) - Date.parse(a.started_at) || b.capture_seq - a.capture_seq;

/** The first sessions, in the given order, that may give notes. A side file is read only until the limit is full. */
function firstForNotes(p: ProjectRef, sessions: readonly SessionHeader[], limit: number): SessionHeader[] {
  const kept: SessionHeader[] = [];
  const originOf = originReader(p);
  for (const header of sessions) {
    if (kept.length >= limit) break;
    if (originOf(header).notes !== 'skip') kept.push(header);
  }
  return kept;
}

/**
 * The sessions, ascending by `capture_seq`, up to the first number that two of them hold. A cursor is one number, so it
 * could not move past one of the two alone. The repair gives one of them a new number.
 */
function beforeSharedNumber(ascending: SessionHeader[]): SessionHeader[] {
  const shared = sharedNumbers(ascending);
  const end = ascending.findIndex(header => shared.has(header.capture_seq));
  return end < 0 ? ascending : ascending.slice(0, end);
}

/** Use the seam only in tests. It does not cross the package entry point. */
export function createSessionReaders(afterScan: () => void = () => undefined) {
  return {
    listSessions(p: ProjectRef, opts: SessionsInput): Result<{ sessions: SessionHeader[]; cursor: number }> {
      const options = parseCursorOptions(opts, true);
      if (!options.ok) return options;
      const snapshot = stableSessions(p, afterScan);
      if (!snapshot.ok) return snapshot;
      const { afterCursor, limit, forNotes } = options.value;
      const after = beforeSharedNumber(snapshot.value.sessions.filter(header => header.capture_seq > afterCursor)
        .sort((a, b) => a.capture_seq - b.capture_seq));
      const sessions = forNotes === true ? firstForNotes(p, after, limit) : after.slice(0, limit);
      return ok({ sessions, cursor: sessions.at(-1)?.capture_seq ?? afterCursor });
    },
    /** `sharedNumber` is there if two sessions of the whole snapshot hold one number, also two that are not returned. */
    listRecentSessions(
      p: ProjectRef, opts: RecentInput,
    ): Result<{ sessions: SessionHeader[]; upperCursor: number; sharedNumber?: true }> {
      const options = parseRecentSessionOptions(opts);
      if (!options.ok) return options;
      const snapshot = stableSessions(p, afterScan);
      if (!snapshot.ok) return snapshot;
      const { sessions, published } = snapshot.value;
      const { limit, forNotes } = options.value;
      const recent = forNotes === true
        ? firstForNotes(p, sessions.toSorted(newestStart), limit)
        : sessions.toSorted((a, b) => b.capture_seq - a.capture_seq).slice(0, limit);
      const shared = sharedNumbers(sessions).size > 0 ? { sharedNumber: true as const } : {};
      return ok({ sessions: recent, upperCursor: published, ...shared });
    },
  };
}

export const { listSessions, listRecentSessions } = createSessionReaders();

export function listDeletions(p: ProjectRef, opts: CursorInput): Result<{ deletions: Deletion[]; cursor: number }> {
  const options = parseCursorOptions(opts);
  if (!options.ok) return options;
  const project = recheckProject(p);
  if (!project.ok) return project;
  const tombstones = readTombstones(p);
  if (!tombstones.ok) return tombstones;
  const { afterCursor, limit } = options.value;
  const page = tombstones.value.filter(tombstone => tombstone.n > afterCursor).slice(0, limit);
  const deletions = page.map(({ session_id, deleted_at, reason }) => ({ session_id, deleted_at, reason }));
  return ok({ deletions, cursor: page.at(-1)?.n ?? afterCursor });
}

function isDeleted(p: ProjectRef, id: SessionId): Result<boolean> {
  const tombstones = readTombstones(p);
  return tombstones.ok ? ok(tombstones.value.some(tombstone => tombstone.session_id === id)) : tombstones;
}

function readEventPage(p: ProjectRef, id: SessionId, opts: ReadEventsOptions): Result<EventPage> {
  const header = findHeader(p, id);
  if (!header.ok) return header;
  const { event_count, started_at } = header.value;
  const { afterSeq, kinds, limit } = opts;
  const events: ArchiveEvent[] = [];
  if (afterSeq < event_count) {
    const scan = scanEvents(p, id, Number(started_at.slice(0, 4)), Number(started_at.slice(5, 7)), event => {
      if (event.seq > afterSeq && (kinds === undefined || kinds.includes(event.kind))) events.push(event);
      return ok(event.seq < event_count && events.length < limit);
    });
    if (!scan.ok) return scan;
  }
  return ok({ events, lastSeq: events.at(-1)?.seq ?? afterSeq });
}

export function readEvents(p: ProjectRef, sessionId: string, opts: EventsInput): Result<EventPage> {
  const id = parseSessionId(sessionId);
  if (!id.ok) return id;
  const options = parseReadEventsOptions(opts);
  if (!options.ok) return options;
  const project = recheckProject(p);
  if (!project.ok) return project;
  const deleted = isDeleted(p, id.value);
  if (!deleted.ok) return deleted;
  return deleted.value ? err('NOT_FOUND') : readEventPage(p, id.value, options.value);
}

export function resolveCitation(p: ProjectRef, citation: string): Result<ArchiveEvent | { deleted: true }> {
  const input = parseCitation(citation);
  if (!input.ok) return input;
  const project = recheckProject(p);
  if (!project.ok) return project;
  const { sessionId, seq } = input.value;
  const deleted = isDeleted(p, sessionId);
  if (!deleted.ok) return deleted;
  if (deleted.value) return ok({ deleted: true });
  const page = readEventPage(p, sessionId, { afterSeq: seq - 1, limit: 1 });
  if (!page.ok && page.error.code !== 'NOT_FOUND' && page.error.code !== 'CONCURRENT_CHANGE') return page;
  const event = page.ok ? page.value.events[0] : undefined;
  if (event !== undefined) return ok(event);
  // The delete may have removed files needed by this read after the first check.
  const latest = isDeleted(p, sessionId);
  if (!latest.ok) return latest;
  if (latest.value) return ok({ deleted: true });
  return page.ok ? err('NOT_FOUND') : page;
}
