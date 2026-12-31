import { createHash } from 'node:crypto';
import { err, ok, parseAgentKey, parseJson } from '@internal/contract';
import type { AgentKey, Result } from '@internal/contract';
import { LISTED_FILE_DROP } from '../redact/secret-files.js';
import {
  DATABASE_FILES, MAX_ID_CHARS, MAX_LIST_ROWS, belowUnlistedSql, compareKeys, fetchByKey, groupsOf, guardedSql,
  listSessions, listedFolder, readDatabasePage,
} from './database.js';
import type { DatabasePage, PageQuery, SessionList, SqlRow, SqlValue, TableSet } from './database.js';
import { asOnlyHere } from './form.js';
import type { FormChunk, FormRead, FormRow, FormSession, FormSource } from './form.js';
import { baseRow, callRows, isListedAddress, resultRows, textOf, unknownRow, withoutListedFiles } from './rows.js';
import type { RowLine } from './rows.js';
import { fieldsOf } from './tools.js';
import type { Fields } from './tools.js';

/**
 * The reader of the Goose database. One database holds each session: a row for each session, and a row for each message
 * with its parts as a JSON list. Goose deletes rows and writes them again for an edit, a clear and a compaction, so each
 * read is from the start. No mark shows a prompt that a person typed, so no prompt is `typed`.
 */

/** The version of this reader. A change of the rows that it gives needs a new one. */
export const GOOSE_READER = '1';
/** A time of a message above this number is in milliseconds. */
const MAX_SECONDS = 10_000_000_000n;
/** What a round counts for one message. The size of the database says nothing of one session. */
const ROW_BYTES = 4 * 1024;
const MAX_ROWID = 9_223_372_036_854_775_807n;
/** The row numbers of the parts of one result, apart from those of the parts of its message. */
const MEDIA_SLOTS = 1_024;

/** No person asked for a session of the first type, and the second one holds the history of a shell. */
const UNLISTED_TYPES: ReadonlySet<SqlValue> = new Set(['hidden', 'terminal']);
const PERSON_TYPES: ReadonlySet<SqlValue> = new Set(['user', 'acp']);
/** Notices of the program, the old form of a question for permission, and an error of the model provider. */
const SILENT_PARTS: ReadonlySet<string> = new Set(['systemNotification', 'toolConfirmationRequest', 'error']);
const QUESTIONS: ReadonlySet<unknown> =
  new Set(['toolConfirmation', 'toolConfirmationResponse', 'elicitation', 'elicitationResponse']);
const DROPPED_PARTS: ReadonlyMap<string, 'picture' | 'encoded' | 'reasoning'> = new Map([
  ['image', 'picture'], ['document', 'encoded'], ['thinking', 'reasoning'], ['redactedThinking', 'reasoning'],
] as const);
/** The start of the text that brings the answer of a subagent. No call says what the subagent read. */
const DELIVERY = /^Subagent [A-Za-z0-9_-]{1,128} (?:completed|failed|was cancelled)\b/u;
/** A file that a client puts into a prompt: as an embedded resource, or as a linked file that Goose read. */
const RESOURCE = /--- Resource: ([^\n]*?) ---\n/gu;
const RESOURCE_END = '\n---';
const LINKED = /(?:^|\n\n)# ([^\n]+)\n```\n/gu;
const LINKED_END = '\n```';
const UTC_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/u;
const ZONED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
/** The id of a listed session: the id in the database, `@`, and the whole seconds of its start. */
const LISTED_ID = /^(.*)@(\d+)$/su;

/** Schema 7 up to 18. The parent column came with schema 15. */
const SETS: readonly TableSet[] = [{
  sessions: {
    columns: ['id', 'session_type', 'working_dir', 'created_at', 'updated_at', 'recipe_json'],
    optional: ['parent_session_id'],
  },
  messages: ['id', 'message_id', 'session_id', 'role', 'content_json', 'created_timestamp', 'metadata_json'],
}];

