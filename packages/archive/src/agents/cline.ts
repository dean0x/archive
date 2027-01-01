import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { err, isStoredNativeId, ok, parseAgentKey } from '@internal/contract';
import type { AgentKey, ErrorCode, Result } from '@internal/contract';
import { readSourceHead, statPath } from '../fsx.js';
import { jsonText } from '../json-text.js';
import { LISTED_FILE_DROP, NO_CALL_DROP } from '../redact/secret-files.js';
import { MAX_DOCUMENT_BYTES, documentSource, readDocument } from './document.js';
import type { DocumentItem, DocumentRows } from './document.js';
import { readSideJson } from './files.js';
import { asOnlyHere } from './form.js';
import type { FormRow, FormSession, FormSource } from './form.js';
import { fitsKeyDepth, sessionIdFor } from './identity.js';
import type { ListedFile, ListedSession, SessionHead } from './readers.js';
import {
  baseRow, callRows, isListedAddress, mediaRows, resultRows, summaryRows, unknownRow, withoutBlock, withoutListedFences,
  withoutListedFiles,
} from './rows.js';
import type { RowLine } from './rows.js';
import { isHomePath } from './table.js';
import { fieldsOf, toolTableOf } from './tools.js';
import type { Fields } from './tools.js';

/**
 * The reader of Cline. A session is `<id>/<id>.messages.json`, one document that Cline writes again in place, with its
 * manifest `<id>/<id>.json` beside it. Each helper of the session is one more document in that folder. No database, no
 * compaction file and no log of Cline is opened.
 */
export const CLINE_READER = '2';

const DOCUMENT_END = '.messages.json';
const SESSION_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$/u;
const MAX_MANIFEST_BYTES = 1024 * 1024;
/** The start of a document, which holds its origin and the id of its first message. */
const HEAD_BYTES = 16 * 1024;
/** A file that did not change for this long is not one that Cline writes just now. */
const SETTLE_MS = 60_000;
/** The most other sessions that are read in full to find the original of a copy. */
const MAX_CANDIDATES = 16;
/** The most forks with no message of their own that are passed to find the original. */
const MAX_FORK_STEPS = 16;
const MAX_ID_LENGTH = 512;
/** The most parts of one run, so that the number of a part also holds the number of its run. */
const RUN_PARTS = 4096;
const MAX_ACTIVITIES = 256;
const MAX_NOTICES = 4;

const FIRST_ID = /"messages"\s*:\s*\[\s*\{\s*(?:"role"\s*:\s*"(?:user|assistant)"\s*,\s*)?"id"\s*:\s*"([^"\\]{1,256})"/u;
const NO_MESSAGES = /"messages"\s*:\s*\[\s*\]/u;
const ORIGIN_VERSION = /"origin"\s*:\s*\{[^{}]{0,2000}?"version"\s*:\s*"([^"\\]{1,64})"/u;
const VERSION = /^[\x20-\x7e]{1,64}$/u;

const EMPTY_CONTENT = 'ERROR: EMPTY CONTENT';
const PROGRAM_STARTS = ['<hook_context', '[SYSTEM] This run is not complete'];
/** Texts that Cline sends in the place of the person. */
const PROGRAM_PROMPTS = ['[TASK RESUMPTION]', 'The user approved switching to act mode. Continue with the approved plan now.'];
/** The start of the answers of the helpers of a team, which no argument binds to the call that started them. */
const TEAM = 'System-delivered teammate async run updates:';
/** The start of the message that a continued task of the older program holds after all of its old messages. */
const WARNING = 'Warning: this is a legacy conversation, which means tool names may have changed.';
const SUMMARY = 'Context summary:';
const COMPACTION_KINDS = new Set([
  'auto_compaction', 'manual_compaction', 'compaction_budget_emergency', 'compaction', 'compaction_summary',
]);
const NOTICE_KINDS = new Set([
  'completion_reminder', 'loop_detection_notice', 'mistake_stop_notice', 'recovery_notice',
]);

const INPUT_TAG = /^<user_input mode="([^"\n]{0,32})">/u;
const INPUT_END = '</user_input>';
const TYPED_MODES = new Set(['act', 'plan', 'yolo']);
const NOTICE_START = '<mode_notice>';
const NOTICE_END = '</mode_notice>';
/** The blocks that Cline adds after a typed text. */
const ADDED = 'file_content|folder_content|url_content|workspace_diagnostics|terminal_output|git_working_state|git_commit';
const ADDED_START = new RegExp(`^<(?:${ADDED})\\b`, 'u');
/** The first of these blocks that stands on a line of its own, after the words of the person. */
const ADDED_LINE = new RegExp(`^<(?:${ADDED})\\b`, 'mu');
/**
 * What is added to the number of a part for the note with the added blocks, which has the id of its message. The prompt
 * keeps the number. No number of a part, of a picture or of a summary reaches this, so no other row of the message has
 * the key of the note. Row ids are stored for good.
 */
