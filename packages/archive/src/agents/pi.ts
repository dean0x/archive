import { basename, dirname } from 'node:path';
import { err, isStoredNativeId, ok, parseAgentKey } from '@internal/contract';
import type { AgentKey, Result } from '@internal/contract';
import type { SourceLine } from '../parser/source-reader.js';
import type { FormRow, FormSession, FormSource } from './form.js';
import { baseRow, callRows, mediaRows, partsOf, resultRows, summaryRows, textOf, unknownRow, withoutListedFiles } from './rows.js';
import type { RowLine } from './rows.js';
import { fieldsOf } from './tools.js';
import type { Fields } from './tools.js';
import { firstLine, openTree } from './tree.js';
import type { Entry, TreeFile } from './tree.js';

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
  /** The most source bytes of one batch. A test passes less. */
  readonly maxBytes?: number;
  /** The most source bytes of one chunk of a read from the start. A test passes less. */
  readonly sliceBytes?: number;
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

/** A folder that Pi names after a project. A session folder that a variable gives has another name. */
const PROJECT_FOLDER = /^--.*--$/su;

/** The name that Pi gives the folder of a project, with the separators of each system. */
const projectFolder = (cwd: string): string => `--${cwd.replace(/^[/\\]/u, '').replace(/[/\\:]/gu, '-')}--`;

/**
 * The header of a file, and nothing else of it. An import of Pi copies a file into the folder of the present project
 * and keeps its header, so a file in the folder of another project than the header names is not taken.
 */
export function readPiSession(path: string, key: Buffer): Result<PiSession> {
  const first = firstLine(path, key);
  if (!first.ok) return first;
  const session = sessionOf(first.value);
  if (session === undefined) return err('BAD_INPUT');
  const into = basename(dirname(path));
  return PROJECT_FOLDER.test(into) && into !== projectFolder(session.cwd) ? err('BAD_INPUT') : ok(session);
}

function entryOf(line: Fields): Entry | undefined {
  if (line['type'] === 'session') return undefined;
  const id = textOf(line['id']);
  return id === undefined ? undefined : { id, parentId: textOf(line['parentId']) ?? null };
}

/** The fields that each row of one entry has. */
interface Line extends RowLine {
  readonly id: string;
  /** The folder of the session, for the rule for secret files. */
  readonly folder: string;
}

function userRows(line: Line, content: unknown): readonly FormRow[] {
  const parts = partsOf(content);
  if (parts === undefined) return unknownRow(line, 'damaged');
  const rest = mediaRows(line, line.id, parts.pictures, parts.encoded);
  // Pi puts a file that the person attaches into the message, in a `<file>` block with its path.
  const said = withoutListedFiles(parts.text ?? '', line.folder, ATTACHED, ATTACHED_END);
  if (said === '') return rest;
  const mark = said.trimStart().startsWith(SKILL_BLOCK) ? 'no' : 'later';
  return [{ ...baseRow(line, line.id), type: 'prompt', text: said, mark, imported: line.imported }, ...rest];
}

/** The rows of an answer of the model, in the order of its blocks. Each text block is a row of its own. */
function answerRows(line: Line, content: unknown): readonly FormRow[] {
  if (!Array.isArray(content)) return unknownRow(line, 'damaged');
  let texts = 0;
  return content.flatMap((value: unknown, at): readonly FormRow[] => {
    const block = fieldsOf(value);
    const type = textOf(block?.['type']);
    if (type === 'toolCall') {
      return callRows('pi', line, textOf(block?.['id']), textOf(block?.['name']), block?.['arguments'], `${line.id}:${at}`);
    }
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
    case 'toolResult': return resultRows(line, textOf(message['toolCallId']), message['content'], line.id);
    case 'bashExecution': {
      const { command, output } = message;
      if (typeof command !== 'string' || typeof output !== 'string') return unknownRow(line, 'damaged');
      // The command and its output are a call and a result. The row has no call id, so the entry gives it.
      return [...callRows('pi', line, line.id, SHELL, { command }, line.id), ...resultRows(line, line.id, output, line.id)];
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
    case 'compaction': case 'branch_summary': return summaryRows(line, line.id, value['summary']);
    default: return unknownRow(line, type);
  }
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
  const tree: TreeFile = {
    ...options, entryOf,
    isHeader: line => line['type'] === 'session',
    rowsOf: (line, at) => rowsOfLine(header.value, line, at),
  };
  return ok({ session, reader: PI_READER, open: offsets => openTree(tree, offsets) });
}
