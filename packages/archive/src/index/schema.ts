import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import type { Database } from './db.js';

/** A change of the tables or options below raises this number. An index of another version is replaced, never changed. */
export const SCHEMA_VERSION = 2;

export type SchemaState = 'empty' | 'current' | 'stale';

const VERSION_KEY = 'schema_version';

// The full text table reads its text from `events` (external content). A row leaves it only through the FTS5
// `delete` command with the stored text, so the writer keeps both tables in step inside one transaction. The
// `secure-delete` option makes that command remove the words of the row from the index segments at once, in the same
// transaction (SQLite 3.42.0 or later). No path deletes rows in place: a removed session leaves through a new
// generation, because old copies of moved rows stay in the free space of live pages. The option stays, so the
// schema version does not change.
const STATEMENTS: readonly string[] = [
  'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID',
  `CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY, indexed_seq INTEGER NOT NULL, started_at TEXT NOT NULL, git_branch TEXT
  ) WITHOUT ROWID`,
  `CREATE TABLE events (
    id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, ts TEXT NOT NULL, kind TEXT NOT NULL,
    agent TEXT NOT NULL, tool TEXT, head TEXT, source_uid TEXT NOT NULL, text TEXT NOT NULL
  )`,
  'CREATE UNIQUE INDEX events_session_seq ON events (session_id, seq)',
  'CREATE INDEX events_source_uid ON events (source_uid)',
  `CREATE VIRTUAL TABLE events_fts USING fts5(
    text, content = 'events', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2'
  )`,
  "INSERT INTO events_fts (events_fts, rank) VALUES ('secure-delete', 1)",
];

/** Create the tables in an empty database, in one transaction. */
export function initSchema(db: Database): Result<void> {
  return db.transaction('write', () => {
    for (const statement of STATEMENTS) {
      const made = db.exec(statement);
      if (!made.ok) return made;
    }
    const version = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
    if (!version.ok) return version;
    const written = version.value.run(VERSION_KEY, String(SCHEMA_VERSION));
    return written.ok ? ok(undefined) : written;
  });
}

function scalar(db: Database, sql: string, ...params: string[]): Result<unknown> {
  const statement = db.prepare(sql);
  if (!statement.ok) return statement;
  const row = statement.value.get(...params);
  return row.ok ? ok(row.value === undefined ? undefined : Object.values(row.value)[0]) : row;
}

/**
 * Say what an open database holds. An empty database has no table. A database with tables but no version row of this
 * tool is another tool's file: it gives `UNTRUSTED_FILE` and nothing may write into it.
 */
export function inspectSchema(db: Database): Result<SchemaState> {
  const objects = scalar(db, 'SELECT count(*) FROM sqlite_schema');
  if (!objects.ok) return objects;
  if (objects.value === 0) return ok('empty');
  const meta = scalar(db, "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name = 'meta'");
  if (!meta.ok) return meta;
  if (meta.value !== 1) return err('UNTRUSTED_FILE');
  const version = scalar(db, 'SELECT value FROM meta WHERE key = ?', VERSION_KEY);
  if (!version.ok) return version;
  if (typeof version.value !== 'string') return err('UNTRUSTED_FILE');
  return ok(version.value === String(SCHEMA_VERSION) ? 'current' : 'stale');
}
