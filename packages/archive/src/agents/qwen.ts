import { basename, dirname } from 'node:path';
import { err, isStoredNativeId, ok, parseAgentKey } from '@internal/contract';
import type { AgentKey, Result } from '@internal/contract';
import { jsonText } from '../json-text.js';
import type { SourceLine } from '../parser/source-reader.js';
import { LISTED_FILE_DROP } from '../redact/secret-files.js';
import type { FormRow, FormSession, FormSource } from './form.js';
import {
  baseRow, callRows, mediaRows, resultRows, summaryRows, textOf, unknownRow, withoutBlock, withoutListedFiles,
} from './rows.js';
import type { RowLine } from './rows.js';
import { fieldsOf } from './tools.js';
import type { Fields } from './tools.js';
import { firstLine, openTree } from './tree.js';
import type { Entry, TreeFile } from './tree.js';

/**
 * The reader of Qwen Code session files. One file is one session, and each line is a record of a tree: it names its
 * parent. Qwen Code takes the last record of the conversation as the leaf when it loads a session. It keeps the session
 * of a project in a folder that it names after the project, and moves an old session to the `archive` folder there. No
 * record shows a headless run, so no prompt is `typed`.
 */

/** The version of this reader. A change of the rows that it gives needs a new one. */
export const QWEN_READER = '1';
const MAX_ID_CHARS = 200;
const SESSION_FILE = /^([0-9a-fA-F-]{32,36})\.jsonl$/u;
/** The folder of the old sessions, in the folder of the sessions. */
const ARCHIVE_FOLDER = /^archive$/u;
/** System records that Qwen Code keeps beside the tree: they never move its leaf. */
const BESIDE: ReadonlySet<unknown> = new Set([
  'session_artifact_event', 'session_artifact_snapshot', 'session_sources_snapshot', 'generated_ui_state',
  'managed_session_header_v1', 'managed_session_event_v1', 'managed_session_commit_v1', 'managed_session_snapshot_base_v1',
]);
/** System records that say nothing for us: settings, the state of the program, and what the screen shows. */
const SILENT_RECORDS: ReadonlySet<unknown> = new Set([
  ...BESIDE, 'agent_bootstrap', 'agent_launch_prompt', 'agent_retry', 'agent_session_ready', 'at_command',
  'attribution_snapshot', 'background_notification_delivery', 'background_task_completed', 'branch_checkpoint',
  'code_mode_tool_result', 'custom_title', 'file_history_snapshot', 'goal_runtime', 'goal_state', 'goal_turn_end',
  'input_rejected', 'memory_catalog_snapshot', 'microcompaction', 'omni_recall', 'parent_session',
  'permission_context_snapshot', 'rewind', 'session_approval_mode', 'session_automatic_memory', 'session_clear',
  'session_execution_engine', 'session_model', 'session_source', 'session_workflow_mode', 'slash_command',
  'tool_loop_end', 'turn_attempt', 'turn_result', 'ui_telemetry', 'user_text_elements',
]);
/** The text before an attached file, and the text after the last one. */
const ATTACHED = /\nContent from ([^\n]*?):\n/gu;
const ATTACHED_END = '\n--- End of content ---';
/** The part that an editor makes of a file: its address, then its content to the end of the part. */
const EDITOR_FILE = /^File: ([a-z][a-z0-9+.-]*:[^\n]*)\n/gu;
/** The text before the content of an MCP resource, with the server and the address, and the start of the text after it. */
const RESOURCE = /--- Content from MCP resource ([^\n]*) \[[^\]\n]*\] ---\n/gu;
const RESOURCE_END = '\n--- End of MCP resource ';
const SNAPSHOT = '<state_snapshot>';
/** The start of a block of output in the notice of a task. */
const TASK_OUTPUT = /<(?:result|output-tail)\b[^>]*>/u;

export interface QwenOptions {
  readonly file: string;
  /** The HMAC key from `state.json`, as bytes. */
  readonly key: Buffer;
  /** The most source bytes of one batch. A test passes less. */
  readonly maxBytes?: number;
  /** The most source bytes of one chunk of a read from the start. A test passes less. */
  readonly sliceBytes?: number;
}

/** What the first record of a file says. */
export interface QwenSession {
  readonly nativeId: string;
  readonly cwd: string;
  readonly startedAt: string;
  readonly version: string | null;
  readonly gitBranch: string | null;
  /** The session that this one is a copy of. */
  readonly forkedFrom: string | null;
}

/** The project folder, the id and the place of a session file, or undefined for another name. */
export function qwenFile(path: string): { readonly project: string; readonly id: string; readonly archived: boolean } | undefined {
  const id = SESSION_FILE.exec(basename(path))?.[1];
  if (id === undefined) return undefined;
  const into = dirname(path);
  const archived = ARCHIVE_FOLDER.test(basename(into));
  return { project: dirname(archived ? dirname(into) : into), id, archived };
}

/** The name that Qwen Code gives the folder of a project. */
const projectName = (cwd: string): string =>
  (process.platform === 'win32' ? cwd.toLowerCase() : cwd).replace(/[^a-zA-Z0-9]/gu, '-');

