// Invented databases of Goose, OpenCode and Crush: their tables, and a short way to write a session in each form.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseAgentKey } from '@internal/contract';
import type { AgentKey } from '@internal/contract';
import { unwrap } from './archive-project.js';
import { settle } from './foreign-writer.js';

/** The tables and indexes of a Goose database of schema 18. */
export const GOOSE_MESSAGES = `CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT, session_id TEXT NOT NULL REFERENCES sessions(id),
  role TEXT NOT NULL, content_json TEXT NOT NULL, created_timestamp INTEGER NOT NULL,
  timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP, tokens INTEGER, metadata_json TEXT);
CREATE INDEX idx_messages_session ON messages(session_id);
CREATE INDEX idx_messages_timestamp ON messages(timestamp);
CREATE INDEX idx_messages_message_id ON messages(message_id);`;
export const gooseSessionsTable = (more: string): string => `CREATE TABLE sessions (
  id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
  session_type TEXT NOT NULL DEFAULT 'user', working_dir TEXT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  extension_data TEXT DEFAULT '{}', recipe_json TEXT${more});`;
export const GOOSE_SCHEMA = `${gooseSessionsTable(', parent_session_id TEXT')}
CREATE INDEX idx_sessions_updated ON sessions(updated_at DESC);
CREATE INDEX idx_sessions_type ON sessions(session_type);
CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
${GOOSE_MESSAGES}
CREATE INDEX idx_messages_session_created ON messages(session_id, created_timestamp, id);`;

/** The columns of the OpenCode 1.x tables that the reader uses, and some that it does not. */
export const SESSIONS = `CREATE TABLE session (
  id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT, version TEXT, revert TEXT,
  permission TEXT, time_created INTEGER, time_updated INTEGER);`;
export const MESSAGES = 'CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);';
export const PARTS = `CREATE TABLE part (
  id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);`;
export const EVENTS = 'CREATE TABLE event_sequence (aggregate_id text PRIMARY KEY NOT NULL, seq integer NOT NULL, owner_id text);';
export const INDEXES = 'CREATE INDEX message_of ON message(session_id); CREATE INDEX part_of ON part(session_id);';
export const COPIES = 'CREATE TABLE session_v2 (id TEXT PRIMARY KEY);';
export const KV = 'CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT, time_updated INTEGER);';
export const SCHEMA = `${SESSIONS}${MESSAGES}${PARTS}${EVENTS}`;

/** The columns of the 2.x tables that the reader uses, and some that it does not. */
export const SESSIONS_2 = `CREATE TABLE session_v2 (
  id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT, version TEXT, metadata TEXT, revert TEXT,
  fork_session_id TEXT, time_created INTEGER, time_updated INTEGER);`;
export const MESSAGES_2 = `CREATE TABLE session_message (
  id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);`;
export const PARTS_2 = 'CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT);';
export const INDEXES_2 = `CREATE INDEX message_2_of ON session_message(session_id); CREATE INDEX part_2_of ON session_part(session_id);
  CREATE UNIQUE INDEX part_2_at ON session_part(message_id, ordinal);`;
export const TABLES_2 = `${SESSIONS_2}${MESSAGES_2}${PARTS_2}${INDEXES_2}`;

export type Value = string | number | null | Uint8Array;

/** Run a change of a database as another program does: open, write, close. */
export function changeDatabase(file: string, write: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(file);
  try {
    write(db);
  } finally {
    db.close();
  }
  settle(file);
}

export function insertRow(db: DatabaseSync, table: string, row: Record<string, Value>): void {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(...Object.values(row));
}

/** OpenCode raises the number of a session with each saved change. */
export function bumpSession(db: DatabaseSync, session: string): void {
  db.prepare('INSERT INTO event_sequence (aggregate_id, seq) VALUES (?, 0) ON CONFLICT (aggregate_id) DO UPDATE SET seq = seq + 1')
    .run(session);
}

export const DATABASE_FORMS = ['goose', 'opencode-1', 'opencode-2'] as const;
export type DatabaseForm = (typeof DATABASE_FORMS)[number];

export interface Start {
  readonly folder: string;
  /** The start time of the session, ISO 8601. */
  readonly at: string;
  /** The session that this one is a subagent of. */
  readonly parent?: string;
}

