import { basename, dirname } from 'node:path';
import { err, ok, parseAgentKey, parseJson } from '@internal/contract';
import type { AgentKey, ErrorCode, Result } from '@internal/contract';
import { CRUSH_DATA_FOLDER } from './crush-places.js';
import {
  DATABASE_FILES, MAX_ID_CHARS, MAX_LIST_ROWS, belowUnlistedSql, compareKeys, fetchByKey, groupsOf, guardedSql,
  listSessions, readDatabasePage,
} from './database.js';
import type { DatabasePage, PageQuery, SessionList, SqlRow, SqlValue, TableSet } from './database.js';
import type { FormChunk, FormRead, FormRow, FormSession, FormSource } from './form.js';
import { baseRow, callRows, resultRows, textOf, unknownRow, withoutListedSearch } from './rows.js';
import type { RowLine } from './rows.js';
import { fieldsOf } from './tools.js';
import type { Fields } from './tools.js';

/**
 * The reader of one database of Crush: a row for each session, and a row for each message with its parts as a JSON
 * list. Only those two tables are read, as the other ones hold the text of files and notes of the program. Crush
 * writes an answer in place while it streams, and deletes the row of a summary that is taken back, so each read is
 * from the start. No mark shows a prompt that a person typed, so a prompt is `claimed` at most.
 */

/** The version of this reader. A change of the rows that it gives needs a new one. */
export const CRUSH_READER = '2';
/** A session of the older releases that only makes the title of another one. */
const TITLE_PREFIX = 'title-';
const MAX_ROWID = 9_223_372_036_854_775_807n;
/**
 * The line of a search result that names the file of the lines after it: `<path>:`. Each line of a found text starts
 * with two spaces.
 */
const FOUND_FILE = /^(?! {2})(.+):$/su;
/** The roles of the rows that Crush writes. */
const ROLES: ReadonlySet<unknown> = new Set(['user', 'assistant', 'tool']);
/** The starts of the texts that the program writes as a prompt and does not hide. */
const PROGRAM_STARTS: readonly string[] = [
  'The previous session was interrupted because it got too long, ',
  'Your last reply wrote a tool call as plain text, ',
  '<loaded_skill>',
  '<channel source=',
];

const SETS: readonly TableSet[] = [{
  sessions: ['id', 'parent_session_id', 'created_at', 'updated_at'],
  messages: {
    columns: ['id', 'session_id', 'role', 'parts', 'created_at', 'updated_at'], optional: ['is_summary_message'],
  },
}];

/** A whole number that is not below 0, or null. The column is a name in the code, never data. */
const whole = (column: string): string =>
  `CASE WHEN typeof(${column}) = 'integer' AND ${column} >= 0 THEN ${column} END`;
const text = (column: string, as: string): string => guardedSql(column, as, 'text');

/**
 * True in SQL for a parent `a` that the list leaves out: a title session, and one whose id or start time the list can
 * not take, or is not after the given second. So no child of a session that is not read is read.
 */
const UNLISTED_SQL = `(typeof(a.id) <> 'text' OR a.id = '' OR length(a.id) > ${MAX_ID_CHARS} ` +
  `OR substr(a.id, 1, ${TITLE_PREFIX.length}) = '${TITLE_PREFIX}' OR typeof(a.created_at) <> 'integer' OR a.created_at < 0 ` +
  'OR a.created_at <= ?)';
const ofSession = (value: string): string => `(SELECT ${value} FROM messages m WHERE m.session_id = s.id)`;
const LIST_SQL = `SELECT s.rowid AS at, ${text('s.id', 'id')}, ${whole('s.created_at')} AS created, ` +
  `${whole('s.updated_at')} AS updated, ${ofSession('COUNT(*)')} AS messages, ` +
  `${ofSession(`MAX(${whole('m.updated_at')})`)} AS last, ` +
  `${ofSession('IFNULL(SUM(octet_length(m.parts)), 0)')} AS bytes, ` +
  `${belowUnlistedSql('sessions', 'parent_session_id', 's.parent_session_id', UNLISTED_SQL)} AS below ` +
  'FROM sessions s WHERE s.rowid <= ? AND (s.created_at <= ?) IS NOT TRUE ORDER BY s.rowid DESC';
const SESSION_SQL = `SELECT ${whole('created_at')} AS created, parent_session_id IS NULL AS no_parent, ` +
  `${text('parent_session_id', 'parent')} FROM sessions WHERE id = ?`;