const text = (column: string, as: string): string => guardedSql(column, as, 'text');
/** The time of a message in seconds, or null for a value that is no time. */
const seconds = (column: string): string =>
  `CASE WHEN typeof(${column}) <> 'integer' OR ${column} < 0 THEN NULL WHEN ${column} > ${MAX_SECONDS} ` +
  `THEN ${column} / 1000 ELSE ${column} END`;

/** True in SQL for a parent `a` that the list leaves out. A type that can not be read can be one of these. */
const UNLISTED_SQL = "(typeof(a.session_type) <> 'text' OR a.session_type IN " +
  `(${[...UNLISTED_TYPES].map(type => `'${String(type)}'`).join(', ')}))`;
/** `below` marks a session below one that is not listed. A database with no parent column names no parent. */
const listSql = (columns: ReadonlySet<string>): string =>
  `SELECT s.rowid AS at, ${text('s.id', 'id')}, ${text('s.session_type', 'type')}, ` +
  `${text('s.created_at', 'created')}, ${text('s.updated_at', 'updated')}, ${text('s.working_dir', 'cwd')}, ` +
  '(SELECT MAX(m.id) FROM messages m WHERE m.session_id = s.id) AS last, ' +
  '(SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS messages' +
  (columns.has('sessions.parent_session_id')
    ? `, ${belowUnlistedSql('sessions', 'parent_session_id', 's.parent_session_id', UNLISTED_SQL)} AS below` : '') +
  ' FROM sessions s WHERE s.rowid <= ? ORDER BY s.rowid DESC';
const sessionSql = (columns: ReadonlySet<string>): string =>
  `SELECT ${text('session_type', 'type')}, ${text('working_dir', 'cwd')}, ${text('created_at', 'created')}, ` +
  'recipe_json IS NULL AS no_recipe' +
  (columns.has('sessions.parent_session_id')
    ? `, parent_session_id IS NULL AS no_parent, ${text('parent_session_id', 'parent')}` : '') +
  ' FROM sessions WHERE id = ?';
const CREATED_SQL = `SELECT ${text('created_at', 'created')} FROM sessions WHERE id = ?`;
const EARLIER_SQL =
  `SELECT EXISTS (SELECT 1 FROM messages WHERE session_id = ? AND ${seconds('created_timestamp')} < ?) AS found`;
// `CROSS JOIN` keeps this order, so each step goes by an index.
const SOURCES_SQL = `SELECT ${text('s.id', 'id')}, ${text('s.created_at', 'created')} FROM messages m ` +
  'CROSS JOIN messages o ON o.message_id = m.message_id CROSS JOIN sessions s ON s.id = o.session_id ' +
  `WHERE m.session_id = ? AND ${seconds('m.created_timestamp')} < ? AND m.message_id <> '' ` +
  'AND o.session_id <> m.session_id';
// The messages of a copy that its source holds now. `+o.session_id` keeps the search on the index of the message ids.
const HELD_SQL = "SELECT m.id AS id FROM messages m WHERE m.session_id = ? AND m.message_id <> '' " +
  'AND EXISTS (SELECT 1 FROM messages o WHERE o.message_id = m.message_id AND +o.session_id = ?)';
// From the session row, so that a session with no message gives a row and a deleted one gives none.
const IDS_SQL = `SELECT ${text('s.created_at', 'created')}, m.id AS id, m.created_timestamp AS at, ` +
  'IFNULL(octet_length(m.content_json), 0) + IFNULL(octet_length(m.metadata_json), 0) AS bytes ' +
  'FROM sessions s LEFT JOIN messages m ON m.session_id = s.id WHERE s.id = ?';
// `+session_id` keeps the search on the row ids of the list.
const messagesSql = (count: number): string =>
  `SELECT id, ${text('message_id', 'message')}, ${text('role', 'role')}, ${guardedSql('content_json', 'content', 'json')}, ` +
  `${guardedSql('metadata_json', 'meta', 'json')}, created_timestamp AS at FROM messages ` +
  `WHERE id IN (${Array<string>(count).fill('?').join(', ')}) AND +session_id = ?`;