/** The first record of a file, and nothing else of it. A file in the folder of another project is not ours. */
export function readQwenSession(path: string, key: Buffer): Result<QwenSession> {
  const first = firstLine(path, key);
  if (!first.ok) return first;
  const nativeId = textOf(first.value?.['sessionId']);
  const cwd = textOf(first.value?.['cwd']);
  const startedAt = textOf(first.value?.['timestamp']);
  const file = qwenFile(path);
  if (nativeId === undefined || nativeId.length > MAX_ID_CHARS || cwd === undefined || startedAt === undefined ||
    file === undefined || basename(file.project) !== projectName(cwd)) return err('BAD_INPUT');
  const forkedFrom = textOf(fieldsOf(first.value?.['forkedFrom'])?.['sessionId']);
  return ok({
    nativeId, cwd, startedAt, version: textOf(first.value?.['version']) ?? null,
    gitBranch: textOf(first.value?.['gitBranch']) ?? null,
    forkedFrom: forkedFrom === undefined || forkedFrom === nativeId ? null : forkedFrom,
  });
}

function entryOf(line: Fields): Entry | undefined {
  const id = textOf(line['uuid']);
  if (id === undefined || (line['type'] === 'system' && BESIDE.has(line['subtype']))) return undefined;
  return { id, parentId: textOf(line['parentUuid']) ?? null };
}

/** The fields that each row of one record has. */
interface Line extends RowLine {
  readonly uuid: string;
  /** The folder of the session, for the rule for secret files. */
  readonly folder: string;
}

const isImage = (data: unknown): boolean => textOf(fieldsOf(data)?.['mimeType'])?.startsWith('image/') === true;

/** A part that the reader can not take is counted by the name of its first field. */
const unknownPart = (line: Line, where: string, part: Fields | undefined): readonly FormRow[] => {
  const name = part === undefined ? undefined : Object.keys(part)[0];
  return unknownRow(line, name === undefined ? 'damaged' : `${where}.${name}`);
};

/**
 * A notice of a shell or monitor task holds the output of a program. A shell notice has the end of the output in
 * `<output-tail>`, after `<result>` if there is an error text.
 */
function withoutTaskOutput(text: string): string {
  if (!text.includes('<task-notification>') || !text.includes('<kind>')) return text;
  return withoutBlock(text, TASK_OUTPUT, '</result>', '</output-tail>');
}

/** The texts of one message are one prompt. A person typed it only if the record says so. */
function userRows(line: Line, record: Fields, parts: readonly (Fields | undefined)[]): readonly FormRow[] {
  const texts: string[] = [];
  const rest: FormRow[] = [];
  let pictures = 0;
  let encoded = 0;
  for (const part of parts) {
    if (typeof part?.['text'] === 'string' && part['thought'] !== true) {
      texts.push(withoutListedFiles(part['text'], line.folder, EDITOR_FILE));
    } else if (part?.['inlineData'] !== undefined) {
      if (isImage(part['inlineData'])) pictures += 1;
      else encoded += 1;
    } else rest.push(...unknownPart(line, 'user', part));
  }
  rest.push(...mediaRows(line, line.uuid, pictures, encoded));
  const subtype = record['subtype'];
  const person = subtype === undefined ? record['provenance'] === 'real_user' : subtype === 'mid_turn_user_message';
  const referenced = withoutListedFiles(texts.join(''), line.folder, ATTACHED, ATTACHED_END);
  const attached = withoutListedFiles(referenced, line.folder, RESOURCE, RESOURCE_END);
  const said = person ? attached : withoutTaskOutput(attached);
  if (said === '') return rest;
  const mark = person ? 'later' : 'no';
  return [{ ...baseRow(line, line.uuid), type: 'prompt', text: said, mark, imported: line.imported }, ...rest];
}

/** The rows of an answer of the model, in the order of its parts. Each text is a row of its own. */
function answerRows(line: Line, parts: readonly (Fields | undefined)[]): readonly FormRow[] {
  let texts = 0;
  return parts.flatMap((part, at): readonly FormRow[] => {
    const call = fieldsOf(part?.['functionCall']);
    if (call !== undefined) {
      // A call with no id gets one of its own, so two of them in one record stay apart.
      const own = `${line.uuid}:${at}`;
      return callRows('qwen-code', line, textOf(call['id']) ?? own, textOf(call['name']), call['args'], own);
    }
    if (part?.['thought'] === true) {
      return [{ ...baseRow(line, line.uuid, at), type: 'dropped', what: 'reasoning', imported: line.imported }];
    }
    if (part?.['inlineData'] !== undefined) {
      return mediaRows(line, line.uuid, isImage(part['inlineData']) ? 1 : 0, isImage(part['inlineData']) ? 0 : 1);
    }
    const said = part?.['text'];
    if (typeof said !== 'string') return unknownPart(line, 'assistant', part);
    if (said === '') return [];
    texts += 1;
    return [{ ...baseRow(line, line.uuid, texts - 1), type: 'answer', text: said, imported: line.imported }];
  });
}

