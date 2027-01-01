import { isAbsolute } from 'node:path';
import { err, ok, parseAgentKey, parseJson } from '@internal/contract';
import type { AgentKey, Result } from '@internal/contract';
import type { SessionFolderOwner } from '../capture/source-root.js';
import {
  MAX_ID_CHARS, belowUnlistedSql, compareKeys, fetchByKey, guardedSql, listSessions, listedFolder, readDatabasePage,
  readableJson,
} from './database.js';
import type { DatabasePage, PageQuery, SessionList, SqlRow, SqlValue, TableSet } from './database.js';
import type { FolderOwner, FormRead, FormSession, FormSource } from './form.js';
import { joinedRead, jsonFields, marksOf, millisOf, projectPlace, text } from './opencode-read.js';
import type { Line, Place, Query, Said } from './opencode-read.js';
import { planRowsV1 } from './opencode-v1.js';
import type { Revert, SessionFacts } from './opencode-v1.js';
import { idsV2, listRowsV2, planRowsV2 } from './opencode-v2.js';
import type { ListedV2 } from './opencode-v2.js';
import { textOf } from './rows.js';
import { fieldsOf } from './tools.js';

/**
 * The reader of the OpenCode database. One file holds the tables of the 1.x line, of the 2.x line, or both: after an
 * update the program copies each session to the 2.x tables and keeps the old rows. One id gives one session. For a
 * session in both, the read gives the 1.x rows and then the later 2.x rows.
 */

/** The version of this reader. A change of the rows that it gives needs a new one. */
export const OPENCODE_READER = '1';
/** What a round counts for one saved change of a session. */
const CHANGE_BYTES = 1024;
/** The key of the state of the copy to the 2.x tables. */
const COPY_STATE = 'migration.v1-v2';
/** The run command denies exactly these on each new session of its own. */
const RUN_DENIALS: readonly string[] = ['question', 'plan_enter', 'plan_exit'];
/** The session of the memory job, whose prompt holds text of other sessions. */
const MEMORY_JOB = 'homeMemoryMaintenance';
/** The fields that the program keeps in `metadata` for a side thread and for a current folder of its own. */
const SIDE_THREAD = '$opencode_experimental_side';
const OWN_FOLDER = '$opencode_experimental_cwd';

/** The columns of the 2.x tables that the reader uses. A table with only an `id` is one of no 2.x session. */
const SESSION_V2: readonly string[] =
  ['parent_id', 'directory', 'version', 'metadata', 'revert', 'fork_session_id', 'time_created', 'time_updated'];
const MESSAGE_V2: readonly string[] = ['id', 'session_id', 'type', 'seq', 'time_created', 'data'];
const PART_V2: readonly string[] = ['message_id', 'session_id', 'ordinal', 'data'];

/** Each set can be there alone: a late 1.x file holds some of the 2.x tables and not the others. */
const SETS: readonly TableSet[] = [
  {
    session: ['id', 'parent_id', 'directory', 'version', 'revert', 'permission', 'time_created', 'time_updated'],
    message: ['id', 'session_id', 'time_created', 'time_updated', 'data'],
    part: ['id', 'message_id', 'session_id', 'time_created', 'time_updated', 'data'],
  },
  { event_sequence: ['aggregate_id', 'seq'] },
  { session_v2: { columns: ['id'], optional: SESSION_V2 } },
  { session_message: { columns: [], optional: MESSAGE_V2 } },
  { session_part: { columns: [], optional: PART_V2 } },
  { kv: ['key', 'value', 'time_updated'] },
];

/** What a file holds. */
interface Shape {
  readonly tables: ReadonlySet<string>;
  /** True if it has the 1.x tables, and true if it has the 2.x tables. */
  readonly one: boolean;
  readonly two: boolean;
  /** True if it has `session_part`, which came with 2.4.0. */
  readonly parts: boolean;
  /** False for a form that the reader does not know. */
  readonly known: boolean;
}

