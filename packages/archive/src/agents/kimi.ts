import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { err, isStoredNativeId, ok, parseAgentKey, parseJson } from '@internal/contract';
import type { AgentKey, Result, SourceOffsets } from '@internal/contract';
import { statPath, withSourceHandle } from '../fsx.js';
import { MAX_BATCH_BYTES } from '../parser/session.js';
import type { SourceLine } from '../parser/source-reader.js';
import { fileChunks, openFiles, readSideJson } from './files.js';
import type { NamedFile, OpenedFile } from './files.js';
import type { FormRead, FormRow, FormSession, FormSource, FormTime } from './form.js';
import { openLineFile } from './lines.js';
import {
  baseRow, callRows, mediaRows, parsedLine, partsOf, resultRows, summaryRows, textOf, undoneRow, unknownRow, withoutBlock,
  withoutListedFiles,
} from './rows.js';
import type { RowLine } from './rows.js';
import { fieldsOf } from './tools.js';
import type { Fields } from './tools.js';

/**
 * The reader of Kimi Code sessions. One session is a folder: `state.json`, and `agents/<agent>/wire.jsonl` for the main
 * agent and for each subagent. A wire file is a log of records that only grows: an undo and a clear are records too.
 * `session_index.jsonl`, above the folder of all sessions, names the folder of the project of each session. No record
 * shows that a person typed a prompt, and no record shows a headless run, so no prompt is `typed`.
 */

/** The version of this reader. A change of the rows that it gives needs a new one. */
export const KIMI_READER = '1';
/** The version of `state.json` that is known. */
const STATE_VERSION = 2;
const MAX_STATE_BYTES = 1024 * 1024;
const MAX_INDEX_BYTES = 64 * 1024 * 1024;
/** The most messages that an undo can go back to. */
const MAX_ANCHORS = 100_000;
const SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,198}[A-Za-z0-9])?$/u;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const WIRE = 'wire.jsonl';
/** A command that the person runs has no call id. It runs in the shell of this tool. */
const SHELL = 'Bash';
/** The start of a block of output in the notice of a task. */
const OUTPUT_PREVIEW = /<output-preview\b[^>]*>/u;
/** The start of the output so far of a command of the person that moved to the background. It has no end mark. */
const FOREGROUND_OUTPUT = /\n\nforeground_output:\n/u;
/** The start of a file that an editor puts into a prompt, with its address. */
const RESOURCE = /<resource uri="([^"]*)">/gu;
/** Records that say nothing for us: the copy of a prompt, the state of the program, costs, and marks of other records. */
const SILENT: ReadonlySet<string> = new Set([
  'metadata', 'forked', 'agent.switched', 'context.undone', 'turn.prompt', 'turn.steer', 'turn.ended', 'turn.cancel',
  'prompt.aborted', 'prompt.completed', 'prompt.steered', 'usage.record', 'token_counting.measured', 'profile.bind',
  'config.update', 'llm.request', 'llm.tools_snapshot', 'tools.register_user_tool', 'tools.reset_active_tools',
  'tools.set_active_tools', 'tools.settled', 'tools.unregister_user_tool', 'tools.update_store',
  'tool_select.initialized', 'tool_select.tools_changed', 'plugin.session_start', 'environment.set_binding',
  'changeNotifier.snapshot', 'full_compaction.begin', 'full_compaction.cancel', 'full_compaction.complete',
  'interaction.request', 'interaction.resolved', 'permission.record_approval_result', 'permission.set_mode',
  'subagent.spawned', 'subagent.started', 'subagent.completed', 'subagent.failed', 'subagent.cancelled', 'task.started',
  'task.terminated', 'cron.add', 'cron.cursor', 'cron.delete', 'goal.create', 'goal.update', 'goal.clear',
  'plan_mode.enter', 'plan_mode.cancel', 'plan_mode.exit', 'plan.revision', 'swarm_mode.enter', 'swarm_mode.exit',
  'tower_mode.enter', 'tower_mode.exit', 'mcp.server_failed', 'mcp.server_failure_resolved', 'mcp.tools_discovered',
  'auto_review.ancestry_recorded', 'auto_review.decision', 'file_history.checkpoint', 'file_history.tracked',
  'interruptionReminder.recorded', 'interruptionReminder.requested',
]);