export interface InventedDatabase {
  readonly agent: AgentKey;
  readonly file: string;
  /** The variable that points the reader at the database. */
  readonly env: Readonly<Record<string, string>>;
  /** Add a session and give the id that the archive knows it by. */
  add(session: string, start: Start): string;
  /** A prompt of the person. */
  prompt(session: string, words: string): void;
  answer(session: string, words: string): void;
  /** A shell call of the agent with its result. */
  shell(session: string, command: string, output: string): void;
  /** A text that the program wrote itself, which is stored as a note. */
  note(session: string, words: string): void;
  /** A text that the reader leaves out. */
  dropped(session: string, words: string): void;
  /** A new session with a copy of all rows of another one, as a fork of the agent makes it. Gives its id as `add` does. */
  copy(source: string, session: string, start: Start): string;
  /** Change the folder of a session, as a move in the program does. The 2.x line also writes a row for it. */
  move(session: string, folder: string): void;
}

interface Made {
  readonly start: number;
  /** The rows of this session so far, so that each one has a later time. */
  rows: number;
}

/** A database with no session, in `root`. */
export function inventedDatabase(form: DatabaseForm, root: string): InventedDatabase {
  const goose = form === 'goose';
  const file = goose ? join(root, 'data', 'sessions', 'sessions.db') : join(root, 'opencode', 'opencode.db');
  const tables = { goose: GOOSE_SCHEMA, 'opencode-1': SCHEMA, 'opencode-2': `${SCHEMA}${TABLES_2}${KV}` }[form];
  mkdirSync(dirname(file), { recursive: true });
  changeDatabase(file, db => db.exec(`PRAGMA journal_mode = wal; ${tables}`));

  const sessions = new Map<string, Made>();
  let serial = 0;
  const change = (write: (db: DatabaseSync) => void): void => changeDatabase(file, write);
  const nextId = (prefix: string): string => `${prefix}_${String(serial += 1).padStart(4, '0')}`;

  /** The time of the next row of a session, in milliseconds. */
  function later(session: string): number {
    const made = sessions.get(session);
    if (made === undefined) throw new Error('no session');
    made.rows += 1;
    return made.start + made.rows * 1_000;
  }

  const gooseRow = (session: string, role: 'user' | 'assistant', content: readonly object[], hidden = false): void => {
    const at = later(session) / 1_000;
    change(db => insertRow(db, 'messages', {
      message_id: nextId('msg'), session_id: session, role, content_json: JSON.stringify(content), created_timestamp: at,
      metadata_json: JSON.stringify({ userVisible: !hidden, agentVisible: true }),
    }));
  };

  const partRows = (session: string, role: 'user' | 'assistant', parts: readonly object[]): void => {
    const at = later(session);
    const id = nextId('msg');
    change(db => {
      insertRow(db, 'message', {
        id, session_id: session, time_created: at, time_updated: at,
        data: JSON.stringify({ role, time: { created: at, ...(role === 'assistant' ? { completed: at + 1 } : {}) } }),
      });
      for (const part of parts) {
        insertRow(db, 'part', {
          id: nextId('prt'), message_id: id, session_id: session, time_created: at, time_updated: at, data: JSON.stringify(part),
        });
      }
      bumpSession(db, session);
    });
  };

  const messageRow = (session: string, type: string, data: object): void => {
    const at = later(session);
    const seq = serial += 1;
    change(db => {
      insertRow(db, 'session_message', {
        id: `msg_${at.toString(16).padStart(12, '0')}${String(seq).padStart(14, '0')}`, session_id: session, type, seq,
        time_created: at, data: JSON.stringify({ time: { created: at, ...(type === 'assistant' ? { completed: at + 1 } : {}) }, ...data }),
      });
      bumpSession(db, session);
    });
  };

  const textPart = (words: string, more: object = {}): object => ({ type: 'text', text: words, ...more });

  function addSession(session: string, { folder, at, parent }: Start, fork: string | null = null): string {
    const start = Date.parse(at);
    sessions.set(session, { start, rows: 0 });
    if (goose) {
      const time = new Date(start).toISOString().slice(0, 19).replace('T', ' ');
      change(db => insertRow(db, 'sessions', {
        id: session, working_dir: folder, created_at: time, updated_at: time,
        ...(parent === undefined ? {} : { session_type: 'sub_agent', parent_session_id: parent }),
      }));
      return `${session}@${start / 1_000}`;
    }
    const facts = { id: session, directory: folder, time_created: start, time_updated: start, parent_id: parent ?? null };
    change(db => {
      if (form === 'opencode-1') insertRow(db, 'session', { ...facts, version: '1.19.6' });
      else insertRow(db, 'session_v2', { ...facts, version: '2.7.0', fork_session_id: fork });
    });
    return session;
  }

  /** The rows of a copy: the same message ids in Goose, and new ids with the old times in OpenCode. */
  function copyRows(db: DatabaseSync, source: string, session: string): void {
    if (goose) {
      db.prepare(`INSERT INTO messages (message_id, session_id, role, content_json, created_timestamp, metadata_json)
        SELECT message_id, ?, role, content_json, created_timestamp, metadata_json FROM messages WHERE session_id = ? ORDER BY id`)
        .run(session, source);
      return;
    }
    if (form === 'opencode-1') {
      db.prepare(`INSERT INTO message SELECT id || '_copy', ?, time_created, time_updated, data FROM message WHERE session_id = ?`)
        .run(session, source);
      db.prepare(`INSERT INTO part SELECT id || '_copy', message_id || '_copy', ?, time_created, time_updated, data
        FROM part WHERE session_id = ?`).run(session, source);
    } else {
      db.prepare(`INSERT INTO session_message SELECT id || 'c', ?, type, seq, time_created, data
        FROM session_message WHERE session_id = ?`).run(session, source);
    }
    bumpSession(db, session);
  }

  return {
    agent: unwrap(parseAgentKey(goose ? 'goose' : 'opencode')),
    file,
    env: goose ? { GOOSE_PATH_ROOT: root } : { XDG_DATA_HOME: root },
    add: (session, start) => addSession(session, start),
    prompt(session, words) {
      if (goose) gooseRow(session, 'user', [textPart(words)]);
      else if (form === 'opencode-1') partRows(session, 'user', [textPart(words)]);
      else messageRow(session, 'user', { text: words });
    },
    answer(session, words) {
      if (goose) gooseRow(session, 'assistant', [textPart(words)]);
      else if (form === 'opencode-1') partRows(session, 'assistant', [textPart(words)]);
      else messageRow(session, 'assistant', { content: [textPart(words)] });
    },
    shell(session, command, output) {
      const call = nextId('call');
      if (goose) {
        gooseRow(session, 'assistant', [
          { type: 'toolRequest', id: call, toolCall: { status: 'success', value: { name: 'shell', arguments: { command } } } },
        ]);
        gooseRow(session, 'user', [{
          type: 'toolResponse', id: call,
          toolResult: { status: 'success', value: { content: [textPart(output)], isError: false } },
        }]);
      } else if (form === 'opencode-1') {
        partRows(session, 'assistant', [
          { type: 'tool', callID: call, tool: 'bash', state: { status: 'completed', input: { command }, output } },
        ]);
      } else {
        messageRow(session, 'assistant', {
          content: [{
            type: 'tool', id: call, name: 'shell', time: { created: 1, completed: 2 },
            state: { status: 'completed', input: { command }, content: [textPart(output)] },
          }],
        });
      }
    },
    note(session, words) {
      if (goose) gooseRow(session, 'user', [textPart(words)], true);
      else if (form === 'opencode-1') {
        partRows(session, 'user', [textPart(words, { synthetic: true, metadata: { compaction_continue: true } })]);
      } else messageRow(session, 'synthetic', { text: words, metadata: { source: 'goal' } });
    },
    dropped(session, words) {
      if (goose) {
        gooseRow(session, 'user', [textPart(`Subagent 20261229_9 completed: ${words}`)], true);
      } else if (form === 'opencode-1') {
        const file = { type: 'file', mime: 'text/plain', filename: 'a.ts', url: 'file:///invented/a.ts' };
        partRows(session, 'user', [textPart(words, { synthetic: true }), file]);
      } else {
        messageRow(session, 'synthetic', { text: words });
      }
    },
    copy(source, session, start) {
      const id = addSession(session, start, form === 'opencode-2' ? source : null);
      change(db => copyRows(db, source, session));
      return id;
    },
    move(session, folder) {
      if (form === 'opencode-2') {
        let from: unknown;
        change(db => { from = db.prepare('SELECT directory FROM session_v2 WHERE id = ?').get(session)?.['directory']; });
        messageRow(session, 'location-switched', { location: { directory: folder }, previous: { location: { directory: from } } });
      }
      const at = later(session);
      change(db => {
        if (goose) {
          db.prepare('UPDATE sessions SET working_dir = ?, updated_at = ? WHERE id = ?')
            .run(folder, new Date(at).toISOString().slice(0, 19).replace('T', ' '), session);
          return;
        }
        const sessionTable = form === 'opencode-1' ? 'session' : 'session_v2';
        db.prepare(`UPDATE ${sessionTable} SET directory = ?, time_updated = ? WHERE id = ?`).run(folder, at, session);
        bumpSession(db, session);
      });
    },
  };
}

