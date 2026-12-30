import { basename } from 'node:path';
import { err, isStoredNativeId, ok, parseAgentKey } from '@internal/contract';
import type { AgentKey, Result, SourceOffsets } from '@internal/contract';
import { MAX_BATCH_BYTES } from '../parser/session.js';
import { readLineBefore } from '../parser/source-reader.js';
import type { SourceLine } from '../parser/source-reader.js';
import { LISTED_FILE_DROP, judgeAgentUse } from '../redact/secret-files.js';
import type { FormChunk, FormFile, FormRead, FormRow, FormSession, FormSource } from './form.js';
import { openLineFile } from './lines.js';
import type { LineFile } from './lines.js';
import { baseRow, contentOf, mediaRows, parsedLine, placeOf, textOf, unknownRow } from './rows.js';
import type { RowLine } from './rows.js';
import { fieldsOf, toolUseOf } from './tools.js';
import type { Fields } from './tools.js';

/**
 * The reader of Pi session files. One file is one session. Its first line is the header, and each other line is an entry
 * of a tree: it names its parent. Pi takes the last entry of the file as the leaf of the tree when it loads a session, so
 * the present branch is that entry and each entry above it. No row of Pi shows that a person typed a prompt, and no row
 * shows a headless run, so no prompt is `typed`.
 */

/** The version of this reader. A change of the rows that it gives needs a new one. */
export const PI_READER = '1';
/** The first format has entries with no id and no parent. Pi writes such a file again when it opens it. */
const FORMATS: ReadonlySet<unknown> = new Set([2, 3]);
const MAX_ID_CHARS = 200;
const MAX_ENTRIES = 1_000_000;
/** The most attached files of one message that are judged. A message with more counts as one with a listed file. */
const MAX_ATTACHED = 1_000;
/** The name that Pi gives a session file: its time, then the id of the session. */
const SESSION_FILE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_([A-Za-z0-9](?:[A-Za-z0-9._-]{0,198}[A-Za-z0-9])?)\.jsonl$/u;
/** Entries that say nothing for us: settings, costs, the state of extensions, names, and edits of what the model sees. */
const SILENT_ENTRIES: ReadonlySet<string> = new Set([
  'model_change', 'thinking_level_change', 'usage', 'custom', 'label', 'session_info', 'context_edit',
]);
const SKILL_BLOCK = '<skill ';
const ATTACHED = /<file name="([^"]*)">/gu;
const ATTACHED_END = '</file>';
/** A command that the person runs has a row of its own. It runs in the shell of this tool. */
const SHELL = 'bash';

export interface PiOptions {
  readonly file: string;
  /** The HMAC key from `state.json`, as bytes. */
  readonly key: Buffer;
  /** The most source bytes of one chunk. A test passes less. */
  readonly maxBytes?: number;
}

/** What the header of a file says. */
export interface PiSession {
  readonly nativeId: string;
  readonly cwd: string;
  readonly startedAt: string;
  /** True if the header names a parent session: the entries that are older than the header are copies. */
  readonly forked: boolean;
  /** The id of the parent session, if the name of its file gives one. */
  readonly parentId: string | null;
}

/** The id of a session from the name of its file, or undefined for another name. */
export const piSessionId = (name: string): string | undefined => SESSION_FILE.exec(name)?.[1];

function sessionOf(line: Fields | undefined): PiSession | undefined {
  if (line?.['type'] !== 'session' || !FORMATS.has(line['version'])) return undefined;
  const nativeId = textOf(line['id']);
  const cwd = textOf(line['cwd']);
  const startedAt = textOf(line['timestamp']);
  if (nativeId === undefined || nativeId.length > MAX_ID_CHARS || cwd === undefined || startedAt === undefined) {
    return undefined;
  }
  // The path of the parent is never opened: it can name any file. Only the name of the file is read from it.
  const parent = textOf(line['parentSession']);
  const parentId = parent === undefined ? undefined : piSessionId(basename(parent));
  return {
    nativeId, cwd, startedAt, forked: parent !== undefined,
    parentId: parentId === undefined || parentId === nativeId ? null : parentId,
  };
}

/** The header of a file, and nothing else of it. */
export function readPiSession(path: string, key: Buffer): Result<PiSession> {
  let session: PiSession | undefined;
  const read = openLineFile(path, key, 'main').read(undefined, 1, () => ok(line => {
    if (line.start === 0) session = sessionOf(parsedLine(line.bytes));
    return ok(true);
  }));
  if (!read.ok) return read;
  return session === undefined ? err('BAD_INPUT') : ok(session);
}

