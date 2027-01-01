import { isAbsolute, resolve } from 'node:path';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { MAX_BATCH_BYTES } from '../parser/session.js';
import { MAX_LIST_ROWS, compareKeys, fetchByKey, groupsOf, guardedSql } from './database.js';
import type { SqlRow, SqlValue } from './database.js';
import { asOnlyHere } from './form.js';
import type { FormRow } from './form.js';
import { NOTHING, damaged, jsonFields, marksOf, millisOf, taken, text, withoutEmbeddedFiles } from './opencode-read.js';
import type { Line, Place, Query, Said, Taken } from './opencode-read.js';
import { baseRow, callRows, mediaRows, resultRows, summaryRows, textOf, unknownRow, withoutListedSearch } from './rows.js';
import type { RowLine } from './rows.js';
import { fieldsOf } from './tools.js';
import type { Fields } from './tools.js';

/**
 * The rows of one session in the 2.x tables of OpenCode. `session_message` holds a row for each message. The items of an
 * answer are in `data.content` of its row, and from 2.4.0 on in rows of `session_part`. The first write to an old message
 * moves its items there, after the parts that are there, in the same order. So an item keeps one place: the `ordinal` of
 * its part, else the highest ordinal of the message plus one plus its index. A row has the id of its message, and the
 * item of an answer has its place as the part. No mark shows a prompt that a person typed, so no prompt is `typed`.
 */

/** What these rows need of the row of their session. */
export interface SessionFactsV2 {
  readonly id: string;
  /** The folder of the session now. */
  readonly now: string;
  /** True if the session can have another current folder than its own, which its rows do not name. */
  readonly folderUnknown: boolean;
  /** The start of the session in milliseconds. A message from before it was copied from another session. */
  readonly created: number;
  /** True if the prompts of the session can be of a person: no subagent, and not the run command. */
  readonly byPerson: boolean;
}

/** No item has this place or a higher one. The parts of the attachments of the results start here. */
const MAX_PLACE = 1_000_000;
const PARTS_PER_PLACE = 1_000;
/** The first characters of an id hold its time. A row that the copy made has those of the message that it came from. */
const PREFIX_CHARS = 16;
/** The types of the rows that the copy from 1.x adds with ids of its own. */
const MADE_TYPES: ReadonlySet<string | undefined> = new Set(['synthetic', 'system']);
/**
 * Rows that say nothing of their own, and the instructions of a `system` row. The text of a skill is the content of its
 * file.
 */
const SILENT_TYPES: ReadonlySet<string> =
  new Set(['system', 'skill', 'agent-switched', 'model-switched', 'location-switched', 'idle']);
/** The tools that take a `workdir`, with the name of the 1.x line, which a copied call keeps. */
const SHELL_TOOLS: ReadonlySet<string> = new Set(['shell', 'bash']);
/**
 * The folder that the rule for secret files judges a call in when its folder can not be known. It is the one folder
 * whose name makes the rule stricter.
 */
