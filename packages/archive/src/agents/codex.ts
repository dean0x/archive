import { basename } from 'node:path';
import { err, isStoredNativeId, ok, parseAgentKey, parseJson } from '@internal/contract';
import type { AgentKey, Result, SourceOffsets } from '@internal/contract';
import { MAX_BATCH_BYTES } from '../parser/session.js';
import type { SourceLine } from '../parser/source-reader.js';
import type { FormChunk, FormFile, FormRead, FormRow, FormSession, FormSource, FormTime } from './form.js';
import { fitsKeyDepth } from './identity.js';
import { openLineFile } from './lines.js';
import type { LineFile } from './lines.js';
import { fieldsOf, toolUseOf } from './tools.js';
import type { Fields } from './tools.js';

/**
 * The reader of Codex session files. One thread is one session: its first file, and one more file for each revert.
 * `history_mode` of a file names the rows that hold its prompts and answers. Tool calls, results and reasoning come
 * from the `response_item` rows, which both modes write; the other rows of a call are second copies. No row of Codex
 * proves that a person typed a prompt, so no prompt is `typed`. The `source` of a terminal session was not observed,
 * and such a mark would prove a terminal session, not a person.
 */

/** The version of this reader. A change of the rows that it gives needs a new one. */
export const CODEX_READER = '1';
const MAX_FILES = 1_000;
/** The most pictures of one row that are counted. */
const MAX_MEDIA = 256;
const MAX_ID_CHARS = 200;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/u;
const ROLLOUT_ID = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/u;
/** A UUID of version 7. Its first 48 bits are the time in milliseconds. */
const TIMED_ID = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const IMPORTED_TURN = 'external-import-turn-';
/** Codex writes this message for a subagent. It is not a prompt of a person. */
const SUBAGENT_REPORT = '<subagent_notification>';
/** Rows that give nothing: facts of a turn, and second copies of what other rows hold. */
const SILENT_ROWS: ReadonlySet<string> = new Set(['session_meta', 'turn_context', 'world_state', 'token_usage_record']);
const SILENT_EVENTS: ReadonlySet<string> = new Set([
  'task_started', 'task_complete', 'turn_aborted', 'token_count', 'token_usage_record', 'thread_settings_applied',
  'patch_apply_end', 'exec_command_end', 'context_compacted', 'agent_reasoning', 'item_completed', 'user_message',
  'agent_message',
]);
const SILENT_ITEMS: ReadonlySet<string> = new Set([
  'CommandExecution', 'FileChange', 'CollabAgentToolCall', 'Reasoning', 'McpToolCall', 'WebSearch', 'ContextCompaction',
]);

export interface CodexOptions {
  /** The files of one thread, plain or `.zst`: its first file and its revert files, in any order. */
  readonly files: readonly string[];
  /** The HMAC key from `state.json`, as bytes. */
  readonly key: Buffer;
  /** The most source bytes of one chunk. A test passes less. */
  readonly maxBytes?: number;
}

/** What the first row of a file says. */
export interface CodexThread {
  /** The id of the thread. A subagent has its own one; its `session_id` is the one of its parent. */
  readonly nativeId: string;
  readonly cwd: string;
  readonly startedAt: string;
  readonly productVersion: string | null;
  readonly gitBranch: string | null;
  readonly forkedFrom: string | null;
  /** The id of the thread that started this one as a subagent. */
  readonly parentId: string | null;
  readonly paginated: boolean;
  /** True for `codex exec` and for a subagent: no prompt of such a session is from a person. */
  readonly headless: boolean;
  /** For a revert file, the number of the first row of the earlier files that is not on the present branch. */
  readonly revertsFrom: number | null;
}

interface ThreadFile {
  readonly path: string;
  readonly name: string;
  readonly thread: CodexThread;
}

const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

function parsed(bytes: Buffer): Fields | undefined {
  const value = parseJson(bytes.toString('utf8'));
  return value.ok ? fieldsOf(value.value) : undefined;
}