function shapeOf(tables: ReadonlySet<string>, columns: ReadonlySet<string>): Shape {
  const has = (table: string, names: readonly string[]): boolean => names.every(name => columns.has(`${table}.${name}`));
  const one = tables.has('session');
  const session = SESSION_V2.filter(name => columns.has(`session_v2.${name}`)).length;
  const full = session === SESSION_V2.length;
  const messages = tables.has('session_message');
  const two = full && messages;
  const parts = tables.has('session_part');
  // A 1.x file can hold the session table of 2.x with no messages. A 2.x file can not.
  const sound = session === 0 || (full && (messages
    ? has('session_message', MESSAGE_V2) && (!parts || has('session_part', PART_V2)) : one));
  const known = sound && (one || tables.has('session_v2')) && (!(one || two) || tables.has('event_sequence'));
  return { tables, one, two, parts, known };
}

interface ShapedPage extends DatabasePage {
  readonly shape: Shape;
}

/** One page of the database. A database with no session table of either line is not one of OpenCode. */
function page(path: string, query: (shape: Shape) => PageQuery | undefined): Result<ShapedPage> {
  let shape: Shape | undefined;
  const read = readDatabasePage(path, SETS, (tables, columns) => {
    shape = shapeOf(tables, columns);
    return shape.known ? query(shape) : undefined;
  });
  if (!read.ok) return read;
  return shape?.known === true ? ok({ ...read.value, shape }) : err('BAD_INPUT');
}

/** True in SQL for the row `k` of a complete copy. A state that can not be read counts as complete. */
const COPY_DONE_SQL = `k.key = '${COPY_STATE}' AND CASE WHEN (${readableJson('k.value')}) IS NULL THEN 1 ` +
  "ELSE json_extract(k.value, '$.phase') IS 'completed' END";
const COPY_END_SQL = `SELECT k.time_updated AS ended FROM kv k WHERE ${COPY_DONE_SQL} ` +
  "AND typeof(k.time_updated) IN ('integer', 'real')";

/**
 * True in SQL for a session `s` that was deleted after the copy: the copy is complete, the 2.x table has no row of it,
 * and it did not start after the copy. A state or a time that can not be read counts as such.
 */
function goneSql({ tables }: Shape): string {
  if (!tables.has('kv')) return '0';
  return `EXISTS (SELECT 1 FROM kv k WHERE ${COPY_DONE_SQL} ` +
    "AND (typeof(k.time_updated) NOT IN ('integer', 'real') OR typeof(s.time_created) <> 'integer' " +
    'OR s.time_created <= k.time_updated))' +
    (tables.has('session_v2') ? ' AND NOT EXISTS (SELECT 1 FROM session_v2 v WHERE v.id = s.id)' : '');
}

/** The end of the copy to the 2.x tables, or undefined for no complete copy with a time. */
function copyEndOf(path: string, { tables }: Shape): Result<number | undefined> {
  if (!tables.has('kv')) return ok(undefined);
  const given = page(path, () => ({ sql: COPY_END_SQL, params: [] }));
  return given.ok ? ok(millisOf(given.value.rows[0]?.['ended'])) : given;
}

/** True in SQL for a row of the memory job, and for one whose `metadata` can not be read. */
const hiddenSql = (row: string): string =>
  `CASE WHEN ${row}.metadata IS NULL THEN 0 WHEN (${readableJson(`${row}.metadata`)}) IS NULL THEN 1 ` +
  `WHEN json_type(${row}.metadata) <> 'object' THEN 1 ELSE json_type(${row}.metadata, '$.${MEMORY_JOB}') IS NOT NULL END`;
const HIDDEN_SQL = hiddenSql('v');
/** As `HIDDEN_SQL`, and true for a session below such a row. `parent` names its parent. */
const unlistedSql = (parent: string): string =>
  `${HIDDEN_SQL} OR ${belowUnlistedSql('session_v2', 'parent_id', parent, hiddenSql('a'))}`;

const seqSql = (session: string): string =>
  `(SELECT e.seq FROM event_sequence e WHERE e.aggregate_id = ${session}) AS seq`;

