import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { MAX_BATCH_BYTES } from '../parser/session.js';
import { MAX_LIST_ROWS, compareKeys, fetchByKey, groupsOf, guardedSql } from './database.js';
import type { SqlRow, SqlValue } from './database.js';
import { NOTHING, damaged, jsonFields, marksOf, millisOf, taken, text } from './opencode-read.js';
import type { Line, Query, Said, Taken } from './opencode-read.js';
import { baseRow, callRows, resultRows, textOf, unknownRow, withoutListedFiles } from './rows.js';
import type { RowLine } from './rows.js';
import { fieldsOf } from './tools.js';
import type { Fields } from './tools.js';

/**
 * The rows of one session in the 1.x tables of OpenCode: a row for each message and a row for each of its parts.
 * OpenCode changes parts in place and deletes them for a committed undo, so each read is from the start. No mark shows
 * a prompt that a person typed, so no prompt is `typed`.
 */

/** What these rows need of the row of their session. */
export interface SessionFacts {
  readonly id: string;
  /** The folder of the session in these tables, in which these rows ran. */
  readonly cwd: string;
  /** The folder of the session now. It is another one after a move in 2.x. */
  readonly now: string;
  /** The start of the session in milliseconds. A message from before it was copied from another session. */
  readonly created: number;
  /** True if the prompts of the session can be of a person: no subagent, and not the run command. */
  readonly byPerson: boolean;
}

/** The message and the part from which a session is undone. With no part, the whole message is. */
export interface Revert {
  readonly messageID: string;
  readonly partID?: string;
}

/** Parts that the program writes for its own work, or that say again what another part says. */
const SILENT_PARTS: ReadonlySet<string> =
  new Set(['step-start', 'step-finish', 'snapshot', 'patch', 'agent', 'retry', 'compaction']);
/** The text that brings the result of a task in the background. No call says what the task read. */
const DELIVERY = /^<task id="[^"\n]{1,200}" state="(?:running|completed|error)">/u;
/** The first text of a prompt that holds a resource of an MCP server: the other texts hold its content. */
const RESOURCE_READ = 'Reading MCP resource: ';
/** The line of a search result that names the file of the lines after it. */
const FOUND_FILE = /^((?:\/|[A-Za-z]:[\\/]).*):$/gmu;

// From the session row, so that a session with no message gives a row and a deleted one gives none.
const MESSAGE_IDS_SQL = `SELECT ${text('m.id', 'id')}, m.time_created AS at, octet_length(m.data) AS bytes ` +
  'FROM session s LEFT JOIN message m ON m.session_id = s.id WHERE s.id = ?';
const PART_IDS_SQL = `SELECT ${text('p.id', 'id')}, ${text('p.message_id', 'message')}, octet_length(p.data) AS bytes ` +
  'FROM part p WHERE p.session_id = ?';
// `+session_id` keeps the search on the ids of the lists.
const messagesSql = (count: number): string =>
  `SELECT ${text('id', 'id')}, ${guardedSql('data', 'data', 'json')} FROM message ` +
  `WHERE id IN (${marksOf(count)}) AND +session_id = ?`;
const partsSql = (count: number): string =>
  `SELECT ${text('id', 'id')}, ${text('message_id', 'message')}, ${guardedSql('data', 'data', 'json')} FROM part ` +
  `WHERE id IN (${marksOf(count)}) AND +session_id = ?`;

interface Listed {
  readonly id: string;
  readonly bytes: number;
}

/** One message of the list of a session with its parts, in the order of the read. */
interface Unit {
  readonly id: string;
  /** The parts to load, by their ids in order. */
  readonly parts: readonly string[];
  /** The ids of all its parts, also of those that are over the limit of one message. */
  readonly all: readonly string[];
  /** The bytes of the message and of the parts to load. */
  readonly bytes: number;
}

interface Units {
  readonly units: readonly Unit[];
  /** True if a row has no id that can be read, so it is not in the units. */
  readonly partial: boolean;
}

/** The parts of one message, in the order of their ids, as far as they fit into one batch. */
function unitOf(message: Listed, parts: readonly Listed[]): Unit {
  const sorted = parts.toSorted((a, b) => compareKeys(a.id, b.id));
  const loaded: string[] = [];
  let bytes = 0;
  for (const part of sorted) {
    if (bytes + part.bytes > MAX_BATCH_BYTES) break;
    bytes += part.bytes;
    loaded.push(part.id);
  }
  return { id: message.id, parts: loaded, all: sorted.map(part => part.id), bytes: message.bytes + bytes };
}

