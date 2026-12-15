import {
  err, ok, parseCitation, parseCursorOptions, parseReadEventsOptions, parseRecentSessionOptions, parseSessionId,
} from '@internal/contract';
import type {
  ArchiveEvent, EventKind, ProjectRef, ReadEventsOptions, Result, SessionHeader, SessionId, Tombstone,
} from '@internal/contract';
import { recheckProject } from './project.js';
import { findHeader, scanHeaders } from './store/headers.js';
import { scanEvents } from './store/jsonl.js';
import { readPublished } from './store/state.js';
import { readTombstones } from './store/tombstones.js';

type CursorInput = { afterCursor?: number; limit?: number };
type RecentInput = { limit?: number };
type EventsInput = { afterSeq?: number; limit?: number; kinds?: EventKind[] };
type EventPage = { events: ArchiveEvent[]; lastSeq: number };
type Deletion = Omit<Tombstone, 'n'>;

const MAX_STABLE_SCANS = 5;

export function currentCursor(p: ProjectRef): Result<number> {
  const project = recheckProject(p);
  return project.ok ? readPublished(p) : project;
}

type SessionSnapshot = { sessions: SessionHeader[]; published: number };

function readSnapshot(p: ProjectRef, afterScan: () => void): Result<SessionSnapshot> {
  const p1 = readPublished(p);
  if (!p1.ok) return p1;
  const headers = scanHeaders(p);
  if (!headers.ok) return headers;
  afterScan();
  const p2 = readPublished(p);
  if (!p2.ok) return p2;
  if (p1.value !== p2.value) return err('CONCURRENT_CHANGE');

  const tombstones = readTombstones(p);
  if (!tombstones.ok) return tombstones;
  const deleted = new Set(tombstones.value.map(tombstone => tombstone.session_id));
  const sessions = headers.value.filter(header => header.capture_seq <= p1.value && !deleted.has(header.session_id));
  return ok({ sessions, published: p1.value });
}

function stableSessions(p: ProjectRef, afterScan: () => void): Result<SessionSnapshot> {
  for (let scan = 0; scan < MAX_STABLE_SCANS; scan += 1) {
    const project = recheckProject(p);
    if (!project.ok) return project;
    const snapshot = readSnapshot(p, afterScan);
    if (snapshot.ok || snapshot.error.code !== 'CONCURRENT_CHANGE') return snapshot;
  }
  return err('LOCK_BUSY');
}

/** Use the seam only in tests. It does not cross the package entry point. */
export function createSessionReaders(afterScan: () => void = () => undefined) {
  return {
    listSessions(p: ProjectRef, opts: CursorInput): Result<{ sessions: SessionHeader[]; cursor: number }> {
      const options = parseCursorOptions(opts);
      if (!options.ok) return options;
      const snapshot = stableSessions(p, afterScan);
      if (!snapshot.ok) return snapshot;
      const { afterCursor, limit } = options.value;
      const sessions = snapshot.value.sessions.filter(header => header.capture_seq > afterCursor)
        .sort((a, b) => a.capture_seq - b.capture_seq).slice(0, limit);
      return ok({ sessions, cursor: sessions.at(-1)?.capture_seq ?? afterCursor });
    },
    listRecentSessions(p: ProjectRef, opts: RecentInput): Result<{ sessions: SessionHeader[]; upperCursor: number }> {
      const options = parseRecentSessionOptions(opts);
      if (!options.ok) return options;
      const snapshot = stableSessions(p, afterScan);
      if (!snapshot.ok) return snapshot;
      const { sessions, published } = snapshot.value;
      const recent = sessions.toSorted((a, b) => b.capture_seq - a.capture_seq).slice(0, options.value.limit);
      return ok({ sessions: recent, upperCursor: published });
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