/** The tables and indexes of a Crush database after all its changes, also the tables that the reader never reads. */
export const CRUSH_SCHEMA = `CREATE TABLE sessions (
  id TEXT PRIMARY KEY, parent_session_id TEXT, title TEXT NOT NULL DEFAULT '',
  message_count INTEGER NOT NULL DEFAULT 0, prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0.0,
  updated_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
  summary_message_id TEXT, todos TEXT, channel TEXT,
  summary_cut_message_id TEXT, prev_summary_message_id TEXT, prev_summary_cut_message_id TEXT);
CREATE TABLE messages (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL, parts TEXT NOT NULL DEFAULT '[]', model TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER,
  provider TEXT, is_summary_message INTEGER DEFAULT 0 NOT NULL, model_name TEXT);
CREATE TABLE files (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, path TEXT NOT NULL, content TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0, created_at INTEGER, updated_at INTEGER, UNIQUE(path, session_id, version));
CREATE TABLE read_files (session_id TEXT, path TEXT, read_at INTEGER, PRIMARY KEY (path, session_id));
CREATE TABLE compaction_ledger (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
  text TEXT NOT NULL, relevance INTEGER, sources TEXT DEFAULT '[]', retires TEXT DEFAULT '[]', created_at INTEGER);
CREATE INDEX idx_messages_session_id ON messages(session_id);
CREATE INDEX idx_messages_created_at ON messages(created_at);
CREATE INDEX idx_sessions_created_at ON sessions(created_at);`;