/** The messages in the order in which OpenCode reads them: by time, then by id. */
function unitsOf(messages: readonly SqlRow[], parts: readonly SqlRow[]): Units {
  let partial = false;
  const byMessage = new Map<string, Listed[]>();
  for (const { id, message, bytes } of parts) {
    if (typeof id !== 'string' || typeof message !== 'string') {
      partial = true;
      continue;
    }
    const held = byMessage.get(message);
    if (held === undefined) byMessage.set(message, [{ id, bytes: Number(bytes) }]);
    else held.push({ id, bytes: Number(bytes) });
  }
  const listed = messages.flatMap(({ id, id_fault: fault, at, bytes }) => {
    if (typeof id === 'string') return [{ id, at: typeof at === 'bigint' ? at : 0n, bytes: Number(bytes) }];
    // A session with no message gives one row with no value.
    partial ||= fault !== 'not_text' || bytes !== null;
    return [];
  });
  const units = listed.toSorted((a, b) => compareKeys(a.at, b.at) || compareKeys(a.id, b.id))
    .map(message => unitOf(message, byMessage.get(message.id) ?? []));
  return { units, partial };
}

/** The first message and part that are undone, by their places. Nothing for a revert that names no present row. */
function boundaryOf(units: readonly Unit[], revert: Revert | undefined): { at: number; part?: string } | undefined {
  if (revert === undefined) return undefined;
  const at = units.findIndex(unit => unit.id === revert.messageID);
  const unit = units[at];
  const { partID } = revert;
  if (unit === undefined) return undefined;
  if (partID === undefined) return { at };
  return unit.all.includes(partID) ? { at, part: partID } : undefined;
}

/** What one read keeps of the messages before the present one. */
interface ReadState {
  readonly said: Said;
  /** The digest of the last prompt, and that of the prompt that an overflow can write again. */
  prompt: string | undefined;
  copied: string | undefined;
}

interface Message {
  readonly person: boolean;
  readonly summary: boolean;
  /** True if the message ended, and true if another message comes after it. */
  readonly ended: boolean;
  readonly later: boolean;
  /** True if a synthetic text of this message can hold the content of a file. */
  readonly withheld: boolean;
  readonly time: RowLine['time'];
  readonly imported: boolean;
  readonly position: number;
}

function textRows(
  session: SessionFacts, state: ReadState, message: Message, line: RowLine, part: Fields, id: string,
): Taken {
  const said = textOf(part['text']);
  const complete = message.person || message.ended || message.later || fieldsOf(part['time'])?.['end'] !== undefined;
  if (said === undefined || !complete) return NOTHING;
  const row = { ...baseRow(line, id), text: said, imported: line.imported };
  if (part['synthetic'] === true) {
    return message.withheld || DELIVERY.test(said) ? NOTHING : taken([{ ...row, type: 'note' }]);
  }
  if (part['ignored'] === true) return taken([{ ...row, type: 'note' }]);
  if (!message.person) return taken([{ ...row, type: message.summary ? 'summary' : 'answer' }]);
  const mark = !session.byPerson ? 'no' : state.said.said ? 'later' : 'first';
  state.said.said = true;
  return taken([{ ...row, type: 'prompt', mark }]);
}

/** The other blocks of a result: a picture, or other encoded data. */
const mediaBlocks = (attachments: unknown): readonly object[] => (Array.isArray(attachments) ? attachments : [])
  .map((one: unknown) => ({ type: textOf(fieldsOf(one)?.['mime'])?.startsWith('image/') === true ? 'image' : 'audio' }));

/** The result of a tool that ended: its output or its error, never its metadata. */
function outputRows(
  session: SessionFacts, line: RowLine, state: Fields, callId: string | undefined, tool: string | undefined, id: string,
): Taken {
  const failed = state['status'] === 'error';
  const output = failed ? textOf(state['error']) ?? '' : state['output'];
  if (typeof output !== 'string') return damaged(line);
  // A search gives lines of the files that it finds, so no argument of the call names them.
  const kept = tool === 'grep' ? withoutListedFiles(output, session.cwd, FOUND_FILE) : output;
  return taken(resultRows(line, callId, [{ type: 'text', text: kept }, ...mediaBlocks(state['attachments'])], id));
}