function threadOf(line: Fields | undefined): CodexThread | undefined {
  const meta = line?.['type'] === 'session_meta' ? fieldsOf(line['payload']) : undefined;
  if (meta === undefined) return undefined;
  const nativeId = textOf(meta['id']);
  const cwd = textOf(meta['cwd']);
  const startedAt = textOf(meta['timestamp']) ?? textOf(line?.['timestamp']);
  if (nativeId === undefined || nativeId.length > MAX_ID_CHARS || cwd === undefined || startedAt === undefined) {
    return undefined;
  }
  const version = textOf(meta['cli_version']);
  const source = meta['source'];
  const base = fieldsOf(meta['history_base']);
  const end = base?.['thread_id'] === nativeId ? base['end_ordinal_exclusive'] : undefined;
  const spawn = fieldsOf(fieldsOf(fieldsOf(source)?.['subagent'])?.['thread_spawn']);
  const parentId = textOf(meta['parent_thread_id']) ?? textOf(spawn?.['parent_thread_id']);
  return {
    nativeId, cwd, startedAt,
    productVersion: version !== undefined && VERSION.test(version) ? version : null,
    gitBranch: textOf(fieldsOf(meta['git'])?.['branch']) ?? null,
    forkedFrom: textOf(meta['forked_from_id']) ?? null,
    parentId: parentId !== undefined && parentId.length <= MAX_ID_CHARS ? parentId : null,
    paginated: meta['history_mode'] === 'paginated',
    headless: source === 'exec' || textOf(meta['parent_thread_id']) !== undefined || fieldsOf(source)?.['subagent'] !== undefined,
    revertsFrom: typeof end === 'number' && Number.isSafeInteger(end) && end >= 0 ? end : null,
  };
}

/**
 * The facts of the first row of a file, and nothing else of it. The caller tests the folder with them before it reads
 * the file: nothing of a session of another project is kept.
 */
export function readCodexThread(path: string, key: Buffer): Result<CodexThread> {
  let first: CodexThread | undefined;
  const read = openLineFile(path, key, 'main').read(undefined, 1, () => ok(line => {
    if (line.start === 0) first = threadOf(parsed(line.bytes));
    return ok(true);
  }));
  if (!read.ok) return read;
  return first === undefined ? err('BAD_INPUT') : ok(first);
}

/** The files of the thread in the order of their start: the first file is `main`, a revert file has its own name. */
function filesOf(options: CodexOptions): Result<readonly ThreadFile[]> {
  if (options.files.length === 0 || options.files.length > MAX_FILES) return err('BAD_INPUT');
  const files: ThreadFile[] = [];
  for (const path of options.files) {
    const thread = readCodexThread(path, options.key);
    if (!thread.ok) return thread;
    const rollout = thread.value.revertsFrom === null ? undefined : ROLLOUT_ID.exec(basename(path))?.[1];
    if (thread.value.revertsFrom !== null && rollout === undefined) return err('BAD_INPUT');
    const name = rollout === undefined ? 'main' : `agent-${rollout}.jsonl`;
    files.push({ path, name, thread: thread.value });
  }
  if (new Set(files.map(file => file.thread.nativeId)).size !== 1 || new Set(files.map(file => file.name)).size !== files.length) {
    return err('BAD_INPUT');
  }
  const order = (file: ThreadFile): string => `${file.name === 'main' ? 0 : 1}\n${file.thread.startedAt}\n${file.name}`;
  return ok(files.toSorted((a, b) => (order(a) < order(b) ? -1 : 1)));
}

/** What the rows of one read say about the rows that come after them. */
interface ReadState {
  /** The count of rows that were given, which is the position of the next one. */
  given: number;
  /** True once a prompt was in the thread, so each later one is not the first. */
  said: boolean;
  /** The id of the latest turn. */
  turn: string | undefined;
  /**
   * The folder of the latest `turn_context` row of the file that is read. It is '' if the rows before hold none, and
   * undefined if the read started after them.
   */
  folder: string | undefined;
  /** The numbered rows of the present branch: the number of each one and its position in the read. */
  readonly branch: { readonly ordinal: number; readonly at: number }[];
}

/** The time of an id of a turn or a thread, if the id holds one. */
function idTime(id: string | undefined): number | undefined {
  const found = TIMED_ID.exec(id ?? '');
  return found === null ? undefined : Number.parseInt(`${found[1]}${found[2]}`, 16);
}