const NOTE_PARTS = 2 ** 48;
const ADDED_ENDS = ADDED.split('|').map(name => `</${name}>`);
/** Terminal text that the editor adds (tag cli-v3.0.77, `vscode/src/extension.ts`): `Terminal output:` and a fence. */
const TERMINAL_TEXT = /^Terminal output:[ \t]*\r?\n```/mu;
/** The blocks that can hold the text of any file, and name none. */
const UNNAMED_BLOCK = /<(?:folder_content|terminal_output|git_working_state|git_commit|workspace_diagnostics)\b[^>]*>/u;
const FILE_HEADER = /<file_content\b(?: path="([^"\n]*)"(?=[ >]))?[^>\n]*>/gu;
const URL_HEADER = /<url_content\b(?: url="([^"\n]*)"(?=[ >]))?[^>\n]*>/gu;

interface Imported {
  readonly tool: string;
  readonly session: string;
  readonly at: number;
}

interface Manifest {
  readonly cwd: string;
  readonly startedAt: string;
  /** True if a person typed in a terminal or an editor: no schedule, no import, no chat connector. */
  readonly byPerson: boolean;
  readonly mode: string | undefined;
  readonly version: string | undefined;
  /** True for a task of the older program that was continued here. */
  readonly legacy: boolean;
  readonly fork: string | undefined;
  readonly imported: Imported | undefined;
}

const isFlag = (value: unknown): value is boolean | undefined => value === undefined || typeof value === 'boolean';
const isText = (value: unknown): value is string | undefined => value === undefined || typeof value === 'string';
const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));

function importedOf(value: unknown): Imported | undefined {
  const { tool, sourceSessionId: session, importedAt: at } = fieldsOf(value) ?? {};
  return typeof tool === 'string' && typeof session === 'string' && isTime(at)
    ? { tool, session, at: Date.parse(at) } : undefined;
}

/** The facts of a manifest, or undefined if a member that the reader takes has a wrong type. */
function factsOf(manifest: Fields): Manifest | undefined {
  const { version, cwd, started_at: started, interactive } = manifest;
  const metadata = fieldsOf(manifest['metadata'] ?? {});
  if (version !== 1 || typeof cwd !== 'string' || !isHomePath(cwd) || !isTime(started)) return undefined;
  if (!isFlag(interactive) || metadata === undefined) return undefined;
  const origin = fieldsOf(metadata['sessionHistoryOrigin'] ?? {});
  const { transport, legacyTask, migratedFromLegacyTask: migrated, fork, importedFrom } = metadata;
  if (origin === undefined || !isFlag(legacyTask) || !isFlag(migrated)) return undefined;
  const { mode, version: product } = origin;
  if (!isText(mode) || !isText(product)) return undefined;
  const forked = fieldsOf(fork)?.['forkedFromSessionId'];
  if (fork !== undefined && typeof forked !== 'string') return undefined;
  const imported = importedOf(importedFrom);
  if (importedFrom !== undefined && imported === undefined) return undefined;
  return {
    cwd, startedAt: new Date(started).toISOString(), mode, version: product,
    byPerson: interactive === true && mode === 'user' && transport === undefined,
    legacy: legacyTask === true || migrated === true,
    fork: typeof forked === 'string' ? forked : undefined, imported,
  };
}

function readManifest(path: string, id: string): Result<Manifest> {
  const read = readSideJson(path, MAX_MANIFEST_BYTES);
  if (!read.ok) return read;
  const value = fieldsOf(read.value);
  if (value === undefined || typeof value['session_id'] !== 'string') return err('BAD_INPUT');
  // Cline writes the manifest in place too, so another id can be a state that passes.
  if (value['session_id'] !== id) return err('CONCURRENT_CHANGE');
  const facts = factsOf(value);
  if (facts === undefined) return err('BAD_INPUT');
  // Cline names the source of an import after it writes the session.
  return facts.mode === 'import' && facts.imported === undefined ? err('CONCURRENT_CHANGE') : ok(facts);
}

/** What the source of a copy holds. */
interface Original {
  readonly copyOf?: string;
  /** The session that the copy waits for, if it is there. */
  readonly parent?: string;
  readonly held: ReadonlySet<string>;
}

const NO_ORIGINAL: Original = Object.freeze({ held: new Set<string>() });

/** The ids of the messages of a document, and a key of each of its rows. */
interface Index {
  readonly ids: ReadonlySet<string>;
  readonly keys: ReadonlySet<string>;
  /** True if a row is from after the start of the session: a fork with nothing typed in it has none. */
  readonly own: boolean;
}

interface Member {
  readonly family: Family;
  readonly id: string;
  /** The id of the session of the folder. A helper has another `id`. */
  readonly root: string;
  readonly document: string;
  readonly manifest: string;
}

/** The sessions of one listing, so that the search for an original reads each of them one time at most. */
interface Family {
  readonly roots: Map<string, Member>;
  starts?: Starts;
  readonly indexes: Map<string, Result<Index>>;
}

interface Starts {
  /** The sessions by the id of their first message. */
  readonly byFirst: ReadonlyMap<string, readonly Member[]>;
  /** The sessions whose document Cline writes just now, with no first message in its start. */
  readonly unsure: readonly Member[];
}

/** What the reader knows of each session that it listed. */
const MEMBERS = new WeakMap<ListedSession, Member>();
const isHelper = (member: Member): boolean => member.id !== member.root;

export const isClineDocument = (name: string): boolean => name.endsWith(DOCUMENT_END);

function realOf(place: string): string | undefined {
  try {
    return realpathSync(place);
  } catch {
    return undefined;
  }
}

/** The sessions of the listed documents: `<place>/<id>/<name>.messages.json` and nothing deeper. */
export function clineSessions(files: readonly ListedFile[]): readonly ListedSession[] {
  const places = new Map<string, string | undefined>();
  const found = files.flatMap(file => {
    if (!places.has(file.place)) places.set(file.place, realOf(file.place));
    const folder = dirname(file.path);
    const root = basename(folder);
    const name = file.name.slice(0, -DOCUMENT_END.length);
    const fits = dirname(folder) === places.get(file.place) && SESSION_NAME.test(root) && SESSION_NAME.test(name);
    return fits ? [{ file, folder, root, name }] : [];
  });
  const family: Family = { roots: new Map(), indexes: new Map() };
  const sessions = new Map<string, ListedSession>();
  const add = ({ file, folder, root }: (typeof found)[number], id: string): void => {
    if (sessions.has(id)) return;
    const member = { family, id, root, document: file.path, manifest: join(folder, `${root}.json`) };
    const session = { id, files: [{ ...file, name: 'main' }] };
    MEMBERS.set(session, member);
    sessions.set(id, session);
    if (id === root) family.roots.set(id, member);
  };
  for (const one of found) if (one.name === one.root) add(one, one.root);
  // A helper of a folder with no session of its own is not read, and an empty document of a helper stays quiet.
  for (const one of found) {
    const root = family.roots.get(one.root);
    const beside = root?.manifest === join(one.folder, `${one.root}.json`);
    if (one.name !== one.root && beside && one.file.size > 0) add(one, `${one.root}__${one.name}`);
  }
  return [...sessions.values()];
}

/** True if a file changed a short time ago, so that Cline can still write it. */
function recent(path: string): boolean {
  const stat = statPath(path);
  return stat.ok && stat.value !== undefined && Date.now() - Number(stat.value.mtimeNs / 1_000_000n) < SETTLE_MS;
}

/** True if another file that could not be taken can be taken in a short time. */
const written = (path: string, code: ErrorCode): boolean =>
  (code === 'CONCURRENT_CHANGE' || code === 'BAD_INPUT') && recent(path);

function startOf(path: string): string {
  const head = readSourceHead(path, HEAD_BYTES);
  return head.ok ? head.value.toString('utf8') : '';
}

function messagesOf(document: unknown): Result<readonly unknown[]> {
  const fields = fieldsOf(document);
  const messages = fields?.['messages'];
  return fields?.['version'] === 1 && Array.isArray(messages) ? ok(messages) : err('BAD_INPUT');
}

interface Call {
  readonly key: string;
  readonly tool: string;
}

/** The state of one read of the messages in their order. */
interface Reading {
  readonly manifest: Manifest;
  readonly helper: boolean;
  readonly original: Original;
  /** The ids of the messages of the document, as they are stored. */
  readonly ids: ReadonlySet<string>;
  /** The position of the warning of a continued old task, or -1. */
  readonly warning: number;
  /** For each call id, the count of its calls so far. */
  readonly counts: Map<string, number>;
  /** For each call id, the call with no result, or `many` if more than one waits. */
  readonly waiting: Map<string, Call | 'many'>;
  readonly activities: Set<string>;
}

interface Message {
  readonly line: RowLine;
  readonly position: number;
  /** The id that the message had before Cline split it, or undefined for a message with no id. */
  readonly id: string | undefined;
  readonly person: boolean;
  readonly metadata: Fields;
  /** True for an error of the program, which is no answer. */
  readonly error: boolean;
  /** True for a message of an import from another program. */
  readonly foreign: boolean;
}

interface Taken extends DocumentItem {
  readonly id?: string;
}

/** A row for a part that the reader does not take. */
function unknown(message: Pick<Message, 'line'>, name: string, value: unknown): readonly FormRow[] {
  return unknownRow({ ...message.line, bytes: Buffer.byteLength(jsonText(value) ?? '') }, name);
}

/** The text without the notes about the mode at its start. A note with no end takes all with it. */
function withoutNotice(text: string): string {
  let rest = text;
  for (let count = 0; count < MAX_NOTICES && rest.trimStart().startsWith(NOTICE_START); count += 1) {
    const end = rest.indexOf(NOTICE_END);
    if (end < 0) return '';
    rest = rest.slice(end + NOTICE_END.length).trimStart();
  }
  return rest;
}

/** A user text without the tag around a typed input, and the mode that the tag names. */
function typedOf(text: string): { readonly text: string; readonly mode?: string } {
  const outer = withoutNotice(text);
  const tag = INPUT_TAG.exec(outer);
  const end = outer.lastIndexOf(INPUT_END);
  if (tag === null || end < tag[0].length) return { text: outer };
  const after = outer.slice(end + INPUT_END.length).trim();
  if (after !== '' && !ADDED_START.test(after)) return { text: outer };
  const inner = withoutNotice(outer.slice(tag[0].length, end));
  return { text: after === '' ? inner : `${inner}\n\n${after}`, mode: tag[1]! };
}

/**
 * The text without what Cline added that can hold the text of a listed file. The editor selection of a file is its
 * `@/path` and a fence, with no other mark.
 */
function withoutAdded(text: string, folder: string): string {
  const blocks = withoutBlock(text, UNNAMED_BLOCK, ...ADDED_ENDS);
  const files = withoutListedFiles(blocks, folder, FILE_HEADER, '</file_content>');
  const pages = withoutListedFiles(files, folder, URL_HEADER, '</url_content>');
  return withoutListedFences(withoutBlock(pages, TERMINAL_TEXT, '\n```'), folder).text;
}