// The ids of the sessions fall with time, so the newest come first.
/** The sessions of the 1.x table, each with its 2.x row. */
const listOneSql = (shape: Shape): string =>
  `SELECT ${text('s.id', 'id')}, s.time_updated AS updated, ${text('s.directory', 'cwd')}, ${seqSql('s.id')}, ` +
  `${goneSql(shape)} AS gone` +
  (shape.two ? `, v.id IS NOT NULL AS two, v.time_updated AS updated_two, ${text('v.directory', 'cwd_two')}, ` +
    `${unlistedSql('COALESCE(v.parent_id, s.parent_id)')} AS hidden FROM session s LEFT JOIN session_v2 v ON v.id = s.id`
    : ' FROM session s') +
  ' WHERE s.id > ? ORDER BY s.id';
/** The sessions that only the 2.x table holds. */
const listTwoSql = (shape: Shape): string =>
  `SELECT ${text('v.id', 'id')}, NULL AS updated, ${seqSql('v.id')}, 0 AS gone, 1 AS two, ` +
  `v.time_updated AS updated_two, ${text('v.directory', 'cwd_two')}, ${unlistedSql('v.parent_id')} AS hidden ` +
  'FROM session_v2 v WHERE v.id > ?' +
  (shape.one ? ' AND NOT EXISTS (SELECT 1 FROM session s WHERE s.id = v.id)' : '') + ' ORDER BY v.id';

const idOf = (row: SqlRow | undefined): string | undefined => {
  const id = row?.['id'];
  return typeof id === 'string' ? id : undefined;
};

/** The number of the saved changes of a session, or undefined for none. An import writes no number. */
const changesOf = (seq: SqlValue | undefined): bigint | undefined => (typeof seq === 'bigint' && seq >= 0n ? seq : undefined);

const countsSql = (count: number): string =>
  `SELECT ${text('s.id', 'id')}, (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id) AS messages, ` +
  `(SELECT COUNT(*) FROM part p WHERE p.session_id = s.id) AS parts FROM session s WHERE s.id IN (${marksOf(count)})`;

/**
 * The rows of the 1.x table, each session with no number with the count of its messages and of its parts: nothing else
 * shows that an import added some.
 */
function counted<Given extends DatabasePage>(path: string, given: Given): Result<Given> {
  const unnumbered = given.rows.flatMap(row => (changesOf(row['seq']) === undefined ? idOf(row) ?? [] : []));
  const found = fetchByKey(unnumbered, ids => page(path, () => ({ sql: countsSql(ids.length), params: ids })));
  if (!found.ok) return found;
  return ok({ ...given, rows: given.rows.map(row => ({ ...row, ...found.value.get(row['id'] ?? null) })) });
}

/**
 * One page of the sessions of both tables, in the order of their ids. Each table gives its own page, and the rows after
 * the first end of a page that has more wait for the next one.
 */
function listPage(path: string, after: SqlValue): Result<DatabasePage> {
  const listed = page(path, shape => (shape.one ? { sql: listOneSql(shape), params: [after] } : undefined));
  if (!listed.ok) return listed;
  const one = counted(path, listed.value);
  if (!one.ok || !one.value.shape.two) return one;
  const two = page(path, shape => (shape.two ? { sql: listTwoSql(shape), params: [after] } : undefined));
  if (!two.ok) return two;
  const pages = [one.value, two.value];
  const [end] = pages.flatMap(given => (given.more ? idOf(given.rows.at(-1)) ?? [] : [])).toSorted(compareKeys);
  const rows = pages.flatMap(given => given.rows)
    .filter(row => end === undefined || (idOf(row) ?? '') <= end)
    .toSorted((a, b) => compareKeys(idOf(a) ?? '', idOf(b) ?? ''));
  return ok({ ...one.value, rows, more: pages.some(given => given.more) });
}

export interface OpencodeEntry {
  readonly id: string;
  /** Changes with each saved change of the session. Compare it as "not equal": a copy can set a lower number. */
  readonly signal: string;
  /** The measure of the session for the limit of a round. */
  readonly bytes: number;
  readonly changedMs: number;
  /** The folder of the session now. */
  readonly folder?: string;
  /** True for a session with a 2.x row, which names its moves. */
  readonly moves?: true;
}