/** One page of the database. A database with neither table is not one of Goose. */
function page(path: string, query: (columns: ReadonlySet<string>) => PageQuery): Result<DatabasePage> {
  const read = readDatabasePage(path, SETS, (tables, columns) => (tables.has('sessions') ? query(columns) : undefined));
  return read.ok && !read.value.tables.has('sessions') ? err('BAD_INPUT') : read;
}

const rowsOf = (path: string, sql: string, params: readonly SqlValue[], most?: number): Result<DatabasePage> =>
  page(path, () => ({ sql, params, ...(most === undefined ? {} : { most }) }));

/** The whole seconds since 1970 of a time of a session, or undefined. A time with no zone is UTC. */
function secondsOf(value: SqlValue | undefined): number | undefined {
  if (typeof value !== 'string') return undefined;
  const given = UTC_TIME.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const found = ZONED_TIME.test(given) ? Math.floor(Date.parse(given) / 1000) : Number.NaN;
  return found >= 0 ? found : undefined;
}

export interface GooseEntry {
  /** The id in the database with the start time, so that an id that comes back is another session. */
  readonly id: string;
  /** Changes when a message or the session row is written or deleted. Compare it as "not equal". */
  readonly signal: string;
  /** The measure of the session for the limit of a round. */
  readonly bytes: number;
  readonly changedMs: number;
  /** The folder of the session now. */
  readonly folder?: string;
}

function entryOf({ id, type, created, updated, cwd, last, messages, below }: SqlRow): GooseEntry | null | undefined {
  if (below === 1n || UNLISTED_TYPES.has(type ?? null)) return null;
  // A type that can not be read can be one that is not listed.
  if (typeof id !== 'string' || id === '' || id.length > MAX_ID_CHARS || typeof type !== 'string') return undefined;
  const start = secondsOf(created);
  const count = Number(messages);
  return {
    // With no start time, its start gives `BAD_INPUT`.
    id: start === undefined ? id : `${id}@${start}`,
    signal: JSON.stringify([updated, String(last), count]),
    bytes: count * ROW_BYTES,
    changedMs: (secondsOf(updated) ?? 0) * 1000,
    ...listedFolder(cwd),
  };
}

/** The newest sessions of the database, at most `most`. A database that is not there holds none. */
export function listGooseSessions(path: string, most: number): Result<SessionList<GooseEntry>> {
  return listSessions(most, {
    first: MAX_ROWID,
    page: most => page(path, columns => ({ sql: listSql(columns), params: [most] })),
    after: ({ at }) => (typeof at === 'bigint' ? at - 1n : undefined),
    entryOf,
  });
}

export interface GooseSession {
  readonly nativeId: string;
  /** The id in the database, and the whole seconds of its start. */
  readonly id: string;
  readonly created: number;
  readonly cwd: string;
  readonly startedAt: string;
  /** True for a session of a person with no recipe: its prompts can be of the person. */
  readonly byPerson: boolean;
  readonly parent: string | null;
  readonly copyOf: string | null;
  /** True if it comes from a session that it gives no id of. */
  readonly unnamedParent: boolean;
}

/**
 * The native id of the session of this id, or null if it has no row with a start time. A session that started after
 * `latest` is another one, which got the id of a deleted one.
 */
function nativeIdOf(path: string, id: string, latest: number): Result<string | null> {
  if (id === '' || id.length > MAX_ID_CHARS) return ok(null);
  const given = rowsOf(path, CREATED_SQL, [id]);
  if (!given.ok) return given;
  const start = secondsOf(given.value.rows[0]?.['created']);
  return ok(start === undefined || start > latest ? null : `${id}@${start}`);
}

/**
 * The oldest of the older sessions that hold a message id of a row from before the start of this one. Goose names no
 * source for a copy and keeps the message ids.
 */