/** The call of a tool and its result, which OpenCode keeps in one part. */
function toolRows(session: SessionFacts, message: Message, line: RowLine, part: Fields, id: string): Taken {
  const state = fieldsOf(part['state']);
  const status = textOf(state?.['status']);
  if (state === undefined || status === undefined) return damaged(line);
  const ended = status === 'completed' || status === 'error';
  // With no later message, a tool that did not end can still run.
  if (!ended && !message.later) return NOTHING;
  const callId = textOf(part['callID']);
  const tool = textOf(part['tool']);
  const input = fieldsOf(state['input']);
  const workdir = tool === 'bash' ? textOf(input?.['workdir']) : undefined;
  const folder = workdir === undefined ? session.cwd : resolve(session.cwd, workdir);
  // With no folder of its own, the rule takes the folder of the session, which can be another one after a move.
  const own = workdir !== undefined || session.cwd !== session.now;
  const call = callRows('opencode', line, callId, tool, input, id)
    .map(row => (row.type !== 'tool_call' || !own ? row : { ...row, folder }));
  if (call.some(row => row.type === 'unknown')) return taken(call, true);
  if (!ended) return taken(call);
  const result = outputRows(session, line, state, callId, tool, id);
  return taken([...call, ...result.rows], result.partial);
}

function partRows(
  session: SessionFacts, state: ReadState, message: Message, line: RowLine, part: Fields, id: string,
): Taken {
  const type = textOf(part['type']) ?? 'damaged';
  if (type === 'text') return textRows(session, state, message, line, part, id);
  if (type === 'tool') return toolRows(session, message, line, part, id);
  if (SILENT_PARTS.has(type)) return NOTHING;
  const row = { ...baseRow(line, id), imported: line.imported };
  if (type === 'reasoning') {
    const complete = message.ended || message.later || fieldsOf(part['time'])?.['end'] !== undefined;
    return complete ? taken([{ ...row, type: 'dropped', what: 'reasoning' }]) : NOTHING;
  }
  if (type === 'file') {
    const what = textOf(part['mime'])?.startsWith('image/') === true ? 'picture' : 'encoded';
    return taken([{ ...row, type: 'dropped', what }]);
  }
  if (type === 'subtask') {
    const prompt = textOf(part['prompt']);
    return prompt === undefined ? NOTHING : taken([{ ...row, type: 'note', text: prompt }]);
  }
  return taken(unknownRow(line, `opencode.${type}`));
}

/** One stored part of a message. `fields` is undefined for a part that can not be read. */
interface Part {
  readonly id: string;
  readonly row: SqlRow | undefined;
  readonly fields: Fields | undefined;
}

function partOf(found: ReadonlyMap<SqlValue, SqlRow>, message: string, id: string): Part {
  const row = found.get(id);
  // A part that is not there any more, or is of another message now, is gone.
  if (row === undefined || row['message'] !== message) return { id, row: undefined, fields: undefined };
  return { id, row, fields: jsonFields(row['data']) };
}

const isMedia = (mime: string): boolean => mime.startsWith('image/') || mime === 'application/pdf';

/**
 * What a prompt says, in the form in which a copy after an overflow holds it: the same parts, with each picture and
 * each PDF as a text that names it.
 */
function promptDigest(parts: readonly Fields[]): string {
  const said = parts.map(part => {
    const mime = textOf(part['mime']);
    return part['type'] === 'file' && mime !== undefined && isMedia(mime)
      ? ['text', `[Attached ${mime}: ${textOf(part['filename']) ?? 'file'}]`, false, false, null]
      : [part['type'], part['text'] ?? null, part['synthetic'] === true, part['ignored'] === true, part['url'] ?? null];
  });
  return createHash('sha256').update(JSON.stringify(said)).digest('base64');
}

/**
 * True for the copy of the last prompt that OpenCode writes with new ids after the compaction of an overflow. It is the
 * first prompt after that compaction, and it says the same.
 */
function isCopy(state: ReadState, parts: readonly Fields[]): boolean {
  const compaction = parts.find(part => part['type'] === 'compaction');
  if (compaction !== undefined) {
    state.copied = compaction['overflow'] === true ? state.prompt : undefined;
    return false;
  }
  const digest = promptDigest(parts);
  const copy = state.copied === digest;
  state.copied = undefined;
  state.prompt = digest;
  return copy;
}

/** True if a synthetic text of these parts can hold the content of a file: also for a part that can not be read. */
const holdsFile = (parts: readonly Part[]): boolean => parts.some(({ fields }) => fields === undefined ||
  fields['type'] === 'file' || textOf(fields['text'])?.startsWith(RESOURCE_READ) === true);

interface Place {
  readonly position: number;
  readonly later: boolean;
}