function entryOf(row: SqlRow): OpencodeEntry | null | undefined {
  const { id, updated, seq, gone, two, updated_two: updatedTwo, hidden } = row;
  if (gone === 1n || hidden === 1n) return null;
  if (typeof id !== 'string' || id === '' || id.length > MAX_ID_CHARS) return undefined;
  const changes = changesOf(seq);
  // The time of each table that holds the session.
  const times = two === 1n
    ? [updated === null ? null : String(updated), String(updatedTwo)] : [String(updated)];
  const counts = [row['messages'], row['parts']].flatMap(one => (one === undefined ? [] : [String(one)]));
  return {
    id,
    signal: JSON.stringify([changes === undefined ? null : String(changes), ...times, ...counts]),
    // The number counts from 0 the saved changes of the session, and each write of a message or a part is one.
    bytes: Number((changes ?? 0n) + 1n) * CHANGE_BYTES,
    changedMs: Math.max(millisOf(updated) ?? 0, millisOf(updatedTwo) ?? 0),
    ...listedFolder(two === 1n ? row['cwd_two'] : row['cwd']),
    ...(two === 1n ? { moves: true as const } : {}),
  };
}

/** The newest sessions of the database, at most `most`. It asks no message and no part. */
export function listOpencodeSessions(path: string, most: number): Result<SessionList<OpencodeEntry>> {
  return listSessions(most, {
    first: '',
    page: after => listPage(path, after),
    after: idOf,
    entryOf,
  });
}

const sessionSql = (shape: Shape): string =>
  `SELECT ${text('s.directory', 'cwd')}, ${text('s.version', 'version')}, s.time_created AS created, ` +
  `s.parent_id IS NULL AS no_parent, ${text('s.parent_id', 'parent')}, s.permission IS NULL AS no_permission, ` +
  `${guardedSql('s.permission', 'permission', 'json')}, ${guardedSql('s.revert', 'revert', 'json')}, ` +
  (shape.tables.has('session_v2') ? 'EXISTS (SELECT 1 FROM session_v2 v WHERE v.id = s.id)' : '0') + ' AS moved, ' +
  `${goneSql(shape)} AS gone FROM session s WHERE s.id = ?`;
const SESSION_V2_SQL =
  `SELECT ${text('v.directory', 'cwd')}, ${text('v.version', 'version')}, v.time_created AS created, ` +
  `v.parent_id IS NULL AS no_parent, ${text('v.parent_id', 'parent')}, v.fork_session_id IS NULL AS no_fork, ` +
  `${text('v.fork_session_id', 'fork')}, ${guardedSql('v.metadata', 'metadata', 'json')}, ` +
  `${guardedSql('v.revert', 'revert', 'json')}, ${HIDDEN_SQL} AS hidden FROM session_v2 v WHERE v.id = ?`;
/** True if a message of the session is from before its start. It reads no part. */
const COPIED_SQL = 'SELECT EXISTS (SELECT 1 FROM message m WHERE m.session_id = ? ' +
  `AND json_extract(${readableJson('m.data')}, '$.time.created') < ?) AS found`;

/** The rows of one session: that of each table that holds it. */
interface SessionRows {
  readonly shape: Shape;
  readonly one: SqlRow | undefined;
  readonly two: SqlRow | undefined;
}

/** The rows of a session that is there, was not deleted and can be read. */
function sessionRows(path: string, id: string): Result<SessionRows> {
  if (id === '' || id.length > MAX_ID_CHARS) return err('BAD_INPUT');
  const first = page(path, shape => (shape.one ? { sql: sessionSql(shape), params: [id] } : undefined));
  if (!first.ok) return first;
  const { shape } = first.value;
  const second = shape.two ? page(path, () => ({ sql: SESSION_V2_SQL, params: [id] })) : undefined;
  if (second?.ok === false) return second;
  const [one] = first.value.rows;
  const two = second?.value.rows[0];
  const gone = one?.['gone'] === 1n || two?.['hidden'] === 1n || (one === undefined && two === undefined);
  return gone ? err('NOT_FOUND') : ok({ shape, one, two });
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
  /** The folder of the session now. */
  readonly cwd: string;
  /** The folder in the 1.x table, in which its rows there ran. */
  readonly firstCwd: string;
  /** True if a current folder is set on the session, which its rows do not name. */
  readonly folderUnknown: boolean;
  /** The start in milliseconds. */
  readonly created: number;
  readonly startedAt: string;
  readonly version: string | null;
  readonly parent: string | null;
  /** The session that a fork copied. */
  readonly copyOf: string | null;
  /** True if it comes from a session that it gives no id of. */
  readonly unnamedParent: boolean;
  readonly byPerson: boolean;
}