function copyOfSession(path: string, id: string, created: number): Result<{ copied: boolean; copyOf: string | null }> {
  const earlier = rowsOf(path, EARLIER_SQL, [id, created]);
  if (!earlier.ok) return earlier;
  if (earlier.value.rows[0]?.['found'] !== 1n) return ok({ copied: false, copyOf: null });
  // A match for each old message and each session that holds it, so more than one page of them.
  const given = rowsOf(path, SOURCES_SQL, [id, created], MAX_LIST_ROWS);
  if (!given.ok) return given;
  let oldest: { readonly start: number; readonly id: string } | undefined;
  for (const row of given.value.rows) {
    const start = secondsOf(row['created']);
    const other = row['id'];
    if (start === undefined || typeof other !== 'string' || start >= (oldest?.start ?? created)) continue;
    oldest = { start, id: other };
  }
  return ok({ copied: true, copyOf: oldest === undefined ? null : `${oldest.id}@${oldest.start}` });
}

/** The session row of a listed session and what it comes from, and nothing else of it. */
export function readGooseSession(path: string, listed: string): Result<GooseSession> {
  const [, id, at] = LISTED_ID.exec(listed) ?? [];
  if (id === undefined) return err('BAD_INPUT');
  const given = page(path, columns => ({ sql: sessionSql(columns), params: [id] }));
  if (!given.ok) return given;
  const [row] = given.value.rows;
  if (row === undefined) return err('NOT_FOUND');
  const created = secondsOf(row['created']);
  const { type, cwd } = row;
  if (created === undefined || typeof cwd !== 'string') return err('BAD_INPUT');
  // An id that Goose gave again after a delete is another session.
  if (String(created) !== at) return err('NOT_FOUND');
  const named = type === 'sub_agent' || row['no_parent'] === 0n;
  const parent = typeof row['parent'] === 'string' ? nativeIdOf(path, row['parent'], created) : ok(null);
  if (!parent.ok) return parent;
  const copy = copyOfSession(path, id, created);
  if (!copy.ok) return copy;
  const { copied, copyOf } = copy.value;
  return ok({
    nativeId: listed, id, created, cwd, startedAt: new Date(created * 1000).toISOString(),
    byPerson: PERSON_TYPES.has(type ?? null) && row['no_recipe'] === 1n,
    parent: parent.value, copyOf,
    unnamedParent: (named && parent.value === null) || (copied && copyOf === null),
  });
}

/** One message of the list of a session. */
interface Listed {
  readonly id: bigint;
  readonly at: bigint;
  readonly bytes: number;
}

/** The messages of a session in the order in which Goose reads them: by time, then by row number. */
function listMessages(path: string, session: GooseSession): Result<readonly Listed[]> {
  const given = rowsOf(path, IDS_SQL, [session.id], MAX_LIST_ROWS);
  if (!given.ok) return given;
  const [first] = given.value.rows;
  if (first === undefined || secondsOf(first['created']) !== session.created) return err('NOT_FOUND');
  if (given.value.more) return err('INPUT_TOO_LARGE');
  const listed = given.value.rows.flatMap(({ id, at, bytes }) => (typeof id === 'bigint'
    ? [{ id, at: typeof at === 'bigint' ? at : 0n, bytes: Number(bytes) }] : []));
  return ok(listed.toSorted((a, b) => compareKeys(a.at, b.at) || compareKeys(a.id, b.id)));
}

/** What one read keeps of the messages before the present one. */
interface ReadState {
  /** For each message id, the count of the messages with it. */
  readonly seen: Map<string, number>;
  /** The digests of the messages that a compaction can write again. */
  readonly prompts: Set<string>;
  summarised: boolean;
  said: boolean;
}

interface Message {
  readonly line: RowLine;
  readonly nativeId: string | null;
  readonly person: boolean;
  readonly visible: boolean;
  readonly summary: boolean;
  /** True if no message comes after it. */
  readonly last: boolean;
  readonly parts: readonly Fields[];
}