const UNKNOWN_FOLDER = '.docker';
/** A script that calls the tool which changes the current folder. */
const CD_IN_SCRIPT = /(?:\.\s*cd|\[\s*["'`]cd["'`]\s*\])\s*\(/u;
/** The line of a search result that names the file of the lines after it: the other lines of a file start with a space. */
const FOUND_FILE = /^(?! )(.+):$/su;
/** The sources of a synthetic text that stays. Another one can hold output or the content of a file. */
const KEPT_SOURCES: ReadonlySet<unknown> = new Set(['goal']);

// From the session row, so that a session with no message gives a row and a deleted one gives none.
const MESSAGE_LIST_SQL = `SELECT ${text('m.id', 'id')}, ${text('m.type', 'type')}, m.seq AS seq, m.time_created AS at, ` +
  'octet_length(m.data) AS bytes FROM session_v2 v LEFT JOIN session_message m ON m.session_id = v.id WHERE v.id = ?';
const PART_LIST_SQL = `SELECT ${text('p.message_id', 'message')}, p.ordinal AS ordinal, octet_length(p.data) AS bytes ` +
  'FROM session_part p WHERE p.session_id = ?';
// `+session_id` keeps the search on the keys of the lists.
const messagesSql = (count: number): string =>
  `SELECT ${text('id', 'id')}, ${guardedSql('data', 'data', 'json')}, octet_length(data) AS bytes ` +
  `FROM session_message WHERE id IN (${marksOf(count)}) AND +session_id = ?`;
const partsSql = (count: number): string =>
  `WITH wanted(key, message, ordinal) AS (VALUES ${Array<string>(count).fill('(?, ?, ?)').join(', ')}) ` +
  `SELECT w.key AS id, ${guardedSql('p.data', 'data', 'json')} FROM wanted w ` +
  'CROSS JOIN session_part p ON p.message_id = w.message AND p.ordinal = w.ordinal WHERE +p.session_id = ?';

interface Message {
  readonly id: string;
  readonly type: string | undefined;
  readonly seq: bigint;
  readonly bytes: number;
  /** The time of the row in milliseconds, or undefined for one that is no time. */
  readonly at: number | undefined;
}

export interface ListedV2 {
  /** All messages of the session, in their order. */
  readonly messages: readonly Message[];
  /** True if a row has no id or no place in the order, so it is not in the messages. */
  readonly partial: boolean;
}

/** The list of the messages of one session. */
export function listRowsV2(query: Query, session: string): Result<ListedV2> {
  const given = query({ sql: MESSAGE_LIST_SQL, params: [session], most: MAX_LIST_ROWS });
  if (!given.ok) return given;
  if (given.value.rows.length === 0) return err('NOT_FOUND');
  if (given.value.more) return err('INPUT_TOO_LARGE');
  let partial = false;
  const messages = given.value.rows.flatMap(({ id, id_fault: fault, type, seq, bytes, at }) => {
    if (typeof id === 'string' && typeof seq === 'bigint') {
      return [{ id, type: textOf(type), seq, bytes: Number(bytes), at: millisOf(at) }];
    }
    // A session with no message gives one row with no value.
    partial ||= fault !== 'not_text' || bytes !== null;
    return [];
  });
  return ok({ messages: messages.toSorted((a, b) => compareKeys(a.seq, b.seq) || compareKeys(a.id, b.id)), partial });
}

/** One message of the read with the parts to load, by their places. */
interface Unit extends Message {
  readonly parts: readonly number[];
  /** The place of the first item of `data.content`: one above the highest ordinal of the parts. */
  readonly after: number;
  /** The parts over the limit of one message, which are not loaded. */
  readonly over: number;
  /** The bytes of the message row alone. `bytes` counts the loaded parts too. */
  readonly stored: number;
}

interface Part {
  readonly ordinal: number;
  readonly bytes: number;
}

/** The parts of each message, in the order of their places, and true if a row of the list is in none. */
function partList(query: Query, session: string): Result<{ byMessage: ReadonlyMap<string, Part[]>; partial: boolean }> {
  const given = query({ sql: PART_LIST_SQL, params: [session], most: MAX_LIST_ROWS });
  if (!given.ok) return given;
  if (given.value.more) return err('INPUT_TOO_LARGE');
  let partial = false;
  const byMessage = new Map<string, Part[]>();
  for (const { message, ordinal, bytes } of given.value.rows) {
    if (typeof message !== 'string' || typeof ordinal !== 'bigint' || ordinal < 0n || ordinal >= BigInt(MAX_PLACE)) {
      partial = true;
      continue;
    }
    const part = { ordinal: Number(ordinal), bytes: Number(bytes) };
    const held = byMessage.get(message);
    if (held === undefined) byMessage.set(message, [part]);
    else held.push(part);
  }
  for (const parts of byMessage.values()) parts.sort((a, b) => a.ordinal - b.ordinal);
  return ok({ byMessage, partial });
}

/** A message with its parts, as far as they fit into one batch. */
function unitOf(message: Message, parts: readonly Part[]): Unit {
  const loaded: number[] = [];
  let bytes = 0;
  for (const part of parts) {
    if (bytes + part.bytes > MAX_BATCH_BYTES) break;
    bytes += part.bytes;
    loaded.push(part.ordinal);
  }
  return {
    ...message, bytes: message.bytes + bytes, stored: message.bytes, parts: loaded,
    after: (parts.at(-1)?.ordinal ?? -1) + 1, over: parts.length - loaded.length,
  };
}

/** A move of the session: the folder before it and after it, or undefined for one that can not be read. */
interface Move {
  readonly seq: bigint;
  readonly from: string | undefined;
  readonly to: string | undefined;
}

const directoryOf = (location: unknown): string | undefined => textOf(fieldsOf(location)?.['directory']);

function movesOf(query: Query, session: string, messages: readonly Message[]): Result<readonly Move[]> {
  const switches = messages.filter(message => message.type === 'location-switched');
  const found = fetchByKey(switches.map(message => message.id),
    wanted => query({ sql: messagesSql(wanted.length), params: [...wanted, session] }));
  if (!found.ok) return found;
  return ok(switches.map(({ id, seq }) => {
    const data = jsonFields(found.value.get(id)?.['data']);
    return { seq, from: directoryOf(fieldsOf(data?.['previous'])?.['location']), to: directoryOf(data?.['location']) };
  }));
}

/** What one read keeps of the rows before the present one. */
interface ReadState {
  readonly session: SessionFactsV2;
  readonly moves: readonly Move[];
  readonly said: Said;
  /** True after a call that changed the current folder. */
  changed: boolean;
}

/** The folder that the moves give for a place of the session, or undefined for a move that can not be read. */
function movedFolder(moves: readonly Move[], now: string, seq: bigint): string | undefined {
  const last = moves.findLast(move => move.seq < seq);
  return last !== undefined ? last.to : moves.length > 0 ? moves[0]?.from : now;
}

/** The folder that held at a place of the session, or undefined if it can not be known. */
function folderAt({ session, moves, changed }: ReadState, seq: bigint): string | undefined {
  if (session.folderUnknown || changed) return undefined;
  const folder = movedFolder(moves, session.now, seq);
  return folder !== undefined && isAbsolute(folder) ? folder : undefined;
}

/** The facts of one stored message that each of its rows needs. */
interface Context {
  readonly id: string;
  readonly seq: bigint;
  /** True if another message comes after it. */
  readonly later: boolean;
  readonly line: RowLine;
}

/** A call with its folder. With no folder of its own, the rule takes the folder of the session now. */
function placedCall(
  state: ReadState, rows: readonly FormRow[], folder: string, part: number,
): readonly FormRow[] {
  return rows.map(row => (row.type !== 'tool_call' ? row
    : { ...row, part, ...(folder === state.session.now ? {} : { folder }) }));
}

/** The folder of a call: its `workdir`, else the folder that held at its place. */
function callFolder(state: ReadState, seq: bigint, workdir: string | undefined): string {
  const held = folderAt(state, seq);
  if (workdir === undefined) return held ?? UNKNOWN_FOLDER;
  if (isAbsolute(workdir)) return workdir;
  return held === undefined ? UNKNOWN_FOLDER : resolve(held, workdir);
}

/** The result of a tool that ended: its error and its content, never its metadata. */
function outputRows(
  context: Context, line: RowLine, call: Fields, callId: string | undefined, folder: string, place: number,
): Taken {
  const state = fieldsOf(call['state']);
  const failed = state?.['status'] === 'error';
  const content = state?.['content'] ?? (failed ? [] : undefined);
  if ((!failed && state?.['status'] !== 'completed') || !Array.isArray(content)) return damaged(line);
  const blocks = content.map(fieldsOf);
  const texts = blocks.flatMap(block => {
    const said = block?.['type'] === 'text' ? block['text'] : undefined;
    return typeof said === 'string' ? [said] : [];
  });
  const fault = failed ? textOf(fieldsOf(state?.['error'])?.['message']) : undefined;
  const output = [...(fault === undefined ? [] : [fault]), ...texts].join('\n');
  // A search gives lines of the files that it finds, so no argument of the call names them.
  const kept = call['name'] === 'grep' ? withoutListedSearch(output, folder, FOUND_FILE) : output;
  const media = blocks.flatMap(block => (block?.['type'] === 'file'
    ? [{ type: textOf(block['mime'])?.startsWith('image/') === true ? 'image' : 'audio' }] : []));
  const rows = resultRows(line, callId, [{ type: 'text', text: kept }, ...media], context.id).map(row => {
    if (row.type === 'tool_result') return { ...row, part: place };
    return row.type === 'dropped' ? { ...row, part: MAX_PLACE + place * PARTS_PER_PLACE + row.part } : row;
  });
  return taken(rows);
}

/** True for a call that changes the current folder of the session, also from a script. */
const changesFolder = (tool: string | undefined, input: unknown): boolean => tool === 'cd' ||
  (tool === 'execute' && CD_IN_SCRIPT.test(textOf(fieldsOf(input)?.['code']) ?? ''));

/** The call of a tool and its result, which OpenCode keeps in one item. */
function toolRows(state: ReadState, context: Context, line: RowLine, item: Fields, place: number): Taken {
  const call = fieldsOf(item['state']);
  if (call === undefined || textOf(call['status']) === undefined) return damaged(line);
  const ended = fieldsOf(item['time'])?.['completed'] !== undefined;
  // With no later message, a tool that did not end can still run.
  if (!ended && !context.later) return NOTHING;
  const callId = textOf(item['id']);
  const tool = textOf(item['name']);
  // While the model writes it, the input is a text.
  const input = typeof call['input'] === 'string' ? call['input'] : fieldsOf(call['input']);
  const workdir = tool !== undefined && SHELL_TOOLS.has(tool) ? textOf(fieldsOf(input)?.['workdir']) : undefined;
  const folder = callFolder(state, context.seq, workdir);
  // The change holds from the next step on.
  if (changesFolder(tool, input)) state.changed = true;
  const rows = placedCall(state, callRows('opencode', line, callId, tool, input, context.id), folder, place);
  if (rows.some(row => row.type === 'unknown')) return taken(rows, true);
  if (!ended) return taken(rows);
  const result = outputRows(context, line, item, callId, folder, place);
  return taken([...rows, ...result.rows], result.partial);
}

/** One item of an answer. */
function itemRows(state: ReadState, context: Context, item: Fields | undefined, bytes: number, place: number): Taken {
  const line = { ...context.line, bytes };
  if (item === undefined || place >= MAX_PLACE) return damaged(line);
  const type = textOf(item['type']) ?? 'damaged';
  const base = { ...baseRow(line, context.id, place), imported: line.imported };
  if (type === 'text') {
    const said = item['text'];
    if (typeof said !== 'string') return damaged(line);
    // A text starts empty and gets its words one time.
    return said === '' ? NOTHING : taken([{ ...base, type: 'answer', text: said }]);
  }
  if (type === 'reasoning') {
    return fieldsOf(item['time'])?.['completed'] === undefined
      ? NOTHING : taken([{ ...base, type: 'dropped', what: 'reasoning' }]);
  }
  return type === 'tool' ? toolRows(state, context, line, item, place) : taken(unknownRow(line, `opencode.${type}`));
}

/** A prompt, and a marker for each file that is attached to it. */
function userRows(state: ReadState, { id, seq, line }: Context, data: Fields): Taken {
  const said = data['text'];
  if (typeof said !== 'string') return damaged(line);
  const meta = data['metadata'];
  // A prompt that another session sent is not of a person, and neither is one whose facts can not be read.
  const byPerson = state.session.byPerson &&
    (meta === undefined || (fieldsOf(meta) !== undefined && fieldsOf(meta)?.['sessionOrigin'] === undefined));
  const rows: FormRow[] = [];
  if (said !== '') {
    const mark = !byPerson ? 'no' : state.said.said ? 'later' : 'first';
    if (byPerson) state.said.said = true;
    const kept = withoutEmbeddedFiles(said, folderAt(state, seq) ?? UNKNOWN_FOLDER);
    rows.push({ ...baseRow(line, id), type: 'prompt', text: kept, mark, imported: line.imported });
  }
  const files: readonly unknown[] = Array.isArray(data['files']) ? data['files'] : [];
  const pictures = files.filter(file => textOf(fieldsOf(file)?.['mime'])?.startsWith('image/') === true).length;
  return taken([...rows, ...mediaRows(line, id, pictures, files.length - pictures)]);
}

/** A text that the program added to the conversation. */
function noteRows({ id, line }: Context, data: Fields): Taken {
  const said = data['text'];
  if (typeof said !== 'string') return damaged(line);
  if (said === '' || !KEPT_SOURCES.has(fieldsOf(data['metadata'])?.['source'])) return NOTHING;
  return taken([{ ...baseRow(line, id), type: 'note', text: said, imported: line.imported }]);
}

/** A command that the person typed, as a call of the shell and its result. */
function typedRows(state: ReadState, { id, seq, line }: Context, data: Fields): Taken {
  const status = textOf(data['status']);
  const command = textOf(data['command']);
  if (status === undefined || command === undefined) return damaged(line);
  if (status === 'running') return NOTHING;
  const callId = textOf(data['shellID']) ?? id;
  const call = callRows('opencode', line, callId, 'shell', { command }, id);
  const output = fieldsOf(data['output'])?.['output'];
  const result = typeof output === 'string' ? resultRows(line, callId, output, id) : [];
  return taken([...placedCall(state, call, callFolder(state, seq, undefined), 0), ...result]);
}

function compactionRows({ id, line }: Context, data: Fields): Taken {
  const status = textOf(data['status']);
  if (status === undefined) return damaged(line);
  // A compaction that runs or failed has no summary of the session.
  if (status !== 'completed' || data['summary'] === '') return NOTHING;
  const rows = summaryRows(line, id, data['summary']);
  return taken(rows, rows.some(row => row.type === 'unknown'));
}

/** The rows of a message that is no answer. Nothing here throws for a form that the reader does not know. */
function plainRows(state: ReadState, context: Context, type: string, data: Fields): Taken {
  if (type === 'user') return userRows(state, context, data);
  if (type === 'synthetic') return noteRows(context, data);
  if (type === 'shell') return typedRows(state, context, data);
  if (type === 'compaction') return compactionRows(context, data);
  return SILENT_TYPES.has(type) ? NOTHING : taken(unknownRow(context.line, `opencode.${type}`));
}

/** The items of an answer: the rows of `session_part`, then those of `data.content`. */
function answerRows(
  state: ReadState, context: Context, data: Fields, unit: Unit, part: (at: number) => SqlRow | undefined,
): readonly Taken[] {
  const content = data['content'];
  if (!Array.isArray(content)) return [damaged(context.line)];
  const stored = unit.parts.map((ordinal, at) => {
    const row = part(at);
    // A part that went away since the list is left out, so the read is not whole.
    if (row === undefined) return taken([], true);
    if (row['data_fault'] === 'too_large') return taken([], true, 1);
    const bytes = typeof row['data'] === 'string' ? Buffer.byteLength(row['data']) : 0;
    return itemRows(state, context, jsonFields(row['data']), bytes, ordinal);
  });
  const inline = content.map((item: unknown, at) =>
    itemRows(state, context, fieldsOf(item), Buffer.byteLength(JSON.stringify(item)), unit.after + at));
  return [...stored, ...inline, ...(unit.over > 0 ? [taken([], true, unit.over)] : [])];
}

/** The rows of one stored message, or what to give in its place. */
function messageRows(
  state: ReadState, unit: Unit, row: SqlRow | undefined, later: boolean, position: number,
  part: (at: number) => SqlRow | undefined,
): readonly Taken[] {
  if (row === undefined) return [taken([], true)];
  if (row['data_fault'] === 'too_large') return [taken([], true, 1)];
  const data = jsonFields(row['data']);
  const bytes = typeof row['data'] === 'string' ? Buffer.byteLength(row['data']) : 0;
  const unread: RowLine = { time: null, imported: false, start: position, bytes };
  if (data === undefined || unit.type === undefined) return [damaged(unread)];
  const millis = millisOf(fieldsOf(data['time'])?.['created']);
  const context: Context = {
    id: unit.id, seq: unit.seq, later,
    line: {
      ...unread, time: millis === undefined ? null : { at: new Date(millis).toISOString(), exact: true },
      imported: millis !== undefined && millis < state.session.created,
    },
  };
  const rows = unit.type === 'assistant'
    ? answerRows(state, context, data, unit, part) : [plainRows(state, context, unit.type, data)];
  // The row changed since the list, so items can have moved out of it.
  return Number(row['bytes']) === unit.stored ? rows : [...rows, taken([], true)];
}

export interface OptionsV2 {
  /** The ids of the messages that the 1.x tables hold, whose rows the read of those tables gives. */
  readonly copied: ReadonlySet<string>;
  /** True if the database has the table `session_part`. */
  readonly parts: boolean;
  /** The message from which the session is undone. */
  readonly revert: string | undefined;
  /** The ids of the messages that the source of a fork holds now, or undefined for a session with no source. */
  readonly source: ReadonlySet<string> | undefined;
  /** The end of the copy from 1.x, or undefined for a session with no 1.x row and for an end that is not known. */
  readonly copyEnd: number | undefined;
}

/** The messages of one session, by their ids. */
export function idsV2(query: Query, session: string): Result<ReadonlySet<string>> {
  const given = query({
    sql: `SELECT ${text('id', 'id')} FROM session_message WHERE session_id = ?`, params: [session], most: MAX_LIST_ROWS,
  });
  if (!given.ok) return given;
  if (given.value.more) return err('INPUT_TOO_LARGE');
  return ok(new Set(given.value.rows.flatMap(({ id }) => (typeof id === 'string' ? [id] : []))));
}

/** A row of a fork has the id of its source message and a number. With another form of id, the time alone decides. */
const FORKED_ID = /^(msg_.+)_\d+$/u;

/** The rows of a message of a fork, with a mark if the source holds that message no more. */
function judged(made: Taken, id: string, source: ReadonlySet<string> | undefined): Taken {
  const from = FORKED_ID.exec(id)?.[1];
  return source === undefined || from === undefined || source.has(from)
    ? made : { ...made, rows: made.rows.map(asOnlyHere) };
}

export interface PlanV2 {
  /** True if the read has a message. */
  readonly some: boolean;
  /** The folder of each message of the read, as the moves give it. */
  readonly folders: readonly (string | undefined)[];
  line(said: Said, place: Place): Line;
}

/**
 * The messages that only the 2.x tables hold: those after the last one that the 1.x tables hold too, without the rows
 * that the copy made from those. A message from before the end of the copy was in the 1.x tables, so one that they hold
 * no more was undone there.
 */
function laterThan(messages: readonly Message[], copied: ReadonlySet<string>, copyEnd = -1): readonly Message[] {
  const last = messages.findLast(message => copied.has(message.id));
  const made = new Set([...copied].map(id => id.slice(0, PREFIX_CHARS)));
  return messages.filter(message => (last === undefined || message.seq > last.seq) &&
    (message.at === undefined || message.at > copyEnd) &&
    !(MADE_TYPES.has(message.type) && made.has(message.id.slice(0, PREFIX_CHARS))));
}

function lineOf(
  query: Query, state: ReadState, units: readonly Unit[], { first, undoneFrom, partial, source }: {
    readonly first: number; readonly undoneFrom: bigint | undefined; readonly partial: boolean;
    readonly source: ReadonlySet<string> | undefined;
  },
  place: Place,
): Line {
  const groups = groupsOf(units);
  const session = state.session.id;
  let position = 0;
  return {
    partial,
    groups: groups.length,
    read(group, into) {
      const wanted = groups[group] ?? [];
      const messages = fetchByKey(wanted.map(unit => unit.id),
        ids => query({ sql: messagesSql(ids.length), params: [...ids, session] }));
      if (!messages.ok) return messages;
      const keys = wanted.flatMap(unit => unit.parts.map(ordinal => ({ message: unit.id, ordinal })));
      const found = fetchByKey(keys.map((_, at) => String(at)), asked => query({
        sql: partsSql(asked.length),
        params: [...asked.flatMap((key): SqlValue[] => {
          const at = keys[Number(key)];
          return [key, at?.message ?? '', BigInt(at?.ordinal ?? 0)];
        }), session],
      }));
      if (!found.ok) return found;
      let next = 0;
      for (const unit of wanted) {
        const start = next;
        next += unit.parts.length;
        const part = (at: number): SqlRow | undefined => found.value.get(String(start + at));
        if (undoneFrom !== undefined && unit.seq >= undoneFrom) into.undone();
        for (const made of messageRows(state, unit, messages.value.get(unit.id), position < units.length - 1,
          first + position, part)) {
          into.take(place(judged(made, unit.id, source), movedFolder(state.moves, state.session.now, unit.seq)));
        }
        position += 1;
      }
      return ok(undefined);
    },
  };
}

/** The read of the 2.x rows of one session, from the list of its messages and the list of its parts. */
export function planRowsV2(
  query: Query, session: SessionFactsV2, listed: ListedV2, { copied, parts, revert, source, copyEnd }: OptionsV2,
): Result<PlanV2> {
  const messages = laterThan(listed.messages, copied, copyEnd);
  const stored = parts ? partList(query, session.id) : ok({ byMessage: new Map<string, Part[]>(), partial: false });
  if (!stored.ok) return stored;
  const moves = movesOf(query, session.id, messages);
  if (!moves.ok) return moves;
  const units = messages.map(message => unitOf(message, stored.value.byMessage.get(message.id) ?? []));
  const from = {
    first: copied.size, undoneFrom: listed.messages.find(message => message.id === revert)?.seq,
    partial: listed.partial || stored.value.partial, source,
  };
  return ok({
    some: units.length > 0,
    folders: units.map(unit => movedFolder(moves.value, session.now, unit.seq)),
    line: (said, place) => lineOf(query, { session, moves: moves.value, said, changed: false }, units, from, place),
  });
}