/** The id of another session that a column names, else null. */
function otherSession(value: SqlValue | undefined, own: string): string | null {
  const id = textOf(value);
  return id !== undefined && id !== own && id.length <= MAX_ID_CHARS ? id : null;
}

/** What a session comes from. A 2.x fork names its source, and a side thread is one. */
function originOf(id: string, row: SqlRow, two: SqlRow | undefined, side: boolean) {
  const parent = otherSession(row['parent'], id);
  const copyOf = otherSession(two?.['fork'], id);
  const unreadFork = two !== undefined && copyOf === null && (two['no_fork'] !== 1n || side);
  return { parent, copyOf, unnamed: (row['no_parent'] !== 1n && parent === null) || unreadFork };
}

/** The facts of a session. Those of a session in both tables come from its 1.x row, but the folder now does not. */
function factsOf(path: string, id: string, { one, two }: SessionRows): Result<OpencodeSession> {
  const row = one ?? two;
  if (row === undefined) return err('NOT_FOUND');
  const created = millisOf(row['created']);
  const firstCwd = row['cwd'];
  const cwd = (two ?? row)['cwd'];
  if (created === undefined || typeof firstCwd !== 'string' || typeof cwd !== 'string') return err('BAD_INPUT');
  const metadata = jsonFields(two?.['metadata']);
  const { parent, copyOf, unnamed } = originOf(id, row, two, metadata?.[SIDE_THREAD] === true);
  // A 1.x fork names no source, and keeps the times of the messages that it copies.
  const copied = one === undefined ? undefined : page(path, () => ({ sql: COPIED_SQL, params: [id, created] }));
  if (copied?.ok === false) return copied;
  return ok({
    id, cwd, firstCwd, folderUnknown: metadata !== undefined && Object.hasOwn(metadata, OWN_FOLDER), created,
    startedAt: new Date(created).toISOString(), version: textOf(row['version']) ?? null, parent, copyOf,
    unnamedParent: unnamed || copied?.value.rows[0]?.['found'] === 1n,
    // The run command of the 2.x line leaves no mark.
    byPerson: row['no_parent'] === 1n && (one === undefined || allowsPerson(one['no_permission'], one['permission'])),
  });
}

/** The session row of a listed session and what it comes from, and no content of a message or a part. */
export function readOpencodeSession(path: string, id: string): Result<OpencodeSession> {
  const rows = sessionRows(path, id);
  return rows.ok ? factsOf(path, id, rows.value) : rows;
}

/** The point of an undo that was not yet committed, or undefined for none and for one that can not be read. */
function revertOf(value: SqlValue | undefined): Revert | undefined {
  const fields = jsonFields(value);
  const messageID = textOf(fields?.['messageID']);
  if (fields === undefined || messageID === undefined) return undefined;
  const part = fields['partID'];
  if (part === undefined || part === null) return { messageID };
  return typeof part === 'string' && part !== '' ? { messageID, partID: part } : undefined;
}

/**
 * The point of an undo in the messages of the 1.x tables. For a session in the 2.x table only its undo counts, because
 * the copy drops the one of 1.x. It can name a message that the copy made from 1.x rows: then the first 1.x message whose
 * copy is that one or a later one is undone.
 */
function revertInOne(one: SqlRow, two: SqlRow | undefined, listed: ListedV2 | undefined) {
  return (ids: readonly string[]): Revert | undefined => {
    if (two === undefined || listed === undefined) return one['moved'] === 1n ? undefined : revertOf(one['revert']);
    const from = revertOf(two['revert'])?.messageID;
    if (from === undefined) return undefined;
    const places = new Map(listed.messages.map(message => [message.id, message.seq]));
    const boundary = places.get(from);
    const first = ids.find(id => id === from || (boundary !== undefined && (places.get(id) ?? -1n) >= boundary));
    return first === undefined ? undefined : { messageID: first };
  };
}