export const crushText = (words: string, more: object = {}): object => ({ type: 'text', data: { text: words, ...more } });
export const crushCall = (id: string, name: string, input: object | string, more: object = {}): object => ({
  type: 'tool_call',
  data: { id, name, input: typeof input === 'string' ? input : JSON.stringify(input), finished: true, ...more },
});
export const crushResult = (id: string, content: string, more: object = {}): object =>
  ({ type: 'tool_result', data: { tool_call_id: id, name: 'tool', content, is_error: false, ...more } });
export const crushFinish = (reason = 'end_turn', more: object = {}): object =>
  ({ type: 'finish', data: { reason, time: 0, ...more } });

export interface CrushMessage {
  readonly id?: string;
  /** The stored seconds. Without one, each row is one second after the row before it. */
  readonly at?: number;
  readonly updated?: number;
  readonly summary?: boolean;
}

export interface InventedCrush {
  readonly file: string;
  /** A session with `created_at` of `at`, in seconds. */
  session(id: string, at: number, parent?: string): void;
  /** A row with these parts, and its id. */
  message(session: string, role: 'user' | 'assistant' | 'tool', parts: readonly object[] | string, more?: CrushMessage): string;
  change(write: (db: DatabaseSync) => void): void;
}

/** A database with no session, `<data folder>/crush.db`, in write-ahead log mode as Crush makes it. */
export function inventedCrush(folder: string, schema: string = CRUSH_SCHEMA, journal: 'wal' | 'delete' = 'wal'): InventedCrush {
  const file = join(folder, 'crush.db');
  mkdirSync(folder, { recursive: true });
  const change = (write: (db: DatabaseSync) => void): void => changeDatabase(file, write);
  change(db => db.exec(`PRAGMA journal_mode = ${journal}; ${schema}`));
  const starts = new Map<string, number>();
  let serial = 0;
  return {
    file,
    change,
    session(id, at, parent) {
      starts.set(id, at);
      change(db => insertRow(db, 'sessions', {
        id, created_at: at, updated_at: at, ...(parent === undefined ? {} : { parent_session_id: parent }),
      }));
    },
    message(session, role, parts, { id, at, updated, summary } = {}) {
      serial += 1;
      const made = id ?? `msg-${session}-${String(serial).padStart(4, '0')}`;
      const time = at ?? (starts.get(session) ?? 0) + serial;
      change(db => insertRow(db, 'messages', {
        id: made, session_id: session, role, parts: typeof parts === 'string' ? parts : JSON.stringify(parts),
        created_at: time, updated_at: updated ?? time, ...(summary === true ? { is_summary_message: 1 } : {}),
      }));
      return made;
    },
  };
}

/** The project list of Crush, `<global data folder>/projects.json`, and its path. A text is written as it is. */
export function crushList(
  globalFolder: string, projects: readonly { readonly path: string; readonly data_dir: string }[] | string,
): string {
  const file = join(globalFolder, 'projects.json');
  mkdirSync(globalFolder, { recursive: true });
  const listed = typeof projects === 'string' ? projects : JSON.stringify({
    projects: projects.map(one => ({ ...one, last_accessed: '2026-12-29T09:00:00.000000Z' })),
  });
  writeFileSync(file, listed, { mode: 0o600 });
  return file;
}