function userRows(reading: Reading, message: Message, text: string, part: number): readonly FormRow[] {
  if (PROGRAM_STARTS.some(start => text.startsWith(start))) return [];
  const { cwd, byPerson } = reading.manifest;
  const typed = typedOf(text);
  const team = typed.text.indexOf(TEAM);
  // The added blocks are a note, so that the text of a file or of a web page is never taken as words of the person.
  const start = team < 0 ? ADDED_LINE.exec(typed.text)?.index : undefined;
  const words = start === undefined ? typed.text : typed.text.slice(0, start).trimEnd();
  const said = team < 0
    ? withoutAdded(words, cwd) : `${withoutAdded(words.slice(0, team), cwd)}${TEAM}\n${NO_CALL_DROP}`;
  const addedText = start === undefined ? '' : withoutAdded(typed.text.slice(start), cwd);
  // With a cut in the words, the start tag can stand in the text that was cut, so what follows is not kept.
  const added = addedText !== '' && said !== words ? LISTED_FILE_DROP : addedText;
  const rowOf = (held: string, number: number) =>
    ({ ...baseRow(message.line, message.id ?? '', number), text: held, imported: message.line.imported });
  const notes: readonly FormRow[] = added === '' ? [] : [{ ...rowOf(added, NOTE_PARTS + part), type: 'note' }];
  if (said === '') return notes;
  const row = rowOf(said, part);
  if (team === 0) return [{ ...row, type: 'note' }];
  const { displayRole, displayOnly, userRunSpan: span } = message.metadata;
  const typedHere = byPerson && !reading.helper && !message.foreign && team < 0 && TYPED_MODES.has(typed.mode ?? '') &&
    displayRole === undefined && displayOnly === undefined && (span === undefined || span === 0) &&
    !PROGRAM_PROMPTS.some(begin => said.startsWith(begin));
  return [{ ...row, type: 'prompt', mark: typedHere ? 'later' : 'no' }, ...notes];
}

