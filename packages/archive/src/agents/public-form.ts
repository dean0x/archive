import { ADD_FORM_FIELD, ADD_MAX_INPUT_BYTES, RESERVED_KEYS, SOURCE_KEYS, isAddedAgent, isAgentName } from '@internal/contract';
import type { AddedAgent } from '@internal/contract';
import { normalizeTime } from '../parser/map.js';
import type { FormRow } from './form.js';
import { fitsKeyDepth } from './identity.js';
import { UNKNOWN_USE } from './tools.js';

/**
 * The public form of `archive add`: UTF-8, one JSON object for each line. Line 1 is the session, and the order of the
 * lines is the order of the events. The form is frozen from its first release. It can take more later, never less, so
 * each field that it does not name is refused. A name that is given two times in one object counts with its last value.
 */

export const MAX_ADD_LINES = 5_000;
/** The bytes of one line without its line feed. */
export const MAX_ADD_LINE_BYTES = 256 * 1024;
/** The most characters of `session`, `id`, `call` and `tool`. */
export const MAX_ADD_NAME_CHARS = 200;

/** Each reason of a refusal. A refusal holds no value of the input and no name that the form does not have. */
export const FORM_REASONS = Object.freeze({
  size: 'the input is over 16 MiB',
  lines: 'the input has over 5,000 lines',
  longLine: 'the line is over 256 KiB',
  utf8: 'not UTF-8',
  empty: 'an empty line',
  json: 'not JSON',
  object: 'not a JSON object',
  noLines: 'no line after the session line',
  unknownField: 'a field that the form does not have',
  notHere: 'a field that this line can not have',
  missing: 'the field is missing',
  version: 'not the number 1',
  agentName: 'not an agent name',
  builtIn: 'a built-in or reserved agent name',
  name: 'not 1 to 200 printable characters',
  folder: 'not a folder path',
  kind: 'not a kind of line',
  text: 'not a text',
  surrogate: 'a text with a lone surrogate',
  time: 'not a UTC time',
  typed: 'not true or false',
  input: 'not a value that can be stored',
  repeated: 'the same id and kind as an earlier line',
} as const);
export type FormReason = (typeof FORM_REASONS)[keyof typeof FORM_REASONS];

const FIELDS = [
  ADD_FORM_FIELD, 'agent', 'session', 'folder', 'kind', 'text', 'id', 'time', 'tool', 'call', 'input', 'typed',
] as const;
type Field = (typeof FIELDS)[number];

export interface FormRefusal {
  /** From 1. The session line is line 1. */
  readonly line: number;
  /** A field of the form, or null. */
  readonly field: Field | null;
  readonly reason: FormReason;
}

export interface PublicSession {
  readonly agent: AddedAgent;
  readonly session: string;
  readonly folder: string;
  /** One row for each line after the session line. */
  readonly rows: readonly FormRow[];
  /** The call ids of the tool calls of this input. */
  readonly calls: ReadonlySet<string>;
  /** The number of a cut last line that is left out, else null. */
  readonly cut: number | null;
}

export type PublicForm =
  | { readonly ok: true; readonly value: PublicSession }
  | { readonly ok: false; readonly error: FormRefusal };

type Kind = 'prompt' | 'answer' | 'summary' | 'tool_call' | 'tool_result';
type Fields = Readonly<Record<string, unknown>>;
/** A failed check of one line, before its number is known. */
type Fault = { readonly field: Field | null; readonly reason: FormReason };

const HEAD_FIELDS: readonly Field[] = [ADD_FORM_FIELD, 'agent', 'session', 'folder'];
const LINE_FIELDS: Readonly<Record<Kind, readonly Field[]>> = {
  prompt: ['kind', 'text', 'id', 'time', 'typed'],
  answer: ['kind', 'text', 'id', 'time'],
  summary: ['kind', 'text', 'id', 'time'],
  tool_call: ['kind', 'tool', 'call', 'input', 'id', 'time'],
  tool_result: ['kind', 'call', 'text', 'id', 'time'],
};
const NEEDED: Readonly<Record<Kind, readonly Field[]>> = {
  prompt: ['text'], answer: ['text'], summary: ['text'], tool_call: ['tool', 'call', 'input'], tool_result: ['call', 'text'],
};

// Control, format, line and paragraph separator, and a lone surrogate.
export const NOT_PRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;
const LONE_SURROGATE = /\p{Cs}/u;
const UTC_TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,9})?Z$/u;
const LINE_FEED = 0x0a;

const fault = (reason: FormReason, field: Field | null = null): Fault => ({ field, reason });

const isName = (value: unknown): value is string => typeof value === 'string' && value !== '' &&
  !NOT_PRINTABLE.test(value) && [...value].length <= MAX_ADD_NAME_CHARS;