/**
 * What a read does with the rows of each folder of the session. With no owner, or with one folder, each row stays: the
 * rule of the scan for the whole session holds.
 */
function placeOf(folders: readonly (string | undefined)[], owner: FolderOwner | undefined): Result<Place> {
  const wanted = new Set(folders);
  if (owner === undefined || wanted.size < 2) return ok(made => made);
  const owners = new Map<string | undefined, SessionFolderOwner>();
  for (const folder of wanted) {
    // A folder that can not be read counts as one that is gone.
    const found = folder !== undefined && isAbsolute(folder) ? owner(folder) : ok('gone' as const);
    if (!found.ok) return found;
    owners.set(folder, found.value);
  }
  return ok(projectPlace(owners));
}

/** A line whose rows all ran in one folder. */
const placedLine = (line: Line, folder: string, place: Place): Line => ({
  ...line,
  read: (group, into) => line.read(group, { take: made => into.take(place(made, folder)), undone: () => into.undone() }),
});

/** The read of the rows of a session from the tables that hold it now. */
function openRows(path: string, session: OpencodeSession, owner: FolderOwner | undefined): Result<FormRead> {
  const found = sessionRows(path, session.id);
  if (!found.ok) return found;
  const { shape, one, two } = found.value;
  const query: Query = asked => page(path, () => asked);
  const listed = two === undefined ? undefined : listRowsV2(query, session.id);
  if (listed?.ok === false) return listed;
  const facts: SessionFacts = {
    id: session.id, cwd: session.firstCwd, now: session.cwd, created: session.created, byPerson: session.byPerson,
  };
  const first = one === undefined ? undefined : planRowsV1(query, facts, revertInOne(one, two, listed?.value));
  if (first?.ok === false) return first;
  const source = session.copyOf === null ? undefined : idsV2(query, session.copyOf);
  if (source?.ok === false) return source;
  // An undo in 1.x after the copy deletes rows there, and the copies of them stay in the 2.x tables.
  const copyEnd = first === undefined ? undefined : copyEndOf(path, shape);
  if (copyEnd?.ok === false) return copyEnd;
  const later = listed === undefined ? undefined : planRowsV2(query, {
    id: session.id, now: session.cwd, folderUnknown: session.folderUnknown, created: session.created,
    byPerson: session.byPerson,
  }, listed.value, {
    copied: new Set(first?.value.ids), parts: shape.parts,
    revert: revertOf(two?.['revert'])?.messageID, source: source?.value, copyEnd: copyEnd?.value,
  });
  if (later?.ok === false) return later;
  // The folder now, the folder of the 1.x rows and the folder of each 2.x row.
  const place = placeOf(
    [session.cwd, ...(first === undefined ? [] : [session.firstCwd]), ...(later?.value.folders ?? [])], owner);
  if (!place.ok) return place;
  // One count of the prompts over both reads.
  const said: Said = { said: false };
  return ok(joinedRead([
    ...(first === undefined ? []
      : [placedLine(first.value.line(later?.value.some === true, said), session.firstCwd, place.value)]),
    ...(later === undefined ? [] : [later.value.line(said, place.value)]),
  ]));
}

export interface OpencodeOptions {
  readonly file: string;
  /** The id of the listed session. */
  readonly id: string;
  /** With it, a session that moved gives the rows of the project that reads. */
  readonly owner?: FolderOwner | undefined;
}

/** The source of one OpenCode session. It reads the session rows here, and the messages at each `open`. */
export function opencodeSource({ file, id, owner }: OpencodeOptions): Result<FormSource> {
  const found = readOpencodeSession(file, id);
  if (!found.ok) return found;
  const agent: Result<AgentKey> = parseAgentKey('opencode');
  if (!agent.ok) return agent;
  const { cwd, startedAt, version, parent, copyOf } = found.value;
  const session: FormSession = {
    agent: agent.value, way: 'reader', nativeId: id, folder: cwd, startedAt: { at: startedAt, exact: true },
    productVersion: version, gitBranch: null,
    copyOf: copyOf === null ? null : { agent: agent.value, nativeId: copyOf }, parent,
  };
  return ok({ session, reader: OPENCODE_READER, open: () => openRows(file, found.value, owner) });
}