function textRows(reading: Reading, message: Message, text: string, part: number): readonly FormRow[] {
  if (text === '' || text.trim() === EMPTY_CONTENT) return [];
  if (!message.error && message.person) return userRows(reading, message, text, part);
  const row = { ...baseRow(message.line, message.id ?? '', part), text, imported: message.line.imported };
  return [{ ...row, type: message.error ? 'note' : 'answer' }];
}

/** A call of a tool. A provider can give one id to many calls, so each further one gets a number. */
function useRows(reading: Reading, message: Message, part: Fields): readonly FormRow[] {
  const { id, name, input } = part;
  if (typeof id !== 'string' || id === '' || typeof name !== 'string' || input === undefined || !fitsKeyDepth(input)) {
    return unknown(message, 'cline.damaged', part);
  }
  const count = (reading.counts.get(id) ?? 0) + 1;
  reading.counts.set(id, count);
  const key = count === 1 ? id : `${id}#${count}`;
  reading.waiting.set(id, reading.waiting.has(id) ? 'many' : { key, tool: name });
  return callRows('cline', message.line, key, name, input, key);
}

const BLOCKS: ReadonlySet<unknown> = new Set(['text', 'image', 'media', 'file']);
const isBlock = (value: unknown): boolean => BLOCKS.has(fieldsOf(value)?.['type']);
const isPicture = (media: unknown): boolean => fieldsOf(media)?.['type'] === 'image';

/** A replacer that keeps of a picture, of other encoded data and of a file only what names it. */
function named(_key: string, value: unknown): unknown {
  const { type, path } = fieldsOf(value) ?? {};
  if (type !== 'image' && type !== 'media' && type !== 'file') return value;
  return { type, ...(typeof path === 'string' ? { path } : {}) };
}

interface Given {
  readonly text: string;
  readonly pictures: number;
  readonly encoded: number;
}

/** The text of a result and the count of its pictures and other data, or undefined for one that can not be read. */
function givenOf(content: unknown, folder: string): Given | undefined {
  if (typeof content === 'string') return { text: content, pictures: 0, encoded: 0 };
  if (content === undefined || content === null) return { text: '', pictures: 0, encoded: 0 };
  if (!Array.isArray(content) || !content.some(isBlock)) {
    const text = typeof content === 'object' ? jsonText(content, named) : undefined;
    return text === undefined ? undefined : { text, pictures: 0, encoded: 0 };
  }
  let pictures = 0;
  let encoded = 0;
  const texts: string[] = [];
  for (const value of content as readonly unknown[]) {
    const { type, text, path, content: held, media } = fieldsOf(value) ?? {};
    if (type === 'image' || (type === 'media' && isPicture(media))) pictures += 1;
    else if (type === 'media') encoded += 1;
    else if (type === 'file') {
      if (typeof path !== 'string' || typeof held !== 'string') return undefined;
      texts.push(isListedAddress(path, folder) ? LISTED_FILE_DROP : held);
    } else {
      const said = type === 'text' && typeof text === 'string' ? text : jsonText(value, named);
      if (said === undefined) return undefined;
      texts.push(said);
    }
  }
  return { text: texts.join('\n'), pictures, encoded };
}

/**
 * The name of a file in a result of `search_codebase` (tag cli-v3.0.77, `core/src/extensions/tools/executors/search.ts`):
 * `<path>:<line>:<column>` on its own line, above lines such as `> 3: text`. With ripgrep, the lines before a match of
 * one file stand under the file above, and a long result is left out in the middle, with names in it. So a result is
 * not cut: it stays as a whole or not at all.
 */
const SEARCH_HEADER = /^(?![ >])([^\n]*):\d+:\d+\r?$/gmu;
const SEARCH_CUT = '[... search output truncated: ';