/** The facts and the parts of one stored message, or what to give in its place. */
function messageOf(
  session: SessionFacts, unit: Unit, row: SqlRow | undefined, parts: readonly Part[], { position, later }: Place,
): Message | Taken {
  if (row === undefined) return taken([], true);
  if (row['data_fault'] === 'too_large') return taken([], true, 1);
  const data = jsonFields(row['data']);
  const role = data?.['role'];
  const times = fieldsOf(data?.['time']);
  const millis = millisOf(times?.['created']);
  if (data === undefined || (role !== 'user' && role !== 'assistant')) {
    return damaged({ time: null, imported: false, start: position, bytes: unit.bytes });
  }
  return {
    person: role === 'user', summary: data['summary'] === true, ended: times?.['completed'] !== undefined, later,
    withheld: unit.parts.length < unit.all.length || holdsFile(parts), position,
    time: millis === undefined ? null : { at: new Date(millis).toISOString(), exact: true },
    imported: millis !== undefined && millis < session.created,
  };
}

/** The rows of one message, part by part. Nothing here throws for a form that the reader does not know. */
function messageRows(session: SessionFacts, state: ReadState, message: Message, parts: readonly Part[]): readonly Taken[] {
  const { time, imported, position: start } = message;
  if (message.person && isCopy(state, parts.map(part => part.fields ?? {}))) return parts.map(() => NOTHING);
  return parts.map(({ id, row, fields }) => {
    // A part that went away since the list is left out, so the read is not whole.
    if (row === undefined) return taken([], true);
    if (row['data_fault'] === 'too_large') return taken([], true, 1);
    const data = typeof row['data'] === 'string' ? row['data'] : '';
    const line: RowLine = { time, imported, start, bytes: Buffer.byteLength(data) };
    return fields === undefined ? damaged(line) : partRows(session, state, message, line, fields, id);
  });
}

/** The read of the messages of one session, in groups. `followed` is true if rows of the 2.x tables come after them. */
function lineOf(
  query: Query, session: SessionFacts, { units, partial }: Units, revert: Revert | undefined, followed: boolean, said: Said,
): Line {
  const groups = groupsOf(units);
  const boundary = boundaryOf(units, revert);
  const state: ReadState = { said, prompt: undefined, copied: undefined };
  let position = 0;
  const fetch = (sql: (count: number) => string, ids: readonly string[]): Result<ReadonlyMap<SqlValue, SqlRow>> =>
    fetchByKey(ids, wanted => query({ sql: sql(wanted.length), params: [...wanted, session.id] }));

  return {
    partial,
    groups: groups.length,
    read(group, into) {
      const wanted = groups[group] ?? [];
      const messages = fetch(messagesSql, wanted.map(unit => unit.id));
      if (!messages.ok) return messages;
      const parts = fetch(partsSql, wanted.flatMap(unit => unit.parts));
      if (!parts.ok) return parts;
      for (const unit of wanted) {
        const held = unit.parts.map(id => partOf(parts.value, unit.id, id));
        const message = messageOf(session, unit, messages.value.get(unit.id), held,
          { position, later: followed || position < units.length - 1 });
        const made = 'rows' in message ? [message] : messageRows(session, state, message, held);
        made.forEach((one, at) => {
          const id = unit.parts[at];
          // The rows from here on are undone: the boundary is this message, or a part of it that is this one or later.
          if (boundary !== undefined && (position > boundary.at || (position === boundary.at &&
            (boundary.part === undefined || (id !== undefined && compareKeys(id, boundary.part) >= 0))))) into.undone();
          into.take(one);
        });
        if (unit.parts.length < unit.all.length) into.take(taken([], true, unit.all.length - unit.parts.length));
        position += 1;
      }
      return ok(undefined);
    },
  };
}

/** The messages of one session in the 1.x tables, listed. */
export interface PlanV1 {
  /** The ids of the messages, in the order of the read. */
  readonly ids: readonly string[];
  line(followed: boolean, said: Said): Line;
}

/**
 * The read of the 1.x rows of one session, from the list of its messages and the list of its parts. `revertOf` names the
 * point of an undo from the ids of the messages.
 */
export function planRowsV1(
  query: Query, session: SessionFacts, revertOf: (ids: readonly string[]) => Revert | undefined,
): Result<PlanV1> {
  const messages = query({ sql: MESSAGE_IDS_SQL, params: [session.id], most: MAX_LIST_ROWS });
  if (!messages.ok) return messages;
  if (messages.value.rows.length === 0) return err('NOT_FOUND');
  const parts = query({ sql: PART_IDS_SQL, params: [session.id], most: MAX_LIST_ROWS });
  if (!parts.ok) return parts;
  if (messages.value.more || parts.value.more) return err('INPUT_TOO_LARGE');
  const units = unitsOf(messages.value.rows, parts.value.rows);
  const ids = units.units.map(unit => unit.id);
  return ok({ ids, line: (followed, said) => lineOf(query, session, units, revertOf(ids), followed, said) });
}