export interface KimiOptions {
  /** The wire files of one session: the one of the main agent first. */
  readonly files: readonly NamedFile[];
  /** The sessions folder of Kimi Code, as the table of the agents gives it. */
  readonly place: string;
  /** The HMAC key from `state.json`, as bytes. */
  readonly key: Buffer;
  /** The most source bytes of one chunk. A test passes less. */
  readonly maxBytes?: number;
}

/** What Kimi Code wrote about a session, outside of its wire files. */
export interface KimiSession {
  readonly nativeId: string;
  readonly cwd: string;
  readonly startedAt: string;
  /** True if the state names a session that this one is a copy of. */
  readonly forked: boolean;
  /** The id of that session, if the name is one. Its records are older than this session. */
  readonly forkedFrom: string | null;
}

/** A wire file at its place in the folder of a session. */
export interface KimiFile {
  readonly sessionFolder: string;
  readonly nativeId: string;
  /** `main`, or the id of a subagent. */
  readonly agent: string;
}

/** The facts that a path gives, or undefined for another file. */
export function kimiFile(path: string): KimiFile | undefined {
  const agentFolder = dirname(path);
  const agents = dirname(agentFolder);
  const sessionFolder = dirname(agents);
  const nativeId = basename(sessionFolder);
  const agent = basename(agentFolder);
  const fits = basename(path) === WIRE && basename(agents) === 'agents' && SESSION_ID.test(nativeId) && AGENT_ID.test(agent);
  return fits ? { sessionFolder, nativeId, agent } : undefined;
}

const statePath = ({ sessionFolder }: KimiFile): string => join(sessionFolder, 'state.json');

/** The index is the one beside the sessions folder that is the place. */
const indexPath = (place: string): string => join(dirname(place), 'session_index.jsonl');

/** The files beside the session of a wire file that its facts are read from. */
export function kimiBesideFiles(path: string, place: string): readonly string[] {
  const file = kimiFile(path);
  return file === undefined ? [] : [statePath(file), indexPath(place)];
}