/** True if a text of the result can hold lines of a listed file. */
function searchedListed(content: unknown, folder: string): boolean {
  let listed = false;
  jsonText(content, (_key, value) => {
    if (typeof value === 'string' && !listed) {
      listed = value.includes(SEARCH_CUT) || withoutListedFiles(value, folder, SEARCH_HEADER) !== value;
    }
    return value;
  });
  return listed;
}

/** The text of a result of `call`, without what it can hold of a listed file. */
function judgedText(call: Call | undefined, content: unknown, text: string, folder: string): string {
  // The answer to a question of the agent can hold what Cline adds to a typed text.
  if (call?.tool === 'ask_question') return withoutAdded(text, folder);
  return call?.tool === 'search_codebase' && searchedListed(content, folder) ? LISTED_FILE_DROP : text;
}

/**
 * True for the result of a tool that the table of Cline does not know, in an imported message: it is a tool of the other
 * program, whose output nothing here can judge, such as the later output of a command.
 */
const unjudged = (message: Message, tool: string): boolean => message.foreign && !toolTableOf('cline').tools.has(tool);

/** A result goes to the call of its id that waits. With more than one there, it can not be known, so it has no call. */
function resultPartRows(reading: Reading, message: Message, part: Fields): readonly FormRow[] {
  const { tool_use_id: id, content } = part;
  if (typeof id !== 'string' || id === '') return unknown(message, 'cline.damaged', part);
  const waiting = reading.waiting.get(id);
  reading.waiting.delete(id);
  const call = typeof waiting === 'object' ? waiting : undefined;
  const key = call?.key ?? `${id}#${waiting === undefined ? 'orphan' : 'unbound'}`;
  const { cwd } = reading.manifest;
  const given = givenOf(content, cwd);
  if (given === undefined) return unknown(message, 'cline.damaged', part);
  const text = call !== undefined && unjudged(message, call.tool)
    ? NO_CALL_DROP : judgedText(call, content, given.text, cwd);
  return [
    ...resultRows(message.line, key, text, key), ...mediaRows(message.line, key, given.pictures, given.encoded),
  ];
}

function partRows(reading: Reading, message: Message, value: unknown, part: number): readonly FormRow[] {
  const held = fieldsOf(value);
  const dropped = (what: 'picture' | 'encoded' | 'reasoning'): readonly FormRow[] =>
    [{ ...baseRow(message.line, message.id ?? '', part), type: 'dropped', what, imported: message.line.imported }];
  switch (held?.['type']) {
    case 'text':
      return typeof held['text'] === 'string'
        ? textRows(reading, message, held['text'], part) : unknown(message, 'cline.damaged', value);
    case 'thinking':
    case 'redacted_thinking':
      return dropped('reasoning');
    case 'image':
      return dropped('picture');
    case 'media':
      return dropped(isPicture(held['media']) ? 'picture' : 'encoded');
    case 'file': {
      // A file that the person attached. Only its path is taken, as a read of that file.
      const path = held['path'];
      if (typeof path !== 'string') return unknown(message, 'cline.damaged', value);
      const key = `file:${message.id ?? `:${message.position}`}:${part}`;
      return callRows('cline', message.line, key, 'file', { path }, key);
    }
    case 'tool_use':
      return useRows(reading, message, held);
    case 'tool_result':
      return resultPartRows(reading, message, held);
    default:
      return unknown(message, typeof held?.['type'] === 'string' ? 'cline.part' : 'cline.damaged', value);
  }
}

/** The tools that the provider ran. They have no call id, so a message with an id gives them, and only one time. */
function activityRows(reading: Reading, message: Message): readonly FormRow[] {
  const held = message.metadata['modelToolActivities'];
  const { id } = message;
  if (held === undefined || id === undefined || reading.activities.has(id)) return [];
  if (!Array.isArray(held)) return unknown(message, 'cline.damaged', held);
  reading.activities.add(id);
  return held.slice(0, MAX_ACTIVITIES).flatMap((value: unknown, at) => {
    const { toolName, input, output } = fieldsOf(value) ?? {};
    if (typeof toolName !== 'string' || !fitsKeyDepth(input)) return unknown(message, 'cline.damaged', value);
    const key = `activity:${id}:${at}`;
    const call = callRows('cline', message.line, key, toolName, input ?? {}, key);
    const given = output === undefined ? undefined : givenOf(output, reading.manifest.cwd);
    if (given === undefined) return call;
    return [...call, ...resultRows(message.line, key, unjudged(message, toolName) ? NO_CALL_DROP : given.text, key)];
  });
}

/** A message that Cline wrote for itself. Only the summary of a compaction is kept. */
function kindRows(message: Message, kind: unknown, parts: readonly unknown[]): readonly FormRow[] {
  const text = parts.map(part => fieldsOf(part)?.['text']).filter(part => typeof part === 'string').join('\n');
  if (typeof kind !== 'string' || !(COMPACTION_KINDS.has(kind) || NOTICE_KINDS.has(kind))) {
    return unknown(message, 'cline.kind', parts);
  }
  return COMPACTION_KINDS.has(kind) && text.startsWith(SUMMARY) ? summaryRows(message.line, message.id ?? '', text) : [];
}

/** The id of a message before Cline split it, and the number of its first run of parts. */
function baseOf(ids: ReadonlySet<string>, id: string, parts: readonly unknown[]): { base: string; run: number } {
  const [, rest, number] = /^(.+)_part_([1-9]\d{0,3})$/su.exec(id) ?? [];
  if (rest !== undefined && ids.has(rest)) return { base: rest, run: Number(number) };
  const only = parts.length === 1 ? fieldsOf(parts[0]) : undefined;
  const call = only?.['type'] === 'tool_result' ? only['tool_use_id'] : undefined;
  const end = typeof call === 'string' ? `_tool_${call}` : undefined;
  return { base: end !== undefined && id.endsWith(end) ? id.slice(0, -end.length) : id, run: 0 };
}