/** An entry of the tree. */
interface Entry {
  readonly id: string;
  readonly parentId: string | null;
}

function entryOf(line: Fields | undefined): Entry | undefined {
  if (line === undefined || line['type'] === 'session') return undefined;
  const id = textOf(line['id']);
  return id === undefined ? undefined : { id, parentId: textOf(line['parentId']) ?? null };
}

/** The ids of the present branch of the entries, which are in file order. */
function branchOf(entries: readonly Entry[]): ReadonlySet<string> {
  const places = new Map(entries.map((entry, at) => [entry.id, at]));
  const seen = new Set<number>();
  const ids = new Set<string>();
  for (let at = entries.length - 1; at >= 0 && !seen.has(at);) {
    const { id, parentId } = entries[at] as Entry;
    seen.add(at);
    ids.add(id);
    if (parentId === null) break;
    // A parent that was not read, such as one on a line that is too long: the walk goes on with the entry before.
    at = places.get(parentId) ?? at - 1;
  }
  return ids;
}

/** The first pass of a read from the start: the present branch, and where the lines end that it was found in. */
function presentBranch(lines: LineFile): Result<{ readonly ids: ReadonlySet<string>; readonly end: number }> {
  const entries: Entry[] = [];
  const read = lines.read(undefined, Number.MAX_SAFE_INTEGER, () => ok(line => {
    const entry = entryOf(parsedLine(line.bytes));
    if (entry !== undefined) entries.push(entry);
    return ok(entries.length <= MAX_ENTRIES);
  }));
  if (!read.ok) return read;
  return read.value.complete ? ok({ ids: branchOf(entries), end: read.value.offsets.offset }) : err('INPUT_TOO_LARGE');
}

/** The fields that each row of one entry has. */
interface Line extends RowLine {
  readonly id: string;
  /** The folder of the session, for the rule for secret files. */
  readonly folder: string;
}

/**
 * Pi puts a file that the person attaches into the message, in a `<file>` block with its path. For a listed file the
 * text is cut from that block to the end of the last block, because the file itself can hold the closing tag.
 */
function withoutListedFiles(text: string, folder: string): string {
  let judged = 0;
  for (const found of text.matchAll(ATTACHED)) {
    judged += 1;
    const path = found[1] as string;
    const listed = judged > MAX_ATTACHED || judgeAgentUse({ class: 'read', paths: [path], commands: [] }, { path }, folder).hit;
    if (!listed) continue;
    const from = found.index + found[0].length;
    const end = text.lastIndexOf(ATTACHED_END);
    return `${text.slice(0, from)}${LISTED_FILE_DROP}${end < from ? '' : text.slice(end)}`;
  }
  return text;
}

/** The text and the other blocks of a content that is a text or a list of blocks, else undefined. */
function partsOf(content: unknown): ReturnType<typeof contentOf> | undefined {
  if (typeof content === 'string') return { text: content, pictures: 0, encoded: 0 };
  return Array.isArray(content) ? contentOf(content) : undefined;
}

function userRows(line: Line, content: unknown): readonly FormRow[] {
  const parts = partsOf(content);
  if (parts === undefined) return unknownRow(line, 'damaged');
  const rest = mediaRows(line, line.id, parts.pictures, parts.encoded);
  const said = withoutListedFiles(parts.text ?? '', line.folder);
  if (said === '') return rest;
  const mark = said.trimStart().startsWith(SKILL_BLOCK) ? 'no' : 'later';
  return [{ ...baseRow(line, line.id), type: 'prompt', text: said, mark, imported: line.imported }, ...rest];
}

function callRows(line: Line, callId: string | undefined, tool: string | undefined, input: unknown): readonly FormRow[] {
  if (callId === undefined || tool === undefined || input === undefined) return unknownRow(line, 'damaged');
  const use = toolUseOf('pi', tool, input);
  return [{ ...baseRow(line, callId), type: 'tool_call', callId, tool, use, input, imported: line.imported }];
}

function resultRows(line: Line, callId: string | undefined, content: unknown): readonly FormRow[] {
  const parts = partsOf(content);
  if (callId === undefined || parts === undefined) return unknownRow(line, 'damaged');
  return [
    { ...baseRow(line, callId), type: 'tool_result', callId, text: parts.text ?? '', imported: line.imported },
    ...mediaRows(line, callId, parts.pictures, parts.encoded),
  ];
}