const isoOf = (value: unknown): string | undefined => {
  if (typeof value !== 'number') return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

/** The folders that the index names for each session. */
type Index = ReadonlyMap<string, ReadonlySet<string>>;

/** The last index that was read. A listing asks for the head of each of its sessions, and all have one index. */
let lastIndex: { readonly at: string; readonly index: Index } | undefined;

function readIndex(path: string, key: Buffer): Result<Index> {
  const stat = statPath(path);
  if (!stat.ok) return stat;
  if (stat.value === undefined) return ok(new Map());
  const { dev, ino, size, mtimeNs } = stat.value;
  const at = [path, dev, ino, size, mtimeNs].join('\0');
  if (lastIndex?.at === at) return ok(lastIndex.index);
  const index = new Map<string, Set<string>>();
  const read = openLineFile(path, key, 'main').read(undefined, MAX_INDEX_BYTES, () => ok(line => {
    const row = parsedLine(line.bytes);
    const id = textOf(row?.['sessionId']);
    const folder = textOf(row?.['workDir']);
    if (id !== undefined && folder !== undefined) index.set(id, (index.get(id) ?? new Set()).add(folder));
    return ok(true);
  }));
  if (!read.ok) return read;
  if (!read.value.complete) return err('INPUT_TOO_LARGE');
  lastIndex = { at, index };
  return ok(index);
}

/** True for a session folder at `<place>/<project>/<session>`. The place can be a link. */
function isInPlace(sessionFolder: string, place: string): boolean {
  try {
    return realpathSync(dirname(dirname(sessionFolder))) === realpathSync(place);
  } catch {
    return false;
  }
}

/**
 * The facts of the session of a wire file of the main agent. The state of the session and the index name the folder of
 * the project. A session for which they name two folders, or none, is not taken. A session counts only at its depth
 * below the sessions folder, and the index is the one beside that folder, so no other file is opened for it.
 */
export function readKimiSession(path: string, key: Buffer, place: string): Result<KimiSession> {
  const file = kimiFile(path);
  if (file === undefined || file.agent !== 'main' || !isInPlace(file.sessionFolder, place)) return err('BAD_INPUT');
  const json = readSideJson(statePath(file), MAX_STATE_BYTES);
  if (!json.ok) return json;
  const state = fieldsOf(json.value);
  const startedAt = isoOf(state?.['createdAt']);
  if (state?.['id'] !== file.nativeId || state['version'] !== STATE_VERSION || startedAt === undefined) {
    return err('BAD_INPUT');
  }
  const index = readIndex(indexPath(place), key);
  if (!index.ok) return index;
  const folders = new Set(index.value.get(file.nativeId));
  const own = textOf(state['cwd']);
  if (own !== undefined) folders.add(own);
  const [cwd] = folders;
  if (cwd === undefined || folders.size !== 1) return err('BAD_INPUT');
  const forkedFrom = textOf(state['forkedFrom']);
  return ok({
    nativeId: file.nativeId, cwd, startedAt, forked: forkedFrom !== undefined,
    forkedFrom: forkedFrom === undefined || forkedFrom === file.nativeId || !SESSION_ID.test(forkedFrom) ? null : forkedFrom,
  });
}

/** The origin of a message. Only a message of the person, or one that was imported, has one of the first two. */
const originOf = (message: Fields | undefined): Fields | undefined => fieldsOf(message?.['origin']);

/**
 * True for a message that an undo counts: one that the person wrote or imported, and a skill or a command of a plugin
 * that the person started.
 */
function isCounted(message: Fields): boolean {
  if (message['role'] !== 'user') return false;
  if (message['origin'] === undefined) return true;
  const origin = originOf(message);
  const kind = origin?.['kind'];
  return kind === 'user' ||
    ((kind === 'skill_activation' || kind === 'plugin_command') && origin?.['trigger'] === 'user-slash');
}

/** The text of a block that the shell command of the person has between two tags, with the escapes of Kimi Code undone. */
function tagged(text: string, tag: string): string | undefined {
  const open = `<${tag}>`;
  const from = text.indexOf(open);
  const to = text.lastIndexOf(`</${tag}>`);
  if (from < 0 || to < from) return undefined;
  return text.slice(from + open.length, to)
    .replaceAll('&quot;', '"').replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&');
}

/**
 * A command that the person runs is stored as two messages: the command, then its output. They are a call and a result,
 * and each command has its own call id.
 */
function shellRows(line: Line, phase: unknown, text: string): readonly FormRow[] {
  const own = `user-shell-${line.id}`;
  if (phase === 'input') {
    const command = tagged(text, 'bash-input')?.trim();
    line.file.shell = command === undefined ? undefined : own;
    return command === undefined
      ? unknownRow(line, 'damaged') : callRows('kimi-code', line, own, SHELL, { command }, '');
  }
  const call = line.file.shell;
  line.file.shell = undefined;
  // The command stands before the stored place, so only a read from the start knows it.
  if (call === undefined && !line.fromStart) return [undoneRow(line.position)];
  const streams = [tagged(text, 'bash-stdout'), tagged(text, 'bash-stderr')].filter(part => part !== undefined);
  // An output with no command has a call id of its own, which no call opened, so it is dropped.
  return resultRows(
    line, call ?? own, streams.length === 0 ? text : streams.filter(part => part !== '').join('\n'), '',
  );
}

function userRows(line: Line, message: Fields): readonly FormRow[] {
  const parts = partsOf(message['content']);
  if (parts === undefined) return unknownRow(line, 'damaged');
  const whole = parts.text ?? '';
  const origin = originOf(message);
  if (origin?.['kind'] === 'shell_command') return shellRows(line, origin['phase'], whole);
  const attached = withoutListedFiles(whole, line.folder, RESOURCE, '</resource>');
  // The notice of a task holds the output of a command or of a subagent. It does not say which. The notice of a command
  // that moved to the background is no result of the call of that command, so its output is never stored.
  const said = origin?.['kind'] === 'task' ? withoutBlock(attached, OUTPUT_PREVIEW, '</output-preview>')
    : origin?.['variant'] === 'shell_command_backgrounded' ? withoutBlock(attached, FOREGROUND_OUTPUT) : attached;
  // A message with no origin is one that was imported from another program.
  const imported = line.imported || message['origin'] === undefined;
  const rest = mediaRows({ ...line, imported }, '', parts.pictures, parts.encoded);
  if (said === '') return rest;
  const mark = origin?.['kind'] === 'user' ? 'later' : 'no';
  return [{ ...baseRow(line, ''), type: 'prompt', text: said, mark, imported }, ...rest];
}

function answerRow(line: Line, text: unknown): readonly FormRow[] {
  if (typeof text !== 'string') return unknownRow(line, 'damaged');
  return text === '' ? [] : [{ ...baseRow(line, ''), type: 'answer', text, imported: line.imported }];
}

/** One part of an answer of the model. */
function partRows(line: Line, value: unknown): readonly FormRow[] {
  const part = fieldsOf(value);
  const type = textOf(part?.['type']);
  if (type === 'text') return answerRow(line, part?.['text']);
  if (type === 'think') return [{ ...baseRow(line, ''), type: 'dropped', what: 'reasoning', imported: line.imported }];
  return unknownRow(line, type === undefined ? 'damaged' : `content.${type}`);
}

/** The arguments of a call of an imported message, which are JSON in a text. */
function argsOf(value: unknown): Fields | undefined {
  if (typeof value !== 'string') return undefined;
  const parsed = parseJson(value);
  return parsed.ok ? fieldsOf(parsed.value) : undefined;
}

/**
 * The rows of a message that is stored whole. A live session stores only messages of the role `user` so. An import from
 * another program stores each message so, with no origin.
 */
function messageRows(line: Line, message: Fields | undefined): readonly FormRow[] {
  const role = textOf(message?.['role']);
  if (message === undefined || role === undefined) return unknownRow(line, 'damaged');
  const own = { ...line, imported: line.imported || message['origin'] === undefined };
  switch (role) {
    case 'system': return [];
    case 'user': return userRows(line, message);
    case 'tool': return resultRows(own, textOf(message['toolCallId']), message['content'], '');
    case 'assistant': {
      const { content, toolCalls } = message;
      if (!Array.isArray(content)) return unknownRow(line, 'damaged');
      const calls = Array.isArray(toolCalls) ? toolCalls.flatMap((value: unknown) => {
        const call = fieldsOf(value);
        const made = fieldsOf(call?.['function']);
        return callRows('kimi-code', own, textOf(call?.['id']), textOf(made?.['name']), argsOf(made?.['arguments']), '');
      }) : [];
      return [...content.flatMap((part: unknown) => partRows(own, part)), ...calls];
    }
    default: return unknownRow(line, `message.${role}`);
  }
}

/** The rows of one event of a turn of the model. */
function loopRows(line: Line, event: Fields | undefined): readonly FormRow[] {
  const type = textOf(event?.['type']);
  if (event === undefined || type === undefined) return unknownRow(line, 'damaged');
  switch (type) {
    case 'step.begin': case 'step.end': return [];
    case 'content.part': return partRows(line, event['part']);
    case 'tool.call':
      return callRows('kimi-code', line, textOf(event['toolCallId']), textOf(event['name']), fieldsOf(event['args']), '');
    case 'tool.result': return resultRows(line, textOf(event['toolCallId']), fieldsOf(event['result'])?.['output'], '');
    default: return unknownRow(line, `loop.${type}`);
  }
}

/** The fields that each row of one record has. */
interface Line extends RowLine {
  /** The folder of the session, for the rule for secret files. */
  readonly folder: string;
  /** The id of the record: the name of its file and the digest of its bytes. */
  readonly id: string;
  /** The position of the first row of the record. */
  readonly position: number;
  readonly fromStart: boolean;
  readonly file: FileState;
}

/** What the records of one wire file that were read say about the records after them. */
interface FileState {
  /** The positions of the first rows: of the file, and of each message that an undo can go back to. */
  readonly start: number;
  anchors: number[];
  /** The call id of the command of the person that has no output yet. */
  shell: string | undefined;
}

/**
 * A record has no id of its own, and Kimi Code writes its file again for a newer protocol, so a row is known by the
 * bytes of its record and its place in that record. The id of a call is only unique for its own agent.
 */
function ownRows(made: readonly FormRow[], record: string, sub: string | null): readonly FormRow[] {
  return made.map((row, at): FormRow => {
    const placed = row.type === 'unknown' || row.type === 'undone' ? { ...row, sub } : { ...row, sub, nativeId: record, part: at };
    return sub !== null && (placed.type === 'tool_call' || placed.type === 'tool_result')
      ? { ...placed, callId: `${sub}/${placed.callId}` } : placed;
  });
}

/** What one record gives: its rows, and what it does to the rows before it. */
function rowsOfRecord(line: Line, value: Fields, type: string, file: FileState, given: number): readonly FormRow[] {
  switch (type) {
    case 'context.append_message': {
      const message = fieldsOf(value['message']);
      if (originOf(message)?.['kind'] === 'compaction_summary') file.anchors = [];
      else if (message !== undefined && isCounted(message)) {
        if (file.anchors.length >= MAX_ANCHORS) file.anchors.shift();
        file.anchors.push(given);
      }
      return messageRows(line, message);
    }
    case 'context.append_loop_event': return loopRows(line, fieldsOf(value['event']));
    // No undo goes back past a compaction.
    case 'context.apply_compaction':
      file.anchors = [];
      return summaryRows(line, '', value['summary']);
    case 'context.clear':
      file.anchors = [];
      return [undoneRow(file.start)];
    case 'context.undo': {
      const count = value['count'];
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) return unknownRow(line, 'damaged');
      const [from = given] = file.anchors.splice(-count);
      return [undoneRow(from)];
    }
    default: return SILENT.has(type) ? [] : unknownRow(line, type);
  }
}