// From the session row, so that a session with no message gives a row and a deleted one gives none.
const IDS_SQL = `SELECT m.rowid AS at_row, ${text('m.id', 'message')}, ${whole('m.created_at')} AS at, ` +
  `${whole('m.updated_at')} AS updated, octet_length(m.parts) AS bytes ` +
  'FROM sessions s LEFT JOIN messages m ON m.session_id = s.id WHERE s.id = ?';
// `+session_id` keeps the search on the ids of the list.
const messagesSql = (columns: ReadonlySet<string>, count: number): string =>
  `SELECT id, ${text('role', 'role')}, ${guardedSql('parts', 'parts', 'json')}, ${whole('created_at')} AS at, ` +
  `${columns.has('messages.is_summary_message') ? 'is_summary_message' : '0'} AS summary FROM messages ` +
  `WHERE id IN (${Array<string>(count).fill('?').join(', ')}) AND +session_id = ?`;

/** One page of the database. A database with neither table is not one of Crush. */
function page(path: string, query: (columns: ReadonlySet<string>) => PageQuery): Result<DatabasePage> {
  const read = readDatabasePage(path, SETS, (tables, columns) => (tables.has('sessions') ? query(columns) : undefined));
  return read.ok && !read.value.tables.has('sessions') ? err('BAD_INPUT') : read;
}

const rowsOf = (path: string, sql: string, params: readonly SqlValue[], most?: number): Result<DatabasePage> =>
  page(path, () => ({ sql, params, ...(most === undefined ? {} : { most }) }));

/** The UTC time of whole seconds since 1970, or undefined for a value that is no time. */
function timeOf(seconds: SqlValue | undefined): string | undefined {
  const time = typeof seconds === 'bigint' ? new Date(Number(seconds) * 1000) : undefined;
  return time === undefined || Number.isNaN(time.getTime()) ? undefined : time.toISOString();
}

export interface CrushEntry {
  readonly id: string;
  /**
   * Changes when a message or the session row is written or deleted. It holds the bytes of the parts, so a write in
   * the second of the read before changes it too.
   */
  readonly signal: string;
  /** The measure of the session for the limit of a round. */
  readonly bytes: number;
  readonly changedMs: number;
}

function entryOf({ id, created, updated, messages, last, bytes, below }: SqlRow): CrushEntry | null | undefined {
  if (below === 1n || (typeof id === 'string' && id.startsWith(TITLE_PREFIX))) return null;
  if (typeof id !== 'string' || id === '' || id.length > MAX_ID_CHARS || timeOf(created) === undefined) return undefined;
  return {
    id,
    signal: JSON.stringify([String(updated), String(messages), String(last), String(bytes)]),
    bytes: Number(bytes ?? 0),
    changedMs: Number(updated ?? 0) * 1000,
  };
}

/**
 * The newest sessions of the database, at most `most`. A database that is not there holds none. With `since`, only those
 * that start after this second since 1970.
 */
export function listCrushSessions(path: string, most: number, since?: number): Result<SessionList<CrushEntry>> {
  // A compare with null is never true.
  const after = since ?? null;
  return listSessions(most, {
    first: MAX_ROWID,
    page: cursor => rowsOf(path, LIST_SQL, [after, cursor, after]),
    after: ({ at }) => (typeof at === 'bigint' ? at - 1n : undefined),
    entryOf,
  });
}

export interface CrushSession {
  readonly nativeId: string;
  /** The work folder that holds the data folder `.crush`, else the data folder. No table names a folder. */
  readonly folder: string;
  readonly startedAt: string;
  /** True for a session that another one started. */
  readonly child: boolean;
  readonly parent: string | null;
}

const folderOf = (database: string): string => {
  const data = dirname(database);
  return basename(data) === CRUSH_DATA_FOLDER ? dirname(data) : data;
};

/** The session row of a listed session, and nothing else of it. */
export function readCrushSession(path: string, id: string): Result<CrushSession> {
  const given = rowsOf(path, SESSION_SQL, [id]);
  if (!given.ok) return given;
  const [row] = given.value.rows;
  if (row === undefined) return err('NOT_FOUND');
  const startedAt = timeOf(row['created']);
  if (startedAt === undefined) return err('BAD_INPUT');
  const { parent } = row;
  const named = typeof parent === 'string' && parent !== '' && parent !== id && parent.length <= MAX_ID_CHARS;
  return ok({
    nativeId: id, folder: folderOf(path), startedAt, child: row['no_parent'] !== 1n, parent: named ? parent : null,
  });
}

/** One message of the list of a session. */
interface Listed {
  /** The index of the database that first holds it, for its place in the order. */
  readonly file: number;
  /** The index of the database from which it is read. */
  readonly from: number;
  readonly message: string;
  readonly row: bigint;
  readonly at: bigint;
  readonly updated: bigint;
  readonly bytes: number;
}