/** A row of an imported turn, or of a turn that is older than the thread that holds it: the fork copied it. */
function isCopied(thread: CodexThread, turn: string | undefined): boolean {
  if (turn?.startsWith(IMPORTED_TURN) === true) return true;
  const made = idTime(thread.nativeId);
  const ran = idTime(turn);
  return thread.forkedFrom !== null && made !== undefined && ran !== undefined && ran < made;
}

const turnOf = (payload: Fields): string | undefined =>
  textOf(payload['turn_id']) ?? textOf(fieldsOf(payload['internal_chat_message_metadata_passthrough'])?.['turn_id']);

/** The current folder that a `turn_context` row states for its turn, or undefined for each other row. */
const turnFolder = (value: Fields | undefined): string | undefined =>
  value?.['type'] === 'turn_context' ? textOf(fieldsOf(value['payload'])?.['cwd']) : undefined;

const isCallType = (type: unknown): boolean => type === 'function_call' || type === 'custom_tool_call';

const isCall = (value: Fields | undefined): boolean =>
  value?.['type'] === 'response_item' && isCallType(fieldsOf(value['payload'])?.['type']);

/** The fields that each row of one line has. */
interface Line {
  readonly thread: CodexThread;
  readonly time: FormTime | null;
  readonly imported: boolean;
  /** The current folder of the turn, if a row of the file states it. */
  readonly folder: string | undefined;
  readonly start: number;
  readonly bytes: number;
}

const base = (line: Line, nativeId: string, part = 0) =>
  ({ nativeId, part, time: line.time, sub: null, replaces: null }) as const;

/** A row that the reader can not take: only its name and its size are kept. */
const unknown = (line: Line, name: string): readonly FormRow[] =>
  [{ ...base(line, ''), type: 'unknown', name, position: line.start, bytes: line.bytes }];

/** A marker row for each picture and each other block of encoded data, after the text of its row. */
function media(line: Line, nativeId: string, pictures: number, encoded: number): readonly FormRow[] {
  const kinds = [
    ...Array<'picture'>(Math.min(pictures, MAX_MEDIA)).fill('picture'),
    ...Array<'encoded'>(Math.min(encoded, MAX_MEDIA)).fill('encoded'),
  ];
  return kinds.map((what, at) => ({ ...base(line, nativeId, at + 1), type: 'dropped', what, imported: line.imported }));
}

/** The text parts of one message or result, joined with nothing, and the count of its other blocks. */
function contentOf(content: readonly unknown[]): { text: string | undefined; pictures: number; encoded: number } {
  const texts: string[] = [];
  let pictures = 0;
  let encoded = 0;
  for (const value of content) {
    const part = fieldsOf(value);
    const type = textOf(part?.['type'])?.toLowerCase();
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      if (typeof part?.['text'] === 'string') texts.push(part['text']);
    } else if (type === 'image' || type === 'local_image' || type === 'input_image') pictures += 1;
    else if (type === 'audio' || type === 'local_audio' || type === 'input_audio') encoded += 1;
  }
  return { text: texts.length === 0 ? undefined : texts.join(''), pictures, encoded };
}

function promptRows(
  state: ReadState, line: Line, said: string | undefined, pictures: number, encoded: number,
): readonly FormRow[] {
  if (said?.trimStart().startsWith(SUBAGENT_REPORT) === true) return [];
  const rest = media(line, '', pictures, encoded);
  if (said === undefined || said === '') return rest;
  const mark = line.thread.headless ? 'no' : state.said ? 'later' : 'first';
  state.said = true;
  return [{ ...base(line, ''), type: 'prompt', text: said, mark, imported: line.imported }, ...rest];
}

const answerRows = (line: Line, said: unknown): readonly FormRow[] =>
  (typeof said !== 'string' ? unknown(line, 'damaged')
    : said === '' ? [] : [{ ...base(line, ''), type: 'answer', text: said, imported: line.imported }]);