/** The rows of one message. `partial` is true if a part of the message is not in them. */
interface Taken {
  readonly rows: readonly FormRow[];
  readonly oversize: number;
  readonly partial: boolean;
}

const taken = (rows: readonly FormRow[], partial = false, oversize = 0): Taken => ({ rows, partial, oversize });

/** The row id of a message: its message id, with a number for each later message of the same id. */
function rowId({ seen }: ReadState, message: SqlValue | undefined): string | null {
  if (typeof message !== 'string' || message === '') return null;
  const count = (seen.get(message) ?? 0) + 1;
  seen.set(message, count);
  return count === 1 ? message : `${message}#${count}`;
}

/** False for a part that is marked for the other side only. */
function isFor(part: Fields, side: 'user' | 'assistant'): boolean {
  const audience = fieldsOf(part['annotations'])?.['audience'];
  return !Array.isArray(audience) || audience.includes(side);
}

const isToolPart = (part: Fields): boolean => part['type'] === 'toolRequest' || part['type'] === 'toolResponse';

/**
 * True for the hidden copy of an earlier prompt that a compaction writes after its summary. It holds the parts of the
 * prompt that the model sees.
 */
function isCopy(state: ReadState, marks: Fields, parts: readonly Fields[]): boolean {
  if (marks['compactionSummary'] === true || marks['hideResponse'] === true || parts.some(isToolPart)) return false;
  const sent = parts.filter(part => isFor(part, 'assistant'));
  if (sent.length === 0) return false;
  const digest = createHash('sha256').update(JSON.stringify(sent)).digest('base64');
  if (marks['userVisible'] === false && state.summarised && state.prompts.has(digest)) return true;
  state.prompts.add(digest);
  return false;
}

function textRows(session: GooseSession, state: ReadState, message: Message, part: Fields, index: number): readonly FormRow[] {
  const said = textOf(part['text']);
  const { line, nativeId, person, visible, summary } = message;
  if (said === undefined || (person && DELIVERY.test(said))) return [];
  const kept = person
    ? withoutListedFiles(withoutListedFiles(said, session.cwd, RESOURCE, RESOURCE_END), session.cwd, LINKED, LINKED_END)
    : said;
  const row = { ...baseRow(line, '', index), nativeId, text: kept, imported: line.imported };
  if (summary) return [{ ...row, type: 'summary' }];
  if (!visible || (person && (message.parts.some(isToolPart) || !isFor(part, 'user')))) return [{ ...row, type: 'note' }];
  if (!person) return [{ ...row, type: 'answer' }];
  const mark = !session.byPerson ? 'no' : state.said ? 'later' : 'first';
  state.said = true;
  return [{ ...row, type: 'prompt', mark }];
}

function requestRows({ line, nativeId, last, parts }: Message, part: Fields, index: number): readonly FormRow[] {
  const callId = textOf(part['id']);
  // A call with no result and no later message is not complete yet.
  if (last && !parts.some(other => other['type'] === 'toolResponse' && other['id'] === callId)) return [];
  const call = fieldsOf(part['toolCall']);
  const value = call?.['status'] === 'success' ? fieldsOf(call['value']) : undefined;
  const given = value?.['arguments'] ?? null;
  const input = value === undefined ? undefined : given ?? {};
  // A call of an inner agent has a title for its name, which can hold the path of a file.
  const titled = fieldsOf(part['_meta'])?.['goose.external_dispatch'] === true;
  // With no arguments, nothing shows what the call read. A call of Goose itself can have an empty set of them.
  const withheld = given === null || (titled && Object.keys(fieldsOf(given) ?? {}).length === 0);
  const marks = { ...(titled ? { titled } : {}), ...(withheld ? { withheld } : {}) };
  return callRows('goose', line, callId, textOf(value?.['name']), input, callId)
    .map(row => (row.type === 'unknown' ? row : { ...row, ...marks, nativeId, part: index }));
}