interface MessageList {
  readonly listed: readonly Listed[];
  /** True if a message or a database of the session is not in the list. */
  readonly partial: boolean;
}

/** The messages of the session in one database. */
function messagesOf(path: string, id: string, file: number): Result<MessageList> {
  const given = rowsOf(path, IDS_SQL, [id], MAX_LIST_ROWS);
  if (!given.ok) return given;
  if (given.value.rows.length === 0) return err('NOT_FOUND');
  if (given.value.more) return err('INPUT_TOO_LARGE');
  let partial = false;
  const listed = given.value.rows.flatMap(({ at_row: row, message, at, updated, bytes }): readonly Listed[] => {
    if (typeof row !== 'bigint') return [];
    if (typeof message !== 'string' || message === '') {
      partial = true;
      return [];
    }
    return [{
      file, from: file, message, row, at: typeof at === 'bigint' ? at : 0n,
      updated: typeof updated === 'bigint' ? updated : 0n, bytes: Number(bytes ?? 0),
    }];
  });
  return ok({ listed, partial });
}

/**
 * The messages of a session of all its databases, each message id one time, in the order of Crush: by time, then by
 * row number. A message that two databases hold is taken from the one that changed it last.
 */
function listMessages(files: readonly string[], id: string): Result<MessageList> {
  const found = new Map<string, Listed>();
  let partial = false;
  let read = 0;
  let failure: ErrorCode | undefined;
  for (const [file, path] of files.entries()) {
    const given = messagesOf(path, id, file);
    if (!given.ok) {
      // A database that holds the session no more takes nothing from the read.
      if (given.error.code !== 'NOT_FOUND') failure ??= given.error.code;
      continue;
    }
    read += 1;
    partial ||= given.value.partial;
    for (const one of given.value.listed) {
      const held = found.get(one.message);
      if (held === undefined) found.set(one.message, one);
      else if (one.updated > held.updated) {
        found.set(one.message, { ...held, from: one.from, updated: one.updated, bytes: one.bytes });
      }
    }
  }
  if (read === 0) return err(failure ?? 'NOT_FOUND');
  const listed = [...found.values()]
    .toSorted((a, b) => compareKeys(a.at, b.at) || a.file - b.file || compareKeys(a.row, b.row));
  return ok({ listed, partial: partial || failure !== undefined });
}

interface Message {
  readonly id: string;
  readonly role: string;
  readonly summary: boolean;
  readonly parts: readonly Fields[];
  readonly line: RowLine;
  /** For a row whose parts can not be read: the rows that stand for it, none for a row that is too large. */
  readonly instead?: readonly FormRow[];
}

function messageOf(row: SqlRow, id: string, position: number): Message {
  const at = timeOf(row['at']);
  const stored = typeof row['parts'] === 'string' ? row['parts'] : '';
  const line: RowLine = {
    time: at === undefined ? null : { at, exact: true }, imported: false, start: position, bytes: Buffer.byteLength(stored),
  };
  const parts = parseJson(stored);
  const role = row['role'];
  const made = { id, summary: row['summary'] === 1n, line };
  if (row['parts_fault'] === 'too_large') return { ...made, role: '', parts: [], instead: [] };
  if (!parts.ok || !Array.isArray(parts.value) || typeof role !== 'string' || !ROLES.has(role)) {
    return { ...made, role: '', parts: [], instead: unknownRow(line, 'crush.damaged') };
  }
  return { ...made, role, parts: (parts.value as readonly unknown[]).map(part => fieldsOf(part) ?? {}) };
}

const typeOf = (part: Fields): string => textOf(part['type']) ?? 'damaged';
const dataOf = (part: Fields): Fields => fieldsOf(part['data']) ?? {};

/** True for an answer that is still written, or that a crash left open. Crush gives a finished one a `finish` part. */
const isOpen = (message: Message): boolean =>
  message.role === 'assistant' && !message.parts.some(part => typeOf(part) === 'finish');

/** The ids of the calls of a message. */
const callsOf = (message: Message): readonly unknown[] =>
  message.parts.flatMap(part => (typeOf(part) === 'tool_call' ? [dataOf(part)['id']] : []));

/** True for a row that holds only results of these calls: Crush writes it before the answer is finished. */
const answers = (message: Message, calls: ReadonlySet<unknown>): boolean => message.role === 'tool' &&
  message.parts.every(part => typeOf(part) !== 'tool_result' || calls.has(dataOf(part)['tool_call_id']));