/** The rows of an answer of the model, in the order of its blocks. Each text block is a row of its own. */
function answerRows(line: Line, content: unknown): readonly FormRow[] {
  if (!Array.isArray(content)) return unknownRow(line, 'damaged');
  let texts = 0;
  return content.flatMap((value: unknown, at): readonly FormRow[] => {
    const block = fieldsOf(value);
    const type = textOf(block?.['type']);
    if (type === 'toolCall') return callRows(line, textOf(block?.['id']), textOf(block?.['name']), block?.['arguments']);
    if (type === 'thinking') {
      return [{ ...baseRow(line, line.id, at), type: 'dropped', what: 'reasoning', imported: line.imported }];
    }
    if (type !== 'text') return unknownRow(line, type === undefined ? 'damaged' : `assistant.${type}`);
    const said = block?.['text'];
    if (typeof said !== 'string') return unknownRow(line, 'damaged');
    if (said === '') return [];
    texts += 1;
    return [{ ...baseRow(line, line.id, texts - 1), type: 'answer', text: said, imported: line.imported }];
  });
}

/** The rows of a `message` entry, by the role of its message. The `system` message is the prompt of Pi itself. */
function messageRows(line: Line, message: Fields | undefined): readonly FormRow[] {
  const role = textOf(message?.['role']);
  if (message === undefined || role === undefined) return unknownRow(line, 'damaged');
  switch (role) {
    case 'system': return [];
    case 'user': return userRows(line, message['content']);
    case 'assistant': return answerRows(line, message['content']);
    case 'toolResult': return resultRows(line, textOf(message['toolCallId']), message['content']);
    case 'bashExecution': {
      const { command, output } = message;
      if (typeof command !== 'string' || typeof output !== 'string') return unknownRow(line, 'damaged');
      // The command and its output are a call and a result. The row has no call id, so the entry gives it.
      return [...callRows(line, line.id, SHELL, { command }), ...resultRows(line, line.id, output)];
    }
    default: return unknownRow(line, `message.${role}`);
  }
}

/** Text that an extension added to what the model sees. */
function noteRows(line: Line, content: unknown): readonly FormRow[] {
  const parts = partsOf(content);
  if (parts === undefined) return unknownRow(line, 'damaged');
  const rest = mediaRows(line, line.id, parts.pictures, parts.encoded);
  const said = parts.text;
  return said === undefined || said === ''
    ? rest : [{ ...baseRow(line, line.id), type: 'note', text: said, imported: line.imported }, ...rest];
}

function summaryRows(line: Line, summary: unknown): readonly FormRow[] {
  const said = textOf(summary);
  return said === undefined
    ? unknownRow(line, 'damaged') : [{ ...baseRow(line, line.id), type: 'summary', text: said, imported: line.imported }];
}

/** The rows of one line of a file. A line that is no entry of Pi is counted, never thrown. */
function rowsOfLine(session: PiSession, value: Fields | undefined, source: SourceLine): readonly FormRow[] {
  const at = textOf(value?.['timestamp']);
  const type = textOf(value?.['type']);
  const id = textOf(value?.['id']);
  const line: Line = {
    id: id ?? '', folder: session.cwd, time: at === undefined ? null : { at, exact: true },
    // A fork holds copies of the entries of its parent, with their own times.
    imported: session.forked && at !== undefined && Date.parse(at) < Date.parse(session.startedAt),
    start: source.start, bytes: source.bytes.length,
  };
  if (value === undefined || type === undefined) return unknownRow(line, 'damaged');
  if (type === 'session' || SILENT_ENTRIES.has(type)) return [];
  if (id === undefined) return unknownRow(line, 'damaged');
  switch (type) {
    case 'message': return messageRows(line, fieldsOf(value['message']));
    case 'custom_message': return noteRows(line, value['content']);
    case 'compaction': case 'branch_summary': return summaryRows(line, value['summary']);
    default: return unknownRow(line, type);
  }
}

/** What the lines of one read say about the lines that come after them. */
interface ReadState {
  /** The count of rows that were given, which is the position of the next one. */
  given: number;
  /**
   * For a normal read, the id of the entry before the next one: null after the header, '' if the line before is no
   * entry, and undefined before it was read from the source.
   */
  before: string | null | undefined;
  /** For a read from the start, the position of the first row of the entries off the present branch that still go on. */
  off: number | undefined;
}

/** The mark that the rows from `from` up to here are not on the present branch. */
function undoneRow(state: ReadState, from: number): FormRow {
  state.given += 1;
  return { nativeId: null, part: 0, time: null, sub: null, replaces: null, type: 'undone', from: { row: from } };
}