/**
 * Each part with its number: the run of parts that are no result, then its place there. Cline splits a message at its
 * results, so a part has the same number before and after.
 */
function numbered(parts: readonly unknown[], first: number): ReadonlyArray<readonly [unknown, number | undefined]> {
  let run = first - 1;
  let place = 0;
  let inRun = false;
  return parts.map(part => {
    if (fieldsOf(part)?.['type'] === 'tool_result') {
      inRun = false;
      return [part, 0];
    }
    place = inRun ? place + 1 : 0;
    run += inRun ? 0 : 1;
    inRun = true;
    return [part, place < RUN_PARTS ? run * RUN_PARTS + place : undefined];
  });
}

const takenOf = (rows: readonly FormRow[], id: string | undefined): Taken => ({
  rows, partial: rows.some(row => row.type === 'unknown'), ...(id === undefined ? {} : { id }),
});

const rowKey = (row: FormRow): string => {
  const content = 'text' in row ? row.text : row.type === 'tool_call' ? jsonText(row.input) ?? ''
    : row.type === 'dropped' ? row.what : '';
  return `${row.type}\0${row.nativeId}\0${row.part}\0${createHash('sha256').update(content).digest('base64')}`;
};

/**
 * In a copy, a row that the original holds now is `imported`. A row from before the copy began that the original does
 * not hold stands only here.
 */
function inCopy(rows: readonly FormRow[], original: Original, older: boolean): readonly FormRow[] {
  if (original.copyOf === undefined) return rows;
  return rows.map(row => {
    if (!('imported' in row)) return row;
    const held = original.held.has(rowKey(row));
    if (!held && !older) return row;
    return held ? { ...row, imported: true } : asOnlyHere({ ...row, imported: true });
  });
}

function messageRows(reading: Reading, value: unknown, position: number): Taken {
  const { manifest, warning } = reading;
  // With no warning, no message of a continued old task can be told from the old ones.
  if (manifest.legacy && warning < 0) return { rows: [], partial: true };
  if (position <= warning) return { rows: [] };
  const held = fieldsOf(value) ?? {};
  const { role, content, ts, id: stored } = held;
  const at = typeof ts === 'number' && !Number.isNaN(new Date(ts).getTime()) ? ts : undefined;
  const foreign = manifest.imported !== undefined && (at === undefined || at <= manifest.imported.at);
  const line: RowLine = {
    time: at === undefined ? null : { at: new Date(at).toISOString(), exact: true },
    imported: foreign, start: position, bytes: 0,
  };
  const parts: unknown = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  if ((role !== 'user' && role !== 'assistant' && role !== 'tool') || !Array.isArray(parts)) {
    return takenOf(unknown({ line }, 'cline.damaged', value), undefined);
  }
  const id = typeof stored === 'string' && stored !== '' && stored.length <= MAX_ID_LENGTH ? stored : undefined;
  const split = id === undefined ? undefined : baseOf(reading.ids, id, parts);
  const metadata = fieldsOf(held['metadata']) ?? {};
  const { displayRole, displayOnly, kind } = metadata;
  const error = displayRole === 'error' || id?.startsWith('error_') === true;
  if (displayRole === 'system' || displayRole === 'status' || (displayOnly === true && !error)) {
    return takenOf([], split?.base);
  }
  const message: Message = {
    line, position, id: split?.base, person: role !== 'assistant', metadata, error, foreign,
  };
  const rows = kind === undefined
    ? [
      ...numbered(parts, split?.run ?? 0).flatMap(([part, number]) => (number === undefined
        ? unknown(message, 'cline.damaged', part) : partRows(reading, message, part, number))),
      ...activityRows(reading, message),
    ]
    : kindRows(message, kind, parts);
  const older = at === undefined || at < Date.parse(manifest.startedAt);
  return takenOf(inCopy(rows, reading.original, older), message.id);
}

/** The position of the last warning of a continued old task, which stands with no tag, or -1. */
function warningAt(messages: readonly unknown[]): number {
  return messages.findLastIndex(value => {
    const { role, content } = fieldsOf(value) ?? {};
    if (role !== 'user') return false;
    const texts: readonly unknown[] = Array.isArray(content) ? content.map(part => fieldsOf(part)?.['text']) : [content];
    return texts.some(text => typeof text === 'string' && text.startsWith(WARNING));
  });
}

function readingOf(messages: readonly unknown[], manifest: Manifest, helper: boolean, original: Original): Reading {
  const ids = new Set(messages.flatMap(value => {
    const id = fieldsOf(value)?.['id'];
    return typeof id === 'string' ? [id] : [];
  }));
  return {
    manifest, helper, original, ids, warning: warningAt(messages), counts: new Map(), waiting: new Map(),
    activities: new Set(),
  };
}

function rowsOfDocument(
  document: unknown, manifest: Manifest, helper: boolean, original: Original,
): Result<DocumentRows> {
  const messages = messagesOf(document);
  if (!messages.ok) return messages;
  const reading = readingOf(messages.value, manifest, helper, original);
  return ok({ items: messages.value.length, item: index => messageRows(reading, messages.value[index], index) });
}

