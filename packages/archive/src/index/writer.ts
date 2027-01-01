import { err, ok } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, Result, SessionHeader } from '@internal/contract';
import type { Deadline } from '../deadline.js';
import { readTail, scanEventsFile } from '../store/jsonl.js';
import { pathsForHeader } from '../store/paths.js';
import type { IndexStep, Indexer } from '../store/writer.js';
import { openCurrentIndex } from './db.js';
import type { CurrentIndex, Database, Statement } from './db.js';
import type { SchemaState } from './schema.js';

/** A transaction holds at most this many rows (contract 5.4). */
export const MAX_TX_ROWS = 1_000;

const INSERT_EVENT = `INSERT INTO events (session_id, seq, ts, kind, agent, tool, head, source_uid, text)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const INSERT_TEXT = 'INSERT INTO events_fts (rowid, text) SELECT id, text FROM events WHERE session_id = ? AND seq BETWEEN ? AND ?';
const UPSERT_SESSION = `INSERT INTO sessions (session_id, indexed_seq, started_at, git_branch) VALUES (?, ?, ?, ?)
  ON CONFLICT (session_id) DO UPDATE SET indexed_seq = excluded.indexed_seq`;

export interface EventSink {
  /** Queue one event. A full transaction commits at once. False means the deadline ended the run: add no more. */
  add(event: ArchiveEvent): Result<boolean>;
  /** Commit the queued rows. `indexed` is the watermark of the session after the commit. */
  finish(): Result<{ readonly indexed: number; readonly stopped: boolean }>;
}

interface Statements {
  readonly insert: Statement;
  readonly text: Statement;
  readonly session: Statement;
}

function prepareStatements(db: Database): Result<Statements> {
  const insert = db.prepare(INSERT_EVENT);
  if (!insert.ok) return insert;
  const text = db.prepare(INSERT_TEXT);
  if (!text.ok) return text;
  const session = db.prepare(UPSERT_SESSION);
  return session.ok ? ok({ insert: insert.value, text: text.value, session: session.value }) : session;
}

/** The rows of one session that wait for the next commit, in seq order. */
interface Part {
  readonly header: SessionHeader;
  readonly rows: ArchiveEvent[];
}

function commitRows(db: Database, statements: Statements, parts: readonly Part[]): Result<void> {
  if (parts.length === 0) return ok(undefined);
  return db.transaction('write', () => {
    for (const { header, rows } of parts) {
      for (const event of rows) {
        const added = statements.insert.run(
          header.session_id, event.seq, event.ts, event.kind, event.agent, event.tool, event.head, event.source_uid,
          event.text,
        );
        if (!added.ok) return added;
      }
      // A part has at least one row.
      const last = rows.at(-1)?.seq ?? 0;
      const indexed = statements.text.run(header.session_id, rows[0]?.seq ?? 0, last);
      if (!indexed.ok) return indexed;
      const marked = statements.session.run(header.session_id, last, header.started_at, header.git_branch);
      if (!marked.ok) return marked;
    }
    return ok(undefined);
  });
}

/**
 * The rows of one or more sessions on their way into the index. Each commit holds at most 1,000 rows, moves the
 * watermark of each session in it and keeps the full text table in step. With a deadline, the queue checks it after
 * each full transaction, and takes no row after it.
 */
function rowQueue(db: Database, deadline?: Deadline) {
  const statements = prepareStatements(db);
  if (!statements.ok) return statements;
  let parts: Part[] = [];
  let count = 0;
  let stopped = false;
  let broken = false;
  const commit = (): Result<void> => {
    const done = commitRows(db, statements.value, parts);
    broken = !done.ok;
    if (!done.ok) return done;
    parts = [];
    count = 0;
    return ok(undefined);
  };
  const add = (header: SessionHeader, event: ArchiveEvent): Result<boolean> => {
    let part = parts.at(-1);
    if (part?.header !== header) parts.push(part = { header, rows: [] });
    part.rows.push(event);
    count += 1;
    if (count < MAX_TX_ROWS) return ok(true);
    const done = commit();
    if (!done.ok) return done;
    if (deadline === undefined) return ok(true);
    const expired = deadline.expired();
    broken = !expired.ok;
    if (!expired.ok) return expired;
    stopped = expired.value;
    return ok(!stopped);
  };
  // `broken` is true after a commit or a clock reading failed: the fault is not one of the events that came in.
  return ok({ add, commit, stopped: () => stopped, broken: () => broken });
}

type RowQueue = Extract<ReturnType<typeof rowQueue>, { readonly ok: true }>['value'];

/** The sink of one session on a queue. `short` is true if the deadline left rows of the session out. */
function queueSink(queue: RowQueue, header: SessionHeader, after: number) {
  let last = after;
  const short = (): boolean => queue.stopped() && last < header.event_count;
  const sink: EventSink = {
    add: event => {
      if (queue.stopped()) return ok(false);
      last = event.seq;
      return queue.add(header, event);
    },
    finish: () => {
      const done = queue.commit();
      return done.ok ? ok({ indexed: last, stopped: short() }) : done;
    },
  };
  return { ...sink, short };
}

/** Write the events of one session, in order, from the first seq above `after`. */
export function eventSink(db: Database, header: SessionHeader, after: number, deadline?: Deadline): Result<EventSink> {
  const queue = rowQueue(db, deadline);
  return queue.ok ? ok(queueSink(queue.value, header, after)) : queue;
}

function watermark(statement: Statement, sessionId: string): Result<number> {
  const row = statement.get(sessionId);
  if (!row.ok) return row;
  if (row.value === undefined) return ok(0);
  const mark = row.value['indexed_seq'];
  return typeof mark === 'number' && Number.isSafeInteger(mark) && mark >= 0 ? ok(mark) : err('IO_ERROR');
}

/**
 * Feed the events above `after` up to `event_count` from the record. A small gap reads the end of the file. A large
 * gap scans from the start, because no offset says where a seq begins.
 */
export function feedEvents(p: ProjectRef, header: SessionHeader, after: number, sink: EventSink): Result<void> {
  const paths = pathsForHeader(header);
  if (!paths.ok) return paths;
  if (header.event_count - after <= MAX_TX_ROWS) {
    const tail = readTail(p, paths.value.events, after);
    if (!tail.ok) return tail;
    for (const event of tail.value.events) {
      if (event.seq > header.event_count) break;
      const added = sink.add(event);
      if (!added.ok) return added;
      if (!added.value) break;
    }
    return ok(undefined);
  }
  return scanEventsFile(p, paths.value.events, event => {
    if (event.seq <= after) return ok(true);
    if (event.seq > header.event_count) return ok(false);
    return sink.add(event);
  });
}

interface Behind {
  readonly header: SessionHeader;
  /** The watermark, below `event_count`. */
  readonly after: number;
}

/** The sessions with events above their watermark, in order. `undefined` if the index is ahead of one of them. */
function sessionsBehind(db: Database, headers: readonly SessionHeader[]): Result<readonly Behind[] | undefined> {
  const statement = db.prepare('SELECT indexed_seq FROM sessions WHERE session_id = ?');
  if (!statement.ok) return statement;
  const behind: Behind[] = [];
  for (const header of headers) {
    const mark = watermark(statement.value, header.session_id);
    if (!mark.ok) return mark;
    // An index ahead of the record belongs to another record: only a new generation fixes it.
    if (mark.value > header.event_count) return ok(undefined);
    if (mark.value < header.event_count) behind.push({ header, after: mark.value });
  }
  return ok(behind);
}

/**
 * Find all sessions that are behind before any row is written, then feed only them. The deadline is tested only after
 * each full transaction, so a call with a session behind writes at least one, also after the deadline: the hold can go
 * over its limit by that transaction and the reads for it. An events file that can not be read does not hold back the
 * other sessions: its code is the answer after the last commit, the first one if there are more. A fault of the index
 * ends the call at once.
 */
function indexRanges(p: ProjectRef, db: Database, headers: readonly SessionHeader[], deadline: Deadline): Result<IndexStep> {
  const behind = sessionsBehind(db, headers);
  if (!behind.ok) return behind;
  if (behind.value === undefined) return ok({ complete: false, rebuild: true });
  const queue = rowQueue(db, deadline);
  if (!queue.ok) return queue;
  let complete = true;
  let unread: Result<IndexStep> | undefined;
  for (const { header, after } of behind.value) {
    if (queue.value.stopped()) {
      complete = false;
      break;
    }
    const sink = queueSink(queue.value, header, after);
    const fed = feedEvents(p, header, after, sink);
    if (!fed.ok) {
      if (queue.value.broken()) return fed;
      // A session whose events file is gone has nothing to index. Repair reports the session as damaged.
      if (fed.error.code !== 'NOT_FOUND') unread ??= fed;
    }
    complete &&= !sink.short();
  }
  const done = queue.value.commit();
  if (!done.ok) return done;
  return unread ?? ok({ complete });
}

function hasRows(db: Database, sessionId: string): Result<boolean> {
  const statement = db.prepare(
    'SELECT EXISTS (SELECT 1 FROM sessions WHERE session_id = ?) OR EXISTS (SELECT 1 FROM events WHERE session_id = ?) AS found',
  );
  if (!statement.ok) return statement;
  const row = statement.value.get(sessionId, sessionId);
  return row.ok ? ok(row.value?.['found'] === 1) : row;
}

function withIndex<T>(opened: Result<CurrentIndex>, use: (db: Database, state: SchemaState) => Result<T>): Result<T> {
  if (!opened.ok) return opened;
  const { db, state } = opened.value;
  let result: Result<T>;
  try {
    result = use(db, state);
  } catch {
    result = err('INTERNAL');
  }
  const closed = db.close();
  return result.ok && !closed.ok ? closed : result;
}

/**
 * A tombstoned session (forget or retention) leaves no byte in any generation, so its rows are never deleted in place:
 * SQLite keeps old copies of moved cells in the free space of live pages, and no pragma clears them. Only a new
 * generation, built from the record, gives that. An index of another schema version is replaced as a whole too.
 */
function removeRows(db: Database, state: SchemaState, ids: readonly string[]): Result<IndexStep> {
  if (state === 'empty') return ok({ complete: true });
  if (state === 'stale') return ok({ complete: true, rebuild: true });
  for (const id of ids) {
    const found = hasRows(db, id);
    if (!found.ok) return found;
    if (found.value) return ok({ complete: true, rebuild: true });
  }
  return ok({ complete: true });
}

export interface IndexerOptions {
  /** The busy timeout of a write, in milliseconds. */
  readonly waitMs?: number;
}

/**
 * The index of contract 5.4 as an `Indexer`. Only a worker under the main lock calls it. It opens the current
 * generation for each call and closes it again, so no connection lives across calls.
 */
export function createIndexer(options: IndexerOptions = {}): Indexer {
  const wait = options.waitMs === undefined ? {} : { waitMs: options.waitMs };
  const indexSessions = (p: ProjectRef, headers: readonly SessionHeader[], deadline: Deadline): Result<IndexStep> => {
    const stored = headers.filter(header => header.event_count > 0);
    if (stored.length === 0) return ok({ complete: true });
    const opened = openCurrentIndex(p, { create: true, ...wait });
    return withIndex(opened, (db, state) => (
      state === 'current' ? indexRanges(p, db, stored, deadline) : ok({ complete: false, rebuild: true })
    ));
  };
  return {
    indexSessions,
    removeSessions: (p, sessionIds) => {
      if (sessionIds.length === 0) return ok({ complete: true });
      const opened = openCurrentIndex(p, { create: false, ...wait });
      if (!opened.ok && opened.error.code === 'NOT_FOUND') return ok({ complete: true });
      return withIndex(opened, (db, state) => removeRows(db, state, sessionIds));
    },
  };
}