/** A file that a result embeds, as a text block. The text of a listed file, or of a file with no address, goes. */
function embedded(block: unknown, cwd: string): unknown {
  const fields = fieldsOf(block);
  if (fields?.['type'] !== 'resource') return block;
  const resource = fieldsOf(fields['resource']);
  const said = resource?.['text'];
  // A block with no text holds encoded data.
  if (typeof said !== 'string') return { type: 'audio' };
  const uri = textOf(resource?.['uri']);
  return { type: 'text', text: uri === undefined || isListedAddress(uri, cwd) ? LISTED_FILE_DROP : said };
}

/** The result of one call: its content, never its structured copy. */
function responseRows(session: GooseSession, message: Message, part: Fields, index: number): readonly FormRow[] {
  const { line, nativeId, parts } = message;
  const callId = textOf(part['id']);
  const result = fieldsOf(part['toolResult']);
  const content = result?.['status'] === 'success' ? fieldsOf(result['value'])?.['content']
    : result?.['status'] === 'error' ? textOf(result['error']) ?? '' : undefined;
  const blocks = Array.isArray(content) ? content.map(block => embedded(block, session.cwd)) : content;
  return resultRows(line, callId, blocks, callId).map(row => {
    if (row.type === 'unknown') return row;
    return { ...row, nativeId, part: row.type === 'tool_result' ? index : parts.length + index * MEDIA_SLOTS + row.part };
  });
}

function partRows(session: GooseSession, state: ReadState, message: Message, part: Fields, index: number): readonly FormRow[] {
  const { line, nativeId } = message;
  const type = textOf(part['type']) ?? 'damaged';
  if (type === 'text') return textRows(session, state, message, part, index);
  if (type === 'toolRequest') return requestRows(message, part, index);
  if (type === 'toolResponse') return responseRows(session, message, part, index);
  if (SILENT_PARTS.has(type) || (type === 'actionRequired' && QUESTIONS.has(fieldsOf(part['data'])?.['actionType']))) return [];
  const what = DROPPED_PARTS.get(type);
  if (what !== undefined) {
    return [{ ...baseRow(line, '', index), nativeId, type: 'dropped', what, imported: line.imported }];
  }
  return unknownRow({ ...line, bytes: Buffer.byteLength(JSON.stringify(part)) }, `goose.${type}`);
}

/** The time of a message in milliseconds: Goose stores seconds, and milliseconds above a limit. */
function millisOf(value: SqlValue | undefined): number | undefined {
  if (typeof value !== 'bigint' || value < 0n) return undefined;
  const millis = Number(value > MAX_SECONDS ? value : value * 1000n);
  return Number.isNaN(new Date(millis).getTime()) ? undefined : millis;
}

/**
 * The rows of one message of a session. `held` says if the source of a copy holds the message now. Nothing here throws
 * for a form that the reader does not know.
 */
function messageRows(
  session: GooseSession, state: ReadState, row: SqlRow, position: number, last: boolean, held: boolean | undefined,
): Taken {
  const nativeId = rowId(state, row['message']);
  const millis = millisOf(row['at']);
  const stored = typeof row['content'] === 'string' ? row['content'] : '';
  const line: RowLine = {
    time: millis === undefined ? null : { at: new Date(millis).toISOString(), exact: true },
    // A copy and an import keep the times of their source. A row that the source holds can be of the second of the start.
    imported: millis !== undefined && millis < (session.created + (held === true ? 1 : 0)) * 1000,
    start: position, bytes: Buffer.byteLength(stored),
  };
  if (row['content_fault'] === 'too_large') return taken([], true, 1);
  const content = parseJson(stored);
  const role = row['role'];
  if (!content.ok || !Array.isArray(content.value) || (role !== 'user' && role !== 'assistant')) {
    return taken(unknownRow(line, 'goose.damaged'), true);
  }
  // Metadata that is null or can not be read means that the message is visible.
  const given = typeof row['meta'] === 'string' ? parseJson(row['meta']) : undefined;
  const marks = (given?.ok === true ? fieldsOf(given.value) : undefined) ?? {};
  if (marks['turnContext'] === true) return taken([]);
  const parts = (content.value as readonly unknown[]).map(part => fieldsOf(part) ?? {});
  const person = role === 'user';
  if (person && isCopy(state, marks, parts)) return taken([]);
  const summary = marks['compactionSummary'] === true;
  state.summarised ||= summary;
  const message: Message = { line, nativeId, person, visible: marks['userVisible'] !== false, summary, last, parts };
  return taken(parts.flatMap((part, index) => partRows(session, state, message, part, index)));
}