/** The parts of a row that can be written at any time: a command of the person, a report, and the end of such a row. */
const ANY_TIME: ReadonlySet<string> = new Set(['shell_command', 'sub_agent_report', 'finish']);
const meanwhile = (message: Message): boolean => message.role !== 'assistant' && message.parts.length > 0 &&
  message.parts.every(part => ANY_TIME.has(typeOf(part)));

/** What one read keeps of the messages before the present one. */
interface ReadState {
  /** For each call id of the agent, the count of the calls with it. */
  readonly calls: Map<string, number>;
  /** The row ids of the calls that search files. */
  readonly searches: Set<string>;
  /** An open answer and the rows that wait with it. They are given only when a later row shows that it ended. */
  held: Message[];
  readonly heldCalls: Set<unknown>;
}

/** The row id of the `count`-th call of a call id, and of its result. */
const callRowId = (callId: string, count: number): string => (count <= 1 ? callId : `${callId}#${count}`);

function textRows(session: CrushSession, message: Message, data: Fields, index: number): readonly FormRow[] {
  const said = textOf(data['text']);
  if (said === undefined) return [];
  const row = { ...baseRow(message.line, message.id, index), text: said, imported: false };
  if (message.summary) return [{ ...row, type: 'summary' }];
  if (message.role === 'assistant') return [{ ...row, type: 'answer' }];
  if (message.role !== 'user') return [{ ...row, type: 'note' }];
  const byProgram = session.child || data['hidden'] === true || PROGRAM_STARTS.some(start => said.startsWith(start));
  return [{ ...row, type: 'prompt', mark: byProgram ? 'no' : 'claimed' }];
}

/** A call, with its arguments as they are stored: a JSON text, which a stopped call can leave cut. */
function callOf(state: ReadState, message: Message, data: Fields): readonly FormRow[] {
  const callId = textOf(data['id']);
  const count = callId === undefined ? 0 : (state.calls.get(callId) ?? 0) + 1;
  if (callId !== undefined) state.calls.set(callId, count);
  const input = typeof data['input'] === 'string' ? data['input'] : undefined;
  const rowId = callId && callRowId(callId, count);
  if (rowId !== undefined && textOf(data['name']) === 'grep') state.searches.add(rowId);
  return callRows('crush', message.line, callId, textOf(data['name']), input, rowId);
}

/** The result of one call: its text, and a mark for a picture or a sound, never its data. */
function resultOf(session: CrushSession, state: ReadState, message: Message, data: Fields): readonly FormRow[] {
  const callId = textOf(data['tool_call_id']);
  const content = typeof data['content'] === 'string' ? data['content'] : '';
  const media = textOf(data['data']) === undefined ? []
    : [{ type: textOf(data['mime_type'])?.startsWith('image/') === true ? 'image' : 'audio' }];
  const rowId = callId && callRowId(callId, state.calls.get(callId) ?? 1);
  // A search gives lines of the files that it finds, so no argument of the call names them.
  const searched = rowId !== undefined && state.searches.has(rowId);
  const kept = searched ? withoutListedSearch(content, session.folder, FOUND_FILE) : content;
  return resultRows(message.line, callId, [{ type: 'text', text: kept }, ...media], rowId);
}

/** The command that a person typed after `!`, with its output, as a call and its result. */
function commandRows(message: Message, data: Fields, index: number): readonly FormRow[] {
  const command = textOf(data['command']);
  if (command === undefined) return unknownRow(message.line, 'crush.damaged');
  const callId = `shell:${message.id}:${index}`;
  return [
    ...callRows('crush', message.line, callId, 'shell_command', { command }, callId),
    ...resultRows(message.line, callId, textOf(data['output']) ?? '', callId),
  ];
}

const droppedRow = (message: Message, index: number, what: 'picture' | 'encoded' | 'reasoning'): readonly FormRow[] =>
  [{ ...baseRow(message.line, message.id, index), type: 'dropped', what, imported: false }];

/** The error of a turn, as a notice. */
function errorRows(message: Message, data: Fields, index: number): readonly FormRow[] {
  const said = [textOf(data['message']), textOf(data['details'])].filter(one => one !== undefined).join('\n');
  return said === '' ? [] : [{ ...baseRow(message.line, message.id, index), type: 'note', text: said, imported: false }];
}

/**
 * The rows of one part. The context of a text, the content of an attachment, the side data of a result and the
 * reasoning are never taken, and neither is the report of a subagent or a job: no call says what it read.
 */
