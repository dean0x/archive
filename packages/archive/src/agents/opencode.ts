import { err, ok, parseAgentKey, parseJson } from '@internal/contract';
import type { AgentKey, Result } from '@internal/contract';
import { MAX_ID_CHARS, guardedSql, listSessions, readDatabasePage, readableJson } from './database.js';
import type { DatabasePage, PageQuery, SessionList, SqlRow, SqlValue, TableSet } from './database.js';
import type { FormRead, FormSession, FormSource } from './form.js';
import { millisOf, openRowsV1 } from './opencode-v1.js';
import type { Query, Revert } from './opencode-v1.js';
import { textOf } from './rows.js';
import { fieldsOf } from './tools.js';

/**
 * The reader of the OpenCode database. One file holds the tables of the 1.x line, and after an update also those of the
 * 2.x line: the program copies each session there and keeps the old rows. This reader gives the sessions of the 1.x
 * tables, and looks up in the 2.x tables which of them were deleted there.
 */

/** The version of this reader. A change of the rows that it gives needs a new one. */
export const OPENCODE_READER = '1';
/** What a round counts for one saved change of a session. */
const CHANGE_BYTES = 1024;
/** The key of the state of the copy to the 2.x tables. */
const COPY_STATE = 'migration.v1-v2';
/** The run command denies exactly these on each new session of its own. */
const RUN_DENIALS: readonly string[] = ['question', 'plan_enter', 'plan_exit'];

/** Each set can be there alone: a late 1.x file holds some of the 2.x tables and not the others. */
const SETS: readonly TableSet[] = [
  {
    session: ['id', 'parent_id', 'directory', 'version', 'revert', 'permission', 'time_created', 'time_updated'],
    message: ['id', 'session_id', 'time_created', 'time_updated', 'data'],
    part: ['id', 'message_id', 'session_id', 'time_created', 'time_updated', 'data'],
  },
  { event_sequence: ['aggregate_id', 'seq'] },
  { session_v2: ['id'] },
  { kv: ['key', 'value', 'time_updated'] },
];

const text = (column: string, as: string): string => guardedSql(column, as, 'text');

/**
 * True in SQL for a session `s` that was deleted after the copy: the copy is complete, the 2.x table has no row of it,
 * and it did not start after the copy. A state or a time that can not be read counts as such.
 */
function goneSql(tables: ReadonlySet<string>): string {
  if (!tables.has('kv')) return '0';
  const value = readableJson('k.value');
  return `EXISTS (SELECT 1 FROM kv k WHERE k.key = '${COPY_STATE}' ` +
    `AND CASE WHEN (${value}) IS NULL THEN 1 ELSE json_extract(k.value, '$.phase') IS 'completed' END ` +
    "AND (typeof(k.time_updated) NOT IN ('integer', 'real') OR typeof(s.time_created) <> 'integer' " +
    'OR s.time_created <= k.time_updated))' +
    (tables.has('session_v2') ? ' AND NOT EXISTS (SELECT 1 FROM session_v2 v WHERE v.id = s.id)' : '');
}

// The ids of the sessions fall with time, so the newest come first.
const listSql = (tables: ReadonlySet<string>): string =>
  `SELECT ${text('s.id', 'id')}, s.time_updated AS updated, ` +
  '(SELECT e.seq FROM event_sequence e WHERE e.aggregate_id = s.id) AS seq, ' +
  `${goneSql(tables)} AS gone FROM session s WHERE s.id > ? ORDER BY s.id`;
const sessionSql = (tables: ReadonlySet<string>): string =>
  `SELECT ${text('s.directory', 'cwd')}, ${text('s.version', 'version')}, s.time_created AS created, ` +
  `s.parent_id IS NULL AS no_parent, ${text('s.parent_id', 'parent')}, s.permission IS NULL AS no_permission, ` +
  `${guardedSql('s.permission', 'permission', 'json')}, ${goneSql(tables)} AS gone FROM session s WHERE s.id = ?`;
const revertSql = (tables: ReadonlySet<string>): string =>
  `SELECT ${guardedSql('s.revert', 'revert', 'json')}, ${goneSql(tables)} AS gone FROM session s WHERE s.id = ?`;
/** True if a message of the session is from before its start. It reads no part. */
const COPIED_SQL = 'SELECT EXISTS (SELECT 1 FROM message m WHERE m.session_id = ? ' +
  `AND json_extract(${readableJson('m.data')}, '$.time.created') < ?) AS found`;

/** One page of the database. A database with no session table of either line is not one of OpenCode. */
function page(path: string, query: (tables: ReadonlySet<string>) => PageQuery): Result<DatabasePage> {
  const read = readDatabasePage(path, SETS,
    tables => (tables.has('session') && tables.has('event_sequence') ? query(tables) : undefined));
  if (!read.ok) return read;
  const { tables } = read.value;
  return tables.has(tables.has('session') ? 'event_sequence' : 'session_v2') ? read : err('BAD_INPUT');
}

export interface OpencodeEntry {
  readonly id: string;
  /** Changes with each saved change of the session. Compare it as "not equal": a copy can set a lower number. */
  readonly signal: string;
  /** The measure of the session for the limit of a round. */
  readonly bytes: number;
  readonly changedMs: number;
}