/** The prompt or the answer of a `legacy` file. */
function legacyRows(state: ReadState, line: Line, type: string, payload: Fields): readonly FormRow[] {
  const said = payload['message'];
  if (type === 'agent_message') return answerRows(line, said);
  if (typeof said !== 'string') return unknown(line, 'damaged');
  const count = (name: string): number => (Array.isArray(payload[name]) ? (payload[name] as unknown[]).length : 0);
  return promptRows(state, line, said, count('images') + count('local_images'), count('audio') + count('local_audio'));
}

/** The prompt or the answer of a `paginated` file. */
function itemRows(state: ReadState, line: Line, payload: Fields): readonly FormRow[] {
  const item = fieldsOf(payload['item']);
  const type = textOf(item?.['type']);
  if (type === undefined) return unknown(line, 'damaged');
  if (type !== 'UserMessage' && type !== 'AgentMessage') return SILENT_ITEMS.has(type) ? [] : unknown(line, `item.${type}`);
  const content = item?.['content'];
  if (!Array.isArray(content)) return unknown(line, 'damaged');
  const { text, pictures, encoded } = contentOf(content);
  return type === 'AgentMessage' ? answerRows(line, text ?? '') : promptRows(state, line, text, pictures, encoded);
}

function eventRows(state: ReadState, line: Line, payload: Fields): readonly FormRow[] {
  const type = textOf(payload['type']);
  if (type === undefined) return unknown(line, 'damaged');
  const { paginated } = line.thread;
  if (!paginated && (type === 'user_message' || type === 'agent_message')) return legacyRows(state, line, type, payload);
  if (paginated && type === 'item_completed') return itemRows(state, line, payload);
  return SILENT_EVENTS.has(type) ? [] : unknown(line, `event_msg.${type}`);
}

function callRows(line: Line, callId: string, payload: Fields, input: unknown): readonly FormRow[] {
  const name = textOf(payload['name']);
  if (name === undefined || input === undefined) return unknown(line, 'damaged');
  // A tool of a group keeps the group in its name, so that the table of another tool never reads its arguments.
  const group = textOf(payload['namespace']);
  const tool = group === undefined ? name : `${group}.${name}`;
  return [{
    ...base(line, callId), type: 'tool_call', callId, tool, use: toolUseOf('codex', tool, input), input,
    imported: line.imported, ...(line.folder === undefined ? {} : { folder: line.folder }),
  }];
}

function resultRows(line: Line, callId: string, output: unknown): readonly FormRow[] {
  if (output === undefined) return unknown(line, 'damaged');
  // A value that is too deep to write as JSON has no text to store. It counts as an input that no key can hold.
  if (typeof output === 'object' && !Array.isArray(output) && !fitsKeyDepth(output)) {
    return unknown(line, 'unwritable-input');
  }
  const blocks = Array.isArray(output) ? contentOf(output) : undefined;
  const text = blocks === undefined ? (typeof output === 'string' ? output : JSON.stringify(output)) : blocks.text ?? '';
  return [
    { ...base(line, callId), type: 'tool_result', callId, text, imported: line.imported },
    ...media(line, callId, blocks?.pictures ?? 0, blocks?.encoded ?? 0),
  ];
}

function responseRows(line: Line, payload: Fields): readonly FormRow[] {
  const type = textOf(payload['type']);
  if (type === undefined) return unknown(line, 'damaged');
  // Prompts and answers come from the rows of the history mode. Other messages are text that Codex added itself.
  if (type === 'message') return [];
  if (type === 'reasoning') return [{ ...base(line, ''), type: 'dropped', what: 'reasoning', imported: line.imported }];
  const call = isCallType(type);
  if (!call && type !== 'function_call_output' && type !== 'custom_tool_call_output') {
    return unknown(line, `response_item.${type}`);
  }
  const callId = textOf(payload['call_id']);
  if (callId === undefined) return unknown(line, 'damaged');
  if (!call) return resultRows(line, callId, payload['output']);
  return callRows(line, callId, payload, payload[type === 'function_call' ? 'arguments' : 'input']);
}

