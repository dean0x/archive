import { err, ok } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, Result, SessionHeader } from '@internal/contract';
import type { Deadline } from '../deadline.js';
import { readTail, scanEventsFile } from '../store/jsonl.js';
import { pathsForHeader } from '../store/paths.js';
import { readTombstones } from '../store/tombstones.js';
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

function commitRows(db: Database, statements: Statements, header: SessionHeader, rows: readonly ArchiveEvent[]): Result<void> {
  const first = rows[0]?.seq;
  const last = rows.at(-1)?.seq;
  if (first === undefined || last === undefined) return ok(undefined);
  return db.transaction('write', () => {
    for (const event of rows) {
      const added = statements.insert.run(
        header.session_id, event.seq, event.ts, event.kind, event.agent, event.tool, event.head, event.source_uid, event.text,
      );
      if (!added.ok) return added;
    }
    const indexed = statements.text.run(header.session_id, first, last);
    if (!indexed.ok) return indexed;
    const marked = statements.session.run(header.session_id, last, header.started_at, header.git_branch);
    return marked.ok ? ok(undefined) : marked;
  });
}

/**
 * Write the events of one session, in order, from the first seq above `after`. Each commit holds at most 1,000
 * rows, moves the watermark of the session and keeps the full text table in step. With a deadline, the sink checks it
 * after each full transaction.
 */
export function eventSink(db: Database, header: SessionHeader, after: number, deadline?: Deadline): Result<EventSink> {
  const statements = prepareStatements(db);
  if (!statements.ok) return statements;
  let rows: ArchiveEvent[] = [];
  let indexed = after;
  let stopped = false;
  const commit = (): Result<void> => {
    const last = rows.at(-1)?.seq;
    const done = commitRows(db, statements.value, header, rows);
    if (!done.ok) return done;
    indexed = last ?? indexed;
    rows = [];
    return ok(undefined);
  };
  return ok({
    add: event => {
      if (stopped) return ok(false);
      rows.push(event);
      if (rows.length < MAX_TX_ROWS) return ok(true);
      const done = commit();
      if (!done.ok) return done;
      if (deadline === undefined) return ok(true);
      const expired = deadline.expired();
      if (!expired.ok) return expired;
      stopped = expired.value;
      return ok(!stopped);
    },
    finish: () => {
      const done = commit();
      return done.ok ? ok({ indexed, stopped: stopped && indexed < header.event_count }) : done;
    },
  });
}