function readIndex(member: Member, manifest: Manifest): Result<Index> {
  const document = readDocument(member.document);
  if (!document.ok) return document;
  const messages = messagesOf(document.value);
  if (!messages.ok) return messages;
  const reading = readingOf(messages.value, manifest, false, NO_ORIGINAL);
  const ids = new Set<string>();
  const keys = new Set<string>();
  let own = false;
  messages.value.forEach((value, position) => {
    const taken = messageRows(reading, value, position);
    if (taken.id !== undefined) ids.add(taken.id);
    for (const row of taken.rows) {
      keys.add(rowKey(row));
      own ||= row.time !== null && row.time.at >= manifest.startedAt;
    }
  });
  return ok({ ids, keys, own });
}

/** The index of another session, undefined if it can not be read, or a code that passes if Cline can write it now. */
function otherIndex(other: Member, manifest: Manifest): Result<Index | undefined> {
  const read = other.family.indexes.get(other.id) ?? readIndex(other, manifest);
  other.family.indexes.set(other.id, read);
  if (read.ok) return read;
  return written(other.document, read.error.code) ? err('CONCURRENT_CHANGE') : ok(undefined);
}

/** The manifest of another session, in the same way. */
function otherManifest(other: Member): Result<Manifest | undefined> {
  const read = readManifest(other.manifest, other.root);
  if (read.ok) return read;
  return written(other.manifest, read.error.code) ? err('CONCURRENT_CHANGE') : ok(undefined);
}

function startsOf(family: Family): Starts {
  if (family.starts !== undefined) return family.starts;
  const byFirst = new Map<string, Member[]>();
  const unsure: Member[] = [];
  for (const member of family.roots.values()) {
    const start = startOf(member.document);
    const first = FIRST_ID.exec(start)?.[1];
    if (first !== undefined) {
      const same = byFirst.get(first);
      if (same === undefined) byFirst.set(first, [member]);
      else same.push(member);
    } else if (!NO_MESSAGES.test(start) && recent(member.document)) unsure.push(member);
  }
  family.starts = { byFirst, unsure };
  return family.starts;
}

/**
 * The original of a copy with no mark: of the sessions that began earlier with the same first message, the one that
 * holds the most messages of this one, and of two that hold as many, the one that began first. A CLI undo and an edit in
 * the editor make such a copy.
 */
function bySharedIds(member: Member, manifest: Manifest, first: string): Result<Original | undefined> {
  const starts = startsOf(member.family);
  const earlier: Array<{ readonly other: Member; readonly manifest: Manifest }> = [];
  for (const other of [...(starts.byFirst.get(first) ?? []), ...starts.unsure]) {
    if (other === member) continue;
    const read = otherManifest(other);
    if (!read.ok) return read;
    if (read.value === undefined || read.value.startedAt >= manifest.startedAt) continue;
    if (starts.unsure.includes(other)) return err('CONCURRENT_CHANGE');
    earlier.push({ other, manifest: read.value });
  }
  if (earlier.length === 0) return ok(undefined);
  earlier.sort((a, b) => (a.manifest.startedAt === b.manifest.startedAt
    ? a.other.id.localeCompare(b.other.id) : a.manifest.startedAt.localeCompare(b.manifest.startedAt)));
  const read = earlier.length > MAX_CANDIDATES
    ? [earlier[0]!, ...earlier.slice(1 - MAX_CANDIDATES)] : earlier;
  const own = readIndex(member, manifest);
  // A document of its own that can not be read gives its fault at the read of its rows.
  if (!own.ok) return written(member.document, own.error.code) ? err('CONCURRENT_CHANGE') : ok(undefined);
  let best: { readonly id: string; readonly count: number; readonly keys: ReadonlySet<string> } | undefined;
  for (const one of read) {
    const index = otherIndex(one.other, one.manifest);
    if (!index.ok) return index;
    if (index.value === undefined) continue;
    const { ids, keys } = index.value;
    const count = [...own.value.ids].filter(id => ids.has(id)).length;
    if (count > (best?.count ?? 0)) best = { id: one.other.id, count, keys };
  }
  return ok(best === undefined ? undefined : { copyOf: best.id, parent: best.id, held: best.keys });
}

/** The name of the original of another session: the one of its fork, else the one with its messages. */
function originalName(member: Member, manifest: Manifest): Result<string | undefined> {
  if (manifest.fork !== undefined && manifest.fork !== member.id) return ok(manifest.fork);
  const first = firstIdOf(member, startOf(member.document));
  if (!first.ok || first.value === undefined) return first.ok ? ok(undefined) : first;
  const found = bySharedIds(member, manifest, first.value);
  return found.ok ? ok(found.value?.copyOf) : found;
}

/**
 * The session that a fork names, if it is there and can be read. A named session with no message of its own is never
 * stored, so the search goes on to its original. The held rows stay those of the named session.
 */
function byName(member: Member, name: string): Result<Original | undefined> {
  const seen = new Set([member.id]);
  let found: Original | undefined;
  let next: string | undefined = name;
  for (let step = 0; step <= MAX_FORK_STEPS && next !== undefined && !seen.has(next); step += 1) {
    seen.add(next);
    const other = member.family.roots.get(next);
    const manifest = other === undefined ? ok(undefined) : otherManifest(other);
    if (!manifest.ok) return manifest;
    const index = other === undefined || manifest.value === undefined ? ok(undefined) : otherIndex(other, manifest.value);
    if (!index.ok) return index;
    // A name that is not there, further on, is kept: a forgotten original stays forgotten.
    if (other === undefined || manifest.value === undefined || index.value === undefined) {
      return ok(found === undefined ? undefined : { ...found, copyOf: next });
    }
    found = { copyOf: next, parent: next, held: found?.held ?? index.value.keys };
    const on = index.value.own ? ok(undefined) : originalName(other, manifest.value);
    if (!on.ok) return on;
    next = on.value;
  }
  return ok(found);
}