type Opened = OpenedFile<NamedFile>;

const subOf = (name: string): string | null => (name === 'main' ? null : name.slice('agent-'.length, -'.jsonl'.length));

function reader(
  session: KimiSession, files: readonly Opened[], fromStart: boolean, maxBytes: number,
): FormRead {
  /** The count of rows that were given, which is the position of the next one. */
  let given = 0;
  let file: FileState = { start: 0, anchors: [], shell: undefined };
  const next = fileChunks(files, maxBytes, ({ file: { name } }, first, rows) => {
    if (first) file = { start: given, anchors: [], shell: undefined };
    const sub = subOf(name);
    return (source: SourceLine) => {
      // A blank line is no record.
      if (source.bytes.length === 0) return ok(true);
      const value = parsedLine(source.bytes);
      const type = textOf(value?.['type']);
      const at = isoOf(value?.['time']);
      const time: FormTime | null = at === undefined ? null : { at, exact: true };
      const line: Line = {
        folder: session.cwd, time,
        // A fork holds copies of the records of its original, with their own times.
        imported: session.forkedFrom !== null && at !== undefined && at < session.startedAt,
        start: source.start, bytes: source.bytes.length,
        id: `${name}@${createHash('sha256').update(source.bytes).digest('base64url')}`, position: given, fromStart, file,
      };
      // In a normal read, an undo or a clear asks for a read from the start, which finds what it marks.
      const made = value === undefined || type === undefined
        ? unknownRow(line, 'damaged') : rowsOfRecord(line, value, type, file, given);
      rows.push(...ownRows(made, line.id, sub));
      given += made.length;
      return ok(true);
    };
  });
  return { fromStart, next };
}