/** The row numbers of the messages that the source of a copy holds now, or undefined for a session with no source. */
function heldBySource(path: string, { id, copyOf }: GooseSession): Result<ReadonlySet<SqlValue> | undefined> {
  const source = copyOf === null ? undefined : LISTED_ID.exec(copyOf)?.[1];
  if (source === undefined) return ok(undefined);
  const given = rowsOf(path, HELD_SQL, [id, source], MAX_LIST_ROWS);
  if (!given.ok) return given;
  return given.value.more ? err('INPUT_TOO_LARGE') : ok(new Set(given.value.rows.map(row => row['id'] ?? null)));
}

function reader(
  path: string, session: GooseSession, listed: readonly Listed[], held: ReadonlySet<SqlValue> | undefined,
): FormRead {
  const groups = groupsOf(listed);
  const state: ReadState = { seen: new Map(), prompts: new Set(), summarised: false, said: false };
  let group = 0;
  let position = 0;
  let partial = false;
  const next = (): Result<FormChunk> => {
    const wanted = groups[group] ?? [];
    group += 1;
    const found = fetchByKey(wanted.map(one => one.id), ids =>
      rowsOf(path, messagesSql(ids.length), [...ids, session.id]));
    if (!found.ok) return found;
    const rows: FormRow[] = [];
    let oversize = 0;
    for (const one of wanted) {
      const row = found.value.get(one.id);
      // With no source or no message id, the time of a row alone decides.
      const named = typeof row?.['message'] === 'string' && row['message'] !== '';
      const holds = named ? held?.has(one.id) : undefined;
      // A message that went away since the list is left out, so the read is not whole.
      const made = row === undefined ? taken([], true)
        : messageRows(session, state, row, position, position === listed.length - 1, holds);
      position += 1;
      rows.push(...(holds === false ? made.rows.map(asOnlyHere) : made.rows));
      oversize += made.oversize;
      partial ||= made.partial;
    }
    const done = group >= groups.length;
    return ok({ rows, files: DATABASE_FILES, oversize, done, ...(done && !partial ? { whole: true } : {}) });
  };
  return { fromStart: true, next };
}

export interface GooseOptions {
  readonly file: string;
  /** The id of the listed session. */
  readonly id: string;
}

/** The source of one Goose session. It reads the session row here, and the messages at each `open`. */
export function gooseSource({ file, id }: GooseOptions): Result<FormSource> {
  const found = readGooseSession(file, id);
  if (!found.ok) return found;
  const agent: Result<AgentKey> = parseAgentKey('goose');
  if (!agent.ok) return agent;
  const { nativeId, cwd, startedAt, parent, copyOf } = found.value;
  const session: FormSession = {
    agent: agent.value, way: 'reader', nativeId, folder: cwd, startedAt: { at: startedAt, exact: true },
    productVersion: null, gitBranch: null, copyOf: copyOf === null ? null : { agent: agent.value, nativeId: copyOf }, parent,
  };
  const open = (): Result<FormRead> => {
    const listed = listMessages(file, found.value);
    if (!listed.ok) return listed;
    const held = heldBySource(file, found.value);
    return held.ok ? ok(reader(file, found.value, listed.value, held.value)) : held;
  };
  return ok({ session, reader: GOOSE_READER, open });
}