/** The rows of one line of a file. A line that is no row of Codex is counted, never thrown. */
function rowsOfLine(state: ReadState, thread: CodexThread, value: Fields | undefined, source: SourceLine): readonly FormRow[] {
  const type = textOf(value?.['type']);
  const payload = fieldsOf(value?.['payload']);
  const at = textOf(value?.['timestamp']);
  const turn = payload === undefined ? undefined : turnOf(payload);
  state.turn = turn ?? state.turn;
  state.folder = turnFolder(value) ?? state.folder;
  const line: Line = {
    thread, time: at === undefined ? null : { at, exact: true }, imported: isCopied(thread, turn ?? state.turn),
    folder: state.folder === '' ? undefined : state.folder, start: source.start, bytes: source.bytes.length,
  };
  if (type === undefined) return unknown(line, 'damaged');
  if (SILENT_ROWS.has(type)) return [];
  if (payload === undefined) return unknown(line, type);
  if (type === 'event_msg') return eventRows(state, line, payload);
  if (type === 'response_item') return responseRows(line, payload);
  if (type !== 'compacted') return unknown(line, type);
  // Only the summary: the other fields hold copies of rows that were read before.
  const summary = textOf(payload['message']);
  return summary === undefined ? [] : [{ ...base(line, ''), type: 'summary', text: summary, imported: line.imported }];
}

/** Read one line: its rows go to the end of `rows`. `value` is its decoded form. */
function takeLine(
  state: ReadState, thread: CodexThread, line: SourceLine, value: Fields | undefined, rows: FormRow[],
): void {
  const made = rowsOfLine(state, thread, value, line);
  const ordinal = value?.['ordinal'];
  if (typeof ordinal === 'number' && made.length > 0) state.branch.push({ ordinal, at: state.given });
  rows.push(...made);
  state.given += made.length;
}

/** The mark of a revert: the rows of the present branch from the number where the revert file takes over. */
function revertMark(state: ReadState, from: number): FormRow | undefined {
  let at: number | undefined;
  while ((state.branch.at(-1)?.ordinal ?? -1) >= from) at = state.branch.pop()?.at;
  if (at === undefined) return undefined;
  state.given += 1;
  return { nativeId: null, part: 0, time: null, sub: null, replaces: null, type: 'undone', from: { row: at } };
}

const newState = (): ReadState => ({ given: 0, said: false, turn: undefined, folder: undefined, branch: [] });

/** Give `take` each line of a file that starts before `end`, until it gives false. */
const linesBefore = (lines: LineFile, end: number, take: (line: SourceLine) => boolean) =>
  lines.read(undefined, Number.MAX_SAFE_INTEGER, () => ok(line => ok(line.start < end && take(line))));

/** True if a prompt is in the part of the first file that an earlier read took. */
function saidBefore(file: ThreadFile, lines: LineFile, end: number): Result<boolean> {
  const state = newState();
  const read = linesBefore(lines, end, line => {
    takeLine(state, file.thread, line, parsed(line.bytes), []);
    return !state.said;
  });
  return read.ok ? ok(state.said) : read;
}

/** The folder of the last `turn_context` row of a file that starts before `end`, or '' if there is none. */
function folderBefore(lines: LineFile, end: number): Result<string> {
  let folder = '';
  const read = linesBefore(lines, end, line => {
    // Most lines are no such row, so only a line with its name is decoded.
    if (line.bytes.includes('turn_context')) folder = turnFolder(parsed(line.bytes)) ?? folder;
    return true;
  });
  return read.ok ? ok(folder) : read;
}

const placeOf = ({ offset, size, mtime_ms, head_fingerprint, tail_fingerprint }: FormFile): FormFile =>
  ({ offset, size, mtime_ms, head_fingerprint, tail_fingerprint });

interface Opened {
  readonly file: ThreadFile;
  readonly lines: LineFile;
  /** The stored place for a normal read. */
  readonly previous: FormFile | undefined;
}