function partRows(
  session: CrushSession, state: ReadState, message: Message, part: Fields, index: number,
): readonly FormRow[] {
  const type = typeOf(part);
  const data = dataOf(part);
  switch (type) {
    case 'text': return textRows(session, message, data, index);
    case 'tool_call': return callOf(state, message, data);
    case 'tool_result': return resultOf(session, state, message, data);
    case 'shell_command': return commandRows(message, data, index);
    case 'finish': return errorRows(message, data, index);
    case 'reasoning': return droppedRow(message, index, 'reasoning');
    case 'image_url': return droppedRow(message, index, 'picture');
    case 'binary':
      return droppedRow(message, index, textOf(data['MIMEType'])?.startsWith('image/') === true ? 'picture' : 'encoded');
    case 'sub_agent_report': return [];
    default: return unknownRow({ ...message.line, bytes: Buffer.byteLength(JSON.stringify(part)) }, `crush.${type}`);
  }
}

/**
 * The rows that one message releases. An open answer waits, as it can still change, and the start of a new try empties
 * it. The results of its calls wait with it, and so does a row that can be written while it streams. A later row with a
 * text, or a later answer, shows that it ended.
 */
function released(session: CrushSession, state: ReadState, message: Message): readonly FormRow[] {
  if (state.held.length > 0 && (answers(message, state.heldCalls) || meanwhile(message))) {
    state.held.push(message);
    return [];
  }
  const ready = state.held;
  state.held = [];
  state.heldCalls.clear();
  if (isOpen(message)) {
    state.held = [message];
    for (const call of callsOf(message)) state.heldCalls.add(call);
  } else ready.push(message);
  return ready.flatMap(one => one.instead ?? one.parts.flatMap((part, index) => partRows(session, state, one, part, index)));
}

/** The stored rows of the wanted messages, by their database and their id. */
function fetchMessages(
  files: readonly string[], id: string, wanted: readonly Listed[],
): Result<ReadonlyMap<string, SqlRow>> {
  const found = new Map<string, SqlRow>();
  for (const [file, path] of files.entries()) {
    const keys = wanted.filter(one => one.from === file).map(one => one.message);
    if (keys.length === 0) continue;
    const rows = fetchByKey(keys, some => page(path, columns => ({ sql: messagesSql(columns, some.length), params: [...some, id] })));
    if (!rows.ok) return rows;
    for (const [key, row] of rows.value) found.set(String(key), row);
  }
  return ok(found);
}

function reader(files: readonly string[], session: CrushSession, list: MessageList): FormRead {
  const groups = groupsOf(list.listed);
  const state: ReadState = { calls: new Map(), searches: new Set(), held: [], heldCalls: new Set() };
  let group = 0;
  let position = 0;
  let partial = list.partial;
  const next = (): Result<FormChunk> => {
    const wanted = groups[group] ?? [];
    group += 1;
    const found = fetchMessages(files, session.nativeId, wanted);
    if (!found.ok) return found;
    const rows: FormRow[] = [];
    let oversize = 0;
    for (const one of wanted) {
      const row = found.value.get(one.message);
      // A message that went away since the list, or that can not be read, makes the read not whole.
      const made = row === undefined ? undefined : messageOf(row, one.message, position);
      position += 1;
      partial ||= made === undefined || made.instead !== undefined;
      if (row?.['parts_fault'] === 'too_large') oversize += 1;
      if (made !== undefined) rows.push(...released(session, state, made));
    }
    const done = group >= groups.length;
    // A held answer is not given, so a stored row of it must not count as gone.
    const all = done && !partial && state.held.length === 0;
    return ok({ rows, files: DATABASE_FILES, oversize, done, ...(all ? { whole: true } : {}) });
  };
  return { fromStart: true, next };
}

export interface CrushOptions {
  /** The databases that hold the session. */
  readonly files: readonly string[];
  readonly id: string;
}

/** The source of one Crush session. It reads the session row here, and the messages at each `open`. */
export function crushSource({ files, id }: CrushOptions): Result<FormSource> {
  const heads = files.map(file => readCrushSession(file, id));
  const found = heads.find(head => head.ok) ?? heads[0] ?? err('NOT_FOUND');
  if (!found.ok) return found;
  const agent: Result<AgentKey> = parseAgentKey('crush');
  if (!agent.ok) return agent;
  const { nativeId, folder, startedAt, parent } = found.value;
  const session: FormSession = {
    agent: agent.value, way: 'reader', nativeId, folder, startedAt: { at: startedAt, exact: true },
    productVersion: null, gitBranch: null, copyOf: null, parent,
  };
  const open = (): Result<FormRead> => {
    const listed = listMessages(files, id);
    return listed.ok ? ok(reader(files, found.value, listed.value)) : listed;
  };
  return ok({ session, reader: CRUSH_READER, open });
}