/** The entry that ends just before `end`, for the parent test of the first new entry. */
function entryBefore(path: string, end: number): Result<string | null> {
  if (end === 0) return ok(null);
  const line = readLineBefore(path, end);
  if (!line.ok) return line;
  const value = line.value === undefined ? undefined : parsedLine(line.value);
  return ok(value?.['type'] === 'session' ? null : entryOf(value)?.id ?? '');
}

interface Pass {
  readonly path: string;
  readonly lines: LineFile;
  readonly session: PiSession;
  /** The stored place for a normal read. */
  readonly previous: FormFile | undefined;
  /** For a read from the start, the present branch and where the read ends. */
  readonly branch: { readonly ids: ReadonlySet<string>; readonly end: number } | undefined;
}

function reader(pass: Pass, maxBytes: number): FormRead {
  const { lines, session, branch } = pass;
  const state: ReadState = { given: 0, before: undefined, off: undefined };
  let place = pass.previous;

  const take = (line: SourceLine, rows: FormRow[]): Result<boolean> => {
    // A blank line is no entry.
    if (line.bytes.length === 0) return ok(true);
    const value = parsedLine(line.bytes);
    const entry = entryOf(value);
    if (entry !== undefined && branch !== undefined) {
      if (!branch.ids.has(entry.id)) state.off ??= state.given;
      else if (state.off !== undefined) {
        if (state.given > state.off) rows.push(undoneRow(state, state.off));
        state.off = undefined;
      }
    } else if (entry !== undefined) {
      if (state.before === undefined) {
        const found = entryBefore(pass.path, pass.previous?.offset ?? 0);
        if (!found.ok) return found;
        state.before = found.value;
      }
      // A new branch: the marks of the whole session change, so this row asks for a read from the start.
      if (entry.parentId !== state.before) rows.push(undoneRow(state, state.given));
      state.before = entry.id;
    }
    const made = rowsOfLine(session, value, line);
    rows.push(...made);
    state.given += made.length;
    return ok(true);
  };

  const next = (): Result<FormChunk> => {
    const rows: FormRow[] = [];
    let ended = false;
    const read = lines.read(place, maxBytes, rewritten => (rewritten ? err('CONCURRENT_CHANGE') : ok(line => {
      // Lines that were added after the first pass wait for the next read: their branch is not known.
      if (branch !== undefined && line.start >= branch.end) {
        ended = true;
        return ok(false);
      }
      return take(line, rows);
    })));
    if (!read.ok) return read;
    const { offsets, oversize, complete } = read.value;
    place = placeOf(offsets);
    return ok({ rows, files: { main: place }, oversize, done: complete || ended });
  };
  return { fromStart: branch !== undefined, next };
}

/** A normal read goes on at the stored place. A file that was rewritten is read from its start. */
function openSession(options: PiOptions, session: PiSession, offsets: SourceOffsets | undefined): Result<FormRead> {
  const lines = openLineFile(options.file, options.key, 'main');
  const previous = offsets?.files['main'];
  const rewritten = previous === undefined ? ok(true) : lines.rewritten(previous, true);
  if (!rewritten.ok) return rewritten;
  const maxBytes = options.maxBytes ?? MAX_BATCH_BYTES;
  const pass = { path: options.file, lines, session };
  if (!rewritten.value) return ok(reader({ ...pass, previous, branch: undefined }, maxBytes));
  const branch = presentBranch(lines);
  return branch.ok ? ok(reader({ ...pass, previous: undefined, branch: branch.value }, maxBytes)) : branch;
}

/** The source of one Pi session. It reads the header here, and the entries at each `open`. */
export function piSource(options: PiOptions): Result<FormSource> {
  const header = readPiSession(options.file, options.key);
  if (!header.ok) return header;
  const agent: Result<AgentKey> = parseAgentKey('pi');
  if (!agent.ok) return agent;
  const { nativeId, cwd, startedAt, parentId } = header.value;
  const session: FormSession = {
    agent: agent.value, way: 'reader', nativeId, folder: cwd, startedAt: { at: startedAt, exact: true },
    productVersion: null, gitBranch: null,
    copyOf: parentId !== null && isStoredNativeId(parentId) ? { agent: agent.value, nativeId: parentId } : null,
    parent: null,
  };
  return ok({ session, reader: PI_READER, open: offsets => openSession(options, header.value, offsets) });
}