/**
 * Text and data beside a result belong to the response before them, and what stands before the first response belongs
 * to that one. So the call of that response judges them too.
 */
function toolRows(line: Line, record: Fields, parts: readonly (Fields | undefined)[]): readonly FormRow[] {
  const results: { readonly response: Fields; readonly beside: Fields[] }[] = [];
  const early: Fields[] = [];
  for (const part of parts) {
    const response = fieldsOf(part?.['functionResponse']);
    if (response !== undefined) results.push({ response, beside: results.length === 0 ? early : [] });
    else if (part !== undefined) (results.at(-1)?.beside ?? early).push(part);
  }
  if (results.length === 0) return unknownRow(line, 'damaged');
  const callOf = textOf(fieldsOf(record['toolCallResult'])?.['callId']) ?? line.uuid;
  return results.flatMap(({ response, beside }, at): readonly FormRow[] => {
    const callId = textOf(response['id']) ?? callOf;
    const own = `${line.uuid}:${at}`;
    const value = fieldsOf(response['response']);
    const said = [value?.['output'], value?.['error']].find(one => typeof one === 'string') ?? jsonText(value ?? {});
    const text = beside.flatMap(part => textOf(part['text']) ?? []).join('');
    const data = beside.flatMap(part => part['inlineData'] ?? []);
    const pictures = data.filter(isImage).length;
    return [
      // A response that can not be written gives the marker for the whole result, never a part of it.
      ...resultRows(line, callId, said === undefined ? LISTED_FILE_DROP : `${said as string}${text}`, own),
      ...mediaRows(line, own, pictures, data.length - pictures),
    ];
  });
}

/** The summary of a compaction is the first text of the history that Qwen Code makes. The rest holds copies. */
function compressionRows(line: Line, payload: unknown): readonly FormRow[] {
  const history = fieldsOf(payload)?.['compressedHistory'];
  const parts = Array.isArray(history) ? fieldsOf(history[0])?.['parts'] : undefined;
  const summary = Array.isArray(parts)
    ? parts.map(part => textOf(fieldsOf(part)?.['text'])).find(text => text?.includes(SNAPSHOT)) : undefined;
  return summary === undefined ? unknownRow(line, 'system.chat_compression') : summaryRows(line, line.uuid, summary);
}

function systemRows(line: Line, record: Fields): readonly FormRow[] {
  const subtype = textOf(record['subtype']);
  if (subtype === 'chat_compression') return compressionRows(line, record['systemPayload']);
  if (SILENT_RECORDS.has(subtype)) return [];
  return unknownRow(line, subtype === undefined ? 'damaged' : `system.${subtype}`);
}

/** The rows of one line of a file. A line that is no record of Qwen Code is counted, never thrown. */
function rowsOfLine(session: QwenSession, record: Fields | undefined, source: SourceLine): readonly FormRow[] {
  const at = textOf(record?.['timestamp']);
  const type = textOf(record?.['type']);
  const uuid = textOf(record?.['uuid']);
  const line: Line = {
    uuid: uuid ?? '', folder: session.cwd, time: at === undefined ? null : { at, exact: true },
    // A copy of a session says which session each record comes from.
    imported: record?.['forkedFrom'] !== undefined, start: source.start, bytes: source.bytes.length,
  };
  if (record === undefined || type === undefined || uuid === undefined) return unknownRow(line, 'damaged');
  if (type === 'system') return systemRows(line, record);
  if (type !== 'user' && type !== 'assistant' && type !== 'tool_result') return unknownRow(line, type);
  const list = fieldsOf(record['message'])?.['parts'];
  if (!Array.isArray(list)) return unknownRow(line, 'damaged');
  const parts = list.map(fieldsOf);
  if (type === 'user') return userRows(line, record, parts);
  return type === 'assistant' ? answerRows(line, parts) : toolRows(line, record, parts);
}

/** The source of one Qwen Code session. It reads the first record here, and the records at each `open`. */
export function qwenSource(options: QwenOptions): Result<FormSource> {
  const header = readQwenSession(options.file, options.key);
  if (!header.ok) return header;
  const agent: Result<AgentKey> = parseAgentKey('qwen-code');
  if (!agent.ok) return agent;
  const { nativeId, cwd, startedAt, version, gitBranch, forkedFrom } = header.value;
  const session: FormSession = {
    agent: agent.value, way: 'reader', nativeId, folder: cwd, startedAt: { at: startedAt, exact: true },
    productVersion: version, gitBranch,
    copyOf: forkedFrom !== null && isStoredNativeId(forkedFrom) ? { agent: agent.value, nativeId: forkedFrom } : null,
    parent: null,
  };
  const tree: TreeFile = {
    ...options, entryOf, isHeader: () => false, rowsOf: (line, at) => rowsOfLine(header.value, line, at),
  };
  return ok({ session, reader: QWEN_READER, open: offsets => openTree(tree, offsets) });
}