function originalOf(member: Member, manifest: Manifest, first: string | undefined): Result<Original> {
  const fork = manifest.fork === member.id ? undefined : manifest.fork;
  const forked = fork === undefined ? ok(undefined) : byName(member, fork);
  if (!forked.ok) return forked;
  if (forked.value !== undefined) return ok(forked.value);
  const found = first === undefined ? ok(undefined) : bySharedIds(member, manifest, first);
  if (!found.ok) return found;
  // A fork whose original is not there keeps its name, so that a forgotten original stays forgotten.
  return ok(found.value ?? (fork === undefined ? NO_ORIGINAL : { ...NO_ORIGINAL, copyOf: fork }));
}

/** The id of the first message of a document. Cline writes it near the start, else the whole document is read. */
function firstIdOf(member: Member, start: string): Result<string | undefined> {
  const near = FIRST_ID.exec(start)?.[1];
  if (near !== undefined || NO_MESSAGES.test(start)) return ok(near);
  const document = readDocument(member.document);
  if (!document.ok) {
    if (document.error.code !== 'BAD_INPUT') return document;
    return recent(member.document) ? err('CONCURRENT_CHANGE') : ok(undefined);
  }
  const messages = messagesOf(document.value);
  const id = messages.ok ? fieldsOf(messages.value[0])?.['id'] : undefined;
  return ok(typeof id === 'string' ? id : undefined);
}

const overSize = (path: string, most: number): boolean => {
  const stat = statPath(path);
  return stat.ok && stat.value !== undefined && stat.value.size > BigInt(most);
};

interface Opened {
  readonly member: Member;
  readonly manifest: Manifest;
  readonly original: Original;
  readonly version: string | null;
}

/** What the head and the source of a session share. A document over the limit is not opened. */
function opened(session: ListedSession): Result<Opened> {
  const member = MEMBERS.get(session);
  if (member === undefined) return err('BAD_INPUT');
  if (overSize(member.document, MAX_DOCUMENT_BYTES)) return err('INPUT_TOO_LARGE');
  const manifest = readManifest(member.manifest, member.root);
  if (!manifest.ok) return manifest;
  const start = startOf(member.document);
  const product = manifest.value.version ?? ORIGIN_VERSION.exec(start)?.[1];
  const version = product !== undefined && VERSION.test(product) ? product : null;
  const of = (original: Original): Result<Opened> => ok({ member, manifest: manifest.value, original, version });
  if (isHelper(member)) return of({ ...NO_ORIGINAL, parent: member.root });
  const first = firstIdOf(member, start);
  if (!first.ok) return first;
  const original = originalOf(member, manifest.value, first.value);
  return original.ok ? of(original.value) : original;
}

export function readClineHead(session: ListedSession): Result<SessionHead> {
  const found = opened(session);
  if (!found.ok) return found;
  const { member, manifest: { cwd, startedAt, imported }, original: { parent } } = found.value;
  return ok({
    nativeId: member.id, folder: cwd, startedAt, parents: parent === undefined ? [] : [parent],
    ...(imported === undefined || imported.tool === 'cline' ? {} : { unnamedParent: true }),
  });
}

/** The session that this one is a copy of: one of Cline, else the one of another program that it was imported from. */
function copiedFrom(
  cline: AgentKey, { copyOf }: Original, { imported }: Manifest,
): FormSession['copyOf'] {
  if (copyOf !== undefined) return { agent: cline, nativeId: copyOf };
  if (imported === undefined) return null;
  const agent = parseAgentKey(imported.tool);
  if (!agent.ok || !isStoredNativeId(imported.session)) return null;
  // An id that has no session in the store, such as one of Claude Code that is no UUID, names no original.
  const known = sessionIdFor('reader', agent.value, imported.session);
  return known.ok ? { agent: agent.value, nativeId: imported.session } : null;
}

export function clineSource(session: ListedSession): Result<FormSource> {
  const found = opened(session);
  if (!found.ok) return found;
  const agent = parseAgentKey('cline');
  if (!agent.ok) return agent;
  const { member, manifest, original, version } = found.value;
  const helper = isHelper(member);
  const form: FormSession = {
    agent: agent.value, way: 'reader', nativeId: member.id, folder: manifest.cwd,
    startedAt: { at: manifest.startedAt, exact: true }, productVersion: version, gitBranch: null,
    copyOf: copiedFrom(agent.value, original, manifest), parent: helper ? member.root : null,
  };
  return ok(documentSource({
    session: form, reader: CLINE_READER, path: member.document,
    rows: document => rowsOfDocument(document, manifest, helper, original),
  }));
}

export function clineTooLarge(session: ListedSession): string | undefined {
  const member = MEMBERS.get(session);
  if (member === undefined) return undefined;
  if (overSize(member.document, MAX_DOCUMENT_BYTES)) return basename(member.document);
  return overSize(member.manifest, MAX_MANIFEST_BYTES) ? basename(member.manifest) : undefined;
}

/** The manifest, from which the start of a session is read. */
export function clineBeside(session: ListedSession): readonly string[] {
  const member = MEMBERS.get(session);
  return member === undefined ? [] : [member.manifest];
}