/** A real moment in UTC that the store can hold. */
function isTime(value: unknown): value is string {
  if (typeof value !== 'string' || !UTC_TIME.test(value) || normalizeTime(value) === undefined) return false;
  // Date.parse moves a day that does not exist into the next month.
  const day = `${value.slice(0, 10)}T00:00:00.000Z`;
  const ms = Date.parse(day);
  return Number.isFinite(ms) && new Date(ms).toISOString() === day;
}

/** The fault of a tool input, or undefined. The key of a row takes only what JSON can write again. */
function inputFault(value: unknown): Fault | undefined {
  if (!fitsKeyDepth(value)) return fault(FORM_REASONS.input, 'input');
  const reason = valueFault(value);
  return reason === undefined ? undefined : fault(reason, 'input');
}

/** The depth of the value is checked before. */
function valueFault(value: unknown): FormReason | undefined {
  if (typeof value === 'string') return LONE_SURROGATE.test(value) ? FORM_REASONS.surrogate : undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? undefined : FORM_REASONS.input;
  if (typeof value !== 'object' || value === null) return undefined;
  for (const [name, member] of Object.entries(value)) {
    const reason = LONE_SURROGATE.test(name) ? FORM_REASONS.surrogate : valueFault(member);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

/** A name that the form does not have, a field of another line, and a field that is missing. */
function shapeFault(fields: Fields, allowed: readonly Field[], needed: readonly Field[]): Fault | undefined {
  for (const name of Object.keys(fields)) {
    const known = FIELDS.find(field => field === name);
    if (known === undefined) return fault(FORM_REASONS.unknownField);
    if (!allowed.includes(known)) return fault(FORM_REASONS.notHere, known);
  }
  const missing = needed.find(field => !Object.hasOwn(fields, field));
  return missing === undefined ? undefined : fault(FORM_REASONS.missing, missing);
}

interface Head {
  readonly agent: AddedAgent;
  readonly session: string;
  readonly folder: string;
}

function headOf(fields: Fields): Head | Fault {
  const shape = shapeFault(fields, HEAD_FIELDS, HEAD_FIELDS);
  if (shape !== undefined) return shape;
  const { [ADD_FORM_FIELD]: version, agent, session, folder } = fields;
  if (version !== 1) return fault(FORM_REASONS.version, ADD_FORM_FIELD);
  if (!isAgentName(agent)) return fault(FORM_REASONS.agentName, 'agent');
  if (!isAddedAgent(agent)) {
    const taken = [...SOURCE_KEYS, ...RESERVED_KEYS].some(key => key === agent);
    return fault(taken ? FORM_REASONS.builtIn : FORM_REASONS.agentName, 'agent');
  }
  if (!isName(session)) return fault(FORM_REASONS.name, 'session');
  if (typeof folder !== 'string' || folder === '') return fault(FORM_REASONS.folder, 'folder');
  if (LONE_SURROGATE.test(folder)) return fault(FORM_REASONS.surrogate, 'folder');
  return { agent, session, folder };
}

function kindOf(fields: Fields): Kind | Fault {
  const shape = shapeFault(fields, FIELDS, ['kind']);
  if (shape !== undefined) return shape;
  const { kind } = fields;
  return typeof kind === 'string' && Object.hasOwn(LINE_FIELDS, kind) ? kind as Kind : fault(FORM_REASONS.kind, 'kind');
}

/** The first value of a line that breaks its rule. */
function lineFault(fields: Fields): Fault | undefined {
  const { text, id, time, tool, call, typed } = fields;
  const has = (field: Field): boolean => Object.hasOwn(fields, field);
  if (has('text') && typeof text !== 'string') return fault(FORM_REASONS.text, 'text');
  if (typeof text === 'string' && LONE_SURROGATE.test(text)) return fault(FORM_REASONS.surrogate, 'text');
  if (has('id') && !isName(id)) return fault(FORM_REASONS.name, 'id');
  if (has('time') && !isTime(time)) return fault(FORM_REASONS.time, 'time');
  if (has('tool') && !isName(tool)) return fault(FORM_REASONS.name, 'tool');
  if (has('call') && !isName(call)) return fault(FORM_REASONS.name, 'call');
  if (has('typed') && typeof typed !== 'boolean') return fault(FORM_REASONS.typed, 'typed');
  return has('input') ? inputFault(fields['input']) : undefined;
}

/**
 * The row of a line. The native id is `id`, else `call`, else none. A prompt has the mark `claimed` also with `typed`:
 * the caller proves nothing, and such a mark never counts as typed.
 */
function rowOf(fields: Fields): FormRow | Fault {
  const kind = kindOf(fields);
  if (typeof kind !== 'string') return kind;
  const broken = shapeFault(fields, LINE_FIELDS[kind], NEEDED[kind]) ?? lineFault(fields);
  if (broken !== undefined) return broken;
  const { id, call, time, text, tool, input } = fields as Partial<Record<Field, string>>;
  const common = {
    nativeId: id ?? call ?? null, part: 0, time: time === undefined ? null : { at: time, exact: true }, sub: null,
    replaces: null, imported: false,
  };
  switch (kind) {
    case 'prompt': return { ...common, type: kind, text: text as string, mark: 'claimed' };
    case 'answer': case 'summary': return { ...common, type: kind, text: text as string };
    case 'tool_call': return {
      ...common, type: kind, callId: call as string, tool: tool as string, use: UNKNOWN_USE, input,
    };
    case 'tool_result': return { ...common, type: kind, callId: call as string, text: text as string };
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}

/** The text of a line. `half` is true if the bytes end inside a character, which only a cut line does. */
function decodeLine(bytes: Uint8Array): { readonly text: string; readonly half: boolean } | undefined {
  // The mark of a byte order stays in the text, so it is not JSON.
  const decoder = () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  try {
    return { text: decoder().decode(bytes), half: false };
  } catch {
    try {
      return { text: decoder().decode(bytes, { stream: true }), half: true };
    } catch {
      return undefined;
    }
  }
}

/** `cut` holds the fault of the line, which counts only for a first line. */
type Parsed = { readonly fields: Fields } | { readonly fault: Fault } | { readonly cut: Fault };

/** `open` is true for a last line with no line feed. Such a line that does not parse is cut. */
function parseLine(bytes: Uint8Array, open: boolean): Parsed {
  if (bytes.length > MAX_ADD_LINE_BYTES) return { fault: fault(FORM_REASONS.longLine) };
  if (bytes.length === 0) return { fault: fault(FORM_REASONS.empty) };
  const decoded = decodeLine(bytes);
  if (decoded === undefined || (decoded.half && !open)) return { fault: fault(FORM_REASONS.utf8) };
  if (decoded.half) return { cut: fault(FORM_REASONS.utf8) };
  let value: unknown;
  try {
    value = JSON.parse(decoded.text);
  } catch {
    return open ? { cut: fault(FORM_REASONS.json) } : { fault: fault(FORM_REASONS.json) };
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? { fields: value as Fields }
    : { fault: fault(FORM_REASONS.object) };
}

/** The bytes of each line, without the line feed. It stops after one line over the limit. */
function splitLines(bytes: Uint8Array): { readonly lines: readonly Uint8Array[]; readonly open: boolean } {
  const lines: Uint8Array[] = [];
  let from = 0;
  while (from < bytes.length && lines.length <= MAX_ADD_LINES) {
    const end = bytes.indexOf(LINE_FEED, from);
    lines.push(bytes.subarray(from, end === -1 ? bytes.length : end));
    if (end === -1) return { lines, open: true };
    from = end + 1;
  }
  return { lines, open: false };
}

/** The line that holds the first byte over the limit of the input. */
function lineOver(bytes: Uint8Array): number {
  let line = 1;
  let at = bytes.indexOf(LINE_FEED);
  while (at !== -1 && at < ADD_MAX_INPUT_BYTES) {
    line += 1;
    at = bytes.indexOf(LINE_FEED, at + 1);
  }
  return line;
}

const refuse = (line: number, { field, reason }: Fault): PublicForm => ({ ok: false, error: { line, field, reason } });

/** The session and the rows of one input, or the first fault of it. It reads and writes nothing else. */
export function parsePublicForm(bytes: Uint8Array): PublicForm {
  if (bytes.length > ADD_MAX_INPUT_BYTES) return refuse(lineOver(bytes), fault(FORM_REASONS.size));
  const { lines, open } = splitLines(bytes);
  if (lines.length > MAX_ADD_LINES) return refuse(MAX_ADD_LINES + 1, fault(FORM_REASONS.lines));

  let head: Head | undefined;
  let cut: number | null = null;
  const rows: FormRow[] = [];
  const calls = new Set<string>();
  const seen = new Set<string>();
  for (const [index, line] of lines.entries()) {
    const number = index + 1;
    const parsed = parseLine(line, open && number === lines.length);
    if ('cut' in parsed) {
      if (number === 1) return refuse(1, parsed.cut);
      cut = number;
    } else if ('fault' in parsed) {
      return refuse(number, parsed.fault);
    } else if (head === undefined) {
      const made = headOf(parsed.fields);
      if ('reason' in made) return refuse(number, made);
      head = made;
    } else {
      const row = rowOf(parsed.fields);
      if ('reason' in row) return refuse(number, row);
      if (row.nativeId !== null) {
        const key = `${row.type}\n${row.nativeId}`;
        if (seen.has(key)) {
          return refuse(number, fault(FORM_REASONS.repeated, Object.hasOwn(parsed.fields, 'id') ? 'id' : 'call'));
        }
        seen.add(key);
      }
      if (row.type === 'tool_call') calls.add(row.callId);
      rows.push(row);
    }
  }
  // With no line there is nothing to store.
  return head === undefined || rows.length === 0
    ? refuse(1, fault(FORM_REASONS.noLines))
    : { ok: true, value: { ...head, rows, calls, cut } };
}