function watermark(db: Database, sessionId: string): Result<number> {
  const statement = db.prepare('SELECT indexed_seq FROM sessions WHERE session_id = ?');
  if (!statement.ok) return statement;
  const row = statement.value.get(sessionId);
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

function indexRange(p: ProjectRef, db: Database, header: SessionHeader, deadline: Deadline): Result<IndexStep> {
  const mark = watermark(db, header.session_id);
  if (!mark.ok) return mark;
  // An index ahead of the record belongs to another record: only a new generation fixes it.
  if (mark.value > header.event_count) return ok({ complete: false, rebuild: true });
  if (mark.value === header.event_count) return ok({ complete: true });
  const sink = eventSink(db, header, mark.value, deadline);
  if (!sink.ok) return sink;
  const fed = feedEvents(p, header, mark.value, sink.value);
  // A session whose events file is gone has nothing to index. Repair reports the session as damaged.
  if (!fed.ok) return fed.error.code === 'NOT_FOUND' ? ok({ complete: true }) : fed;
  const done = sink.value.finish();
  return done.ok ? ok({ complete: !done.value.stopped }) : done;
}

function hasRows(db: Database, sessionId: string): Result<boolean> {
  const statement = db.prepare(
    'SELECT EXISTS (SELECT 1 FROM sessions WHERE session_id = ?) OR EXISTS (SELECT 1 FROM events WHERE session_id = ?) AS found',
  );
  if (!statement.ok) return statement;
  const row = statement.value.get(sessionId, sessionId);
  return row.ok ? ok(row.value?.['found'] === 1) : row;
}

function countRows(db: Database, sessionId: string): Result<number> {
  const statement = db.prepare('SELECT count(*) AS n FROM events WHERE session_id = ?');
  if (!statement.ok) return statement;
  const row = statement.value.get(sessionId);
  if (!row.ok) return row;
  const count = row.value?.['n'];
  return typeof count === 'number' ? ok(count) : err('IO_ERROR');
}

/**
 * Delete the rows of one session in the current generation (retention). Each batch of at most 1,000 rows leaves the
 * full text table by the FTS5 `delete` command with its stored text, then the content row goes, with secure delete on,
 * so the freed pages hold no text. The secure-delete option of the full text table removes the words of each batch from
 * the index segments in the same transaction. A batch that fails rolls back with its rows, so the next run deletes
 * it again. The deadline is checked between batches.
 */
export function deleteSessionRows(db: Database, sessionId: string, deadline: Deadline): Result<{ readonly complete: boolean }> {
  const secure = db.exec('PRAGMA secure_delete = ON');
  if (!secure.ok) return secure;
  const total = countRows(db, sessionId);
  if (!total.ok) return total;
  const select = db.prepare('SELECT id, text FROM events WHERE session_id = ? ORDER BY id LIMIT ?');
  if (!select.ok) return select;
  const drop = db.prepare("INSERT INTO events_fts (events_fts, rowid, text) VALUES ('delete', ?, ?)");
  if (!drop.ok) return drop;
  const remove = db.prepare('DELETE FROM events WHERE id = ?');
  if (!remove.ok) return remove;
  // The row count bounds the rounds.
  const rounds = Math.ceil(total.value / MAX_TX_ROWS);
  for (let round = 0; round < rounds; round += 1) {
    const rows = select.value.all(sessionId, MAX_TX_ROWS);
    if (!rows.ok) return rows;
    const done = db.transaction('write', () => {
      for (const row of rows.value) {
        const dropped = drop.value.run(row['id'] ?? null, row['text'] ?? null);
        if (!dropped.ok) return dropped;
        const removed = remove.value.run(row['id'] ?? null);
        if (!removed.ok) return removed;
      }
      return ok(undefined);
    });
    if (!done.ok) return done;
    if (round + 1 === rounds) break;
    const expired = deadline.expired();
    if (!expired.ok) return expired;
    if (expired.value) return ok({ complete: false });
  }
  const session = db.prepare('DELETE FROM sessions WHERE session_id = ?');
  if (!session.ok) return session;
  const gone = db.transaction('write', () => session.value.run(sessionId));
  return gone.ok ? ok({ complete: true }) : gone;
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

function removeRows(db: Database, state: SchemaState, ids: readonly string[], retained: ReadonlySet<string>, deadline: Deadline): Result<IndexStep> {
  if (state === 'empty') return ok({ complete: true });
  // An index of another schema version is replaced as a whole, with no row of a tombstoned session in the new one.
  if (state === 'stale') return ok({ complete: true, rebuild: true });
  let rebuild = false;
  for (const id of ids) {
    const found = hasRows(db, id);
    if (!found.ok) return found;
    if (!found.value) continue;
    // A forgotten session leaves no word in any generation: only a new generation gives that.
    if (!retained.has(id)) {
      rebuild = true;
      continue;
    }
    const gone = deleteSessionRows(db, id, deadline);
    if (!gone.ok) return gone;
    if (!gone.value.complete) return ok(rebuild ? { complete: false, rebuild } : { complete: false });
  }
  return ok(rebuild ? { complete: true, rebuild } : { complete: true });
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
  return {
    indexSession: (p, header, deadline) => {
      if (header.event_count === 0) return ok({ complete: true });
      const opened = openCurrentIndex(p, { create: true, ...wait });
      return withIndex(opened, (db, state) => (
        state === 'current' ? indexRange(p, db, header, deadline) : ok({ complete: false, rebuild: true })
      ));
    },
    removeSessions: (p, sessionIds, deadline) => {
      if (sessionIds.length === 0) return ok({ complete: true });
      const tombstones = readTombstones(p);
      if (!tombstones.ok) return tombstones;
      const retained = new Set<string>(tombstones.value.filter(item => item.reason === 'retention').map(item => item.session_id));
      const opened = openCurrentIndex(p, { create: false, ...wait });
      if (!opened.ok && opened.error.code === 'NOT_FOUND') return ok({ complete: true });
      return withIndex(opened, (db, state) => removeRows(db, state, sessionIds, retained, deadline));
    },
  };
}