/** A normal read goes on at the stored places. A new file of a subagent asks for a read of all files from their start. */
function openSession(options: KimiOptions, session: KimiSession, offsets: SourceOffsets | undefined): Result<FormRead> {
  for (const { path } of options.files) {
    const usable = withSourceHandle(path, () => ok(undefined));
    if (!usable.ok) return usable;
  }
  const opened = openFiles(options.files, options.key, offsets);
  if (!opened.ok) return opened;
  return ok(reader(session, opened.value.files, opened.value.fromStart, options.maxBytes ?? MAX_BATCH_BYTES));
}

/** The source of one Kimi Code session. It reads the facts of the session here, and the records at each `open`. */
export function kimiSource(options: KimiOptions): Result<FormSource> {
  const [main] = options.files;
  if (main?.name !== 'main') return err('BAD_INPUT');
  const facts = readKimiSession(main.path, options.key, options.place);
  if (!facts.ok) return facts;
  const agent: Result<AgentKey> = parseAgentKey('kimi-code');
  if (!agent.ok) return agent;
  const { nativeId, cwd, startedAt, forkedFrom } = facts.value;
  const session: FormSession = {
    agent: agent.value, way: 'reader', nativeId, folder: cwd, startedAt: { at: startedAt, exact: true },
    productVersion: null, gitBranch: null,
    copyOf: forkedFrom !== null && isStoredNativeId(forkedFrom) ? { agent: agent.value, nativeId: forkedFrom } : null,
    parent: null,
  };
  return ok({ session, reader: KIMI_READER, open: offsets => openSession(options, facts.value, offsets) });
}