function reader(files: readonly Opened[], fromStart: boolean, maxBytes: number): FormRead {
  const state = newState();
  let index = 0;
  /** The place in the file of `index` after the last chunk. */
  let place: FormFile | undefined;
  /** True once the part of the first file that an earlier read took was searched for a prompt. */
  let searched = false;

  /** A normal read looks there before its first new line, so a read with no new line costs nothing. */
  const searchBefore = (): Result<void> => {
    const [first] = files as [Opened, ...Opened[]];
    const end = first.previous?.offset ?? 0;
    searched = true;
    if (end === 0) return ok(undefined);
    const said = saidBefore(first.file, first.lines, end);
    if (!said.ok) return said;
    state.said ||= said.value;
    return ok(undefined);
  };
  const visit = (thread: CodexThread, lines: LineFile, rows: FormRow[]) => (line: SourceLine): Result<boolean> => {
    if (!searched) {
      const before = searchBefore();
      if (!before.ok) return before;
    }
    const value = parsed(line.bytes);
    // A call is judged by the folder of its turn. A read that started after the row of the turn searches for it.
    if (state.folder === undefined && isCall(value)) {
      const found = folderBefore(lines, line.start);
      if (!found.ok) return found;
      state.folder = found.value;
    }
    takeLine(state, thread, line, value, rows);
    return ok(true);
  };

  const next = (): Result<FormChunk> => {
    const rows: FormRow[] = [];
    const places: Record<string, FormFile> = {};
    let oversize = 0;
    let used = 0;
    for (let at = index; at < files.length && used < maxBytes; at += 1) {
      const { file, lines, previous } = files[at] as Opened;
      // A read from the start states the mark of each revert before the rows of its file.
      if (place === undefined && fromStart && file.thread.revertsFrom !== null) {
        const mark = revertMark(state, file.thread.revertsFrom);
        if (mark !== undefined) rows.push(mark);
      }
      const from = place ?? previous;
      // Each file states the folders of its own turns. A later chunk of a file keeps what the earlier one saw.
      if (place === undefined) state.folder = previous === undefined ? '' : undefined;
      const read = lines.read(from, maxBytes - used, rewritten =>
        (rewritten ? err('CONCURRENT_CHANGE') : ok(visit(file.thread, lines, rows))));
      if (!read.ok) return read;
      const { offsets, complete } = read.value;
      used += offsets.offset - (from?.offset ?? 0);
      oversize += read.value.oversize;
      places[file.name] = placeOf(offsets);
      place = complete ? undefined : places[file.name];
      if (!complete) break;
      index = at + 1;
    }
    return ok({ rows, files: places, oversize, done: index === files.length });
  };
  return { fromStart, next };
}

/**
 * A normal read goes on at the stored places. A file with no stored place, such as a new revert file, or a file that
 * was rewritten asks for a read of all files from their start.
 */
function openThread(
  files: readonly ThreadFile[], options: CodexOptions, offsets: SourceOffsets | undefined,
): Result<FormRead> {
  const opened: Opened[] = [];
  let fromStart = offsets === undefined;
  for (const file of files) {
    const lines = openLineFile(file.path, options.key, file.name);
    const previous = offsets?.files[file.name];
    if (!fromStart) {
      // The files are read in their order, so the first one is read next.
      const rewritten = previous === undefined ? ok(true) : lines.rewritten(previous, opened.length === 0);
      if (!rewritten.ok) return rewritten;
      fromStart = rewritten.value;
    }
    opened.push({ file, lines, previous });
  }
  const all = fromStart ? opened.map(file => ({ ...file, previous: undefined })) : opened;
  return ok(reader(all, fromStart, options.maxBytes ?? MAX_BATCH_BYTES));
}

/** The source of one Codex thread. It reads the first row of each file here, and the rows at each `open`. */
export function codexSource(options: CodexOptions): Result<FormSource> {
  const files = filesOf(options);
  if (!files.ok) return files;
  const agent: Result<AgentKey> = parseAgentKey('codex');
  if (!agent.ok) return agent;
  const [{ thread }] = files.value as [ThreadFile, ...ThreadFile[]];
  const { nativeId, cwd, startedAt, productVersion, gitBranch, forkedFrom, parentId } = thread;
  const session: FormSession = {
    agent: agent.value, way: 'reader', nativeId, folder: cwd, startedAt: { at: startedAt, exact: true }, productVersion,
    gitBranch,
    copyOf: forkedFrom !== null && isStoredNativeId(forkedFrom) ? { agent: agent.value, nativeId: forkedFrom } : null,
    parent: parentId,
  };
  return ok({ session, reader: CODEX_READER, open: offsets => openThread(files.value, options, offsets) });
}