function entryOf({ id, updated, seq, gone }: SqlRow): OpencodeEntry | null | undefined {
  if (gone === 1n) return null;
  if (typeof id !== 'string' || id === '' || id.length > MAX_ID_CHARS) return undefined;
  // An import writes no number.
  const changes = typeof seq === 'bigint' && seq >= 0n ? seq : undefined;
  return {
    id,
    signal: JSON.stringify([changes === undefined ? null : String(changes), String(updated)]),
    // The number counts from 0 the saved changes of the session, and each write of a message or a part is one.
    bytes: Number((changes ?? 0n) + 1n) * CHANGE_BYTES,
    changedMs: millisOf(updated) ?? 0,
  };
}

/** The newest sessions of the database, at most `most`. It asks no message and no part. */
export function listOpencodeSessions(path: string, most: number): Result<SessionList<OpencodeEntry>> {
  return listSessions(most, {
    first: '',
    page: after => page(path, tables => ({ sql: listSql(tables), params: [after] })),
    after: ({ id }) => (typeof id === 'string' ? id : undefined),
    entryOf,
  });
}

/** The row of a session that is there and was not deleted. */
function sessionRow(path: string, id: string, sql: (tables: ReadonlySet<string>) => string): Result<SqlRow> {
  if (id === '' || id.length > MAX_ID_CHARS) return err('BAD_INPUT');
  const given = page(path, tables => ({ sql: sql(tables), params: [id] }));
  if (!given.ok) return given;
  const [row] = given.value.rows;
  return row === undefined || row['gone'] === 1n ? err('NOT_FOUND') : ok(row);
}

/**
 * False for the rules that the run command writes on a new session, and for rules that can not be read: then no person
 * wrote the prompts. A session with no rules is one of a person.
 */
function allowsPerson(none: SqlValue | undefined, permission: SqlValue | undefined): boolean {
  if (none === 1n) return true;
  const parsed = typeof permission === 'string' ? parseJson(permission) : undefined;
  if (parsed?.ok !== true || !Array.isArray(parsed.value)) return false;
  const rules = (parsed.value as readonly unknown[]).map(fieldsOf);
  if (rules.includes(undefined)) return false;
  return !(rules.length === RUN_DENIALS.length && RUN_DENIALS.every(name =>
    rules.some(rule => rule?.['permission'] === name && rule['action'] === 'deny' && rule['pattern'] === '*')));
}

export interface OpencodeSession {
  readonly id: string;
  readonly cwd: string;
  /** The start in milliseconds. */
  readonly created: number;
  readonly startedAt: string;
  readonly version: string | null;
  readonly parent: string | null;
  /** True if it comes from a session that it gives no id of. */
  readonly unnamedParent: boolean;
  readonly byPerson: boolean;
}

/** The session row of a listed session and what it comes from, and no content of a part. */
export function readOpencodeSession(path: string, id: string): Result<OpencodeSession> {
  const given = sessionRow(path, id, sessionSql);
  if (!given.ok) return given;
  const row = given.value;
  const created = millisOf(row['created']);
  const { cwd } = row;
  if (created === undefined || typeof cwd !== 'string') return err('BAD_INPUT');
  // A fork names no source, and keeps the times of the messages that it copies.
  const copied = page(path, () => ({ sql: COPIED_SQL, params: [id, created] }));
  if (!copied.ok) return copied;
  const named = row['no_parent'] !== 1n;
  const parent = textOf(row['parent']);
  const known = parent !== undefined && parent !== id && parent.length <= MAX_ID_CHARS ? parent : null;
  return ok({
    id, cwd, created, startedAt: new Date(created).toISOString(), version: textOf(row['version']) ?? null, parent: known,
    unnamedParent: (named && known === null) || copied.value.rows[0]?.['found'] === 1n,
    byPerson: !named && allowsPerson(row['no_permission'], row['permission']),
  });
}

/** The point of an undo that was not yet committed, or undefined for none and for one that can not be read. */
function revertOf(value: SqlValue | undefined): Revert | undefined {
  const parsed = typeof value === 'string' ? parseJson(value) : undefined;
  const fields = parsed?.ok === true ? fieldsOf(parsed.value) : undefined;
  const messageID = textOf(fields?.['messageID']);
  if (fields === undefined || messageID === undefined) return undefined;
  const part = fields['partID'];
  if (part === undefined || part === null) return { messageID };
  return typeof part === 'string' && part !== '' ? { messageID, partID: part } : undefined;
}

export interface OpencodeOptions {
  readonly file: string;
  /** The id of the listed session. */
  readonly id: string;
}

/** The source of one OpenCode session. It reads the session row here, and the messages at each `open`. */
export function opencodeSource({ file, id }: OpencodeOptions): Result<FormSource> {
  const found = readOpencodeSession(file, id);
  if (!found.ok) return found;
  const agent: Result<AgentKey> = parseAgentKey('opencode');
  if (!agent.ok) return agent;
  const { cwd, startedAt, version, parent } = found.value;
  const session: FormSession = {
    agent: agent.value, way: 'reader', nativeId: id, folder: cwd, startedAt: { at: startedAt, exact: true },
    productVersion: version, gitBranch: null, copyOf: null, parent,
  };
  const query: Query = asked => page(file, () => asked);
  const open = (): Result<FormRead> => {
    const row = sessionRow(file, id, revertSql);
    return row.ok ? openRowsV1(query, found.value, revertOf(row.value['revert'])) : row;
  };
  return ok({ session, reader: OPENCODE_READER, open });
}
