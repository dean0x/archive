import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { err, isStoredNativeId, ok, parseAgentKey, parseJson } from '@internal/contract';
import type { AgentKey, Result } from '@internal/contract';
import { jsonText } from '../json-text.js';
import { MAX_BATCH_BYTES } from '../parser/session.js';
import type { SourceLine } from '../parser/source-reader.js';
import { LISTED_FILE_DROP } from '../redact/secret-files.js';
import { fileChunks, readSideJson } from './files.js';
import type { FormChunk, FormRead, FormRow, FormSession, FormSource } from './form.js';
import { openLineFile } from './lines.js';
import type { LineFile } from './lines.js';
import {
  baseRow, callRows, isListedAddress, mediaRows, parsedLine, resultRows, textOf, undoneRow, unknownRow,
  withoutBlock, withoutListedFiles,
} from './rows.js';
import type { RowLine } from './rows.js';
import { isHomePath } from './table.js';
import { fieldsOf } from './tools.js';
import type { Fields } from './tools.js';
import { firstLine } from './tree.js';

/**
 * The reader of Gemini CLI session files. One file is one session: its first line is the header, and each other line is
 * a message or a change of the messages before it. A message of an id that is there again replaces its content, `$patch`
 * changes or removes messages, and `$rewindTo` takes back the messages from one on. So each read is from the start: each
 * form of a text, call or result is given one time, at the line where it last became the present one. No record shows a
 * headless run, so no prompt is `typed`.
 */

/** The version of this reader. A change of the rows that it gives needs a new one. */
export const GEMINI_READER = '1';
const MAX_ID_CHARS = 200;
const MAX_LINES = 1_000_000;
const MAX_MAP_BYTES = 1024 * 1024;
/** Messages of the program to the person. */
const SILENT_MESSAGES: ReadonlySet<unknown> = new Set(['info', 'warning', 'error']);
/** The start of a user message that the program writes by itself. */
const PROGRAM_PREFIXES = [
  '<session_context>', '<hook_context>', '<state_snapshot>', 'System: Potential loop detected',
  // In IDE mode: the state of the editor, then its changes.
  "Here is the user's editor context", "Here is a summary of changes in the user's editor context",
];
/** The message about the editor: its first line, then its JSON, which can hold the selected text of a file. */
const EDITOR_CONTEXT =
  /(Here is (?:the user's|a summary of changes in the user's) editor context[^\n]*\n```json\n)([\s\S]*?)(?=\n```|$)/gu;
const COMMAND_PREFIX = 'I ran the following shell command:';
const SHELL_COMMAND = /^I ran the following shell command:\n```sh\n([\s\S]*?)\n```\n\nThis produced the following result:\n```\n([\s\S]*?)\n?```\s*$/u;
/** The command that a person runs has no call of the model. It runs in the shell of this tool. */
const SHELL = 'run_shell_command';
/** The text before an attached file, and the text after the last one. */
const ATTACHED = /\nContent from @([^\n]*?):\n/gu;
const ATTACHED_END = '\n--- End of content ---';
const OUTPUT_START = /<background_output>/u;
const OUTPUT_END = '</background_output>';

export interface GeminiOptions {
  readonly file: string;
  /** The HMAC key from `state.json`, as bytes. */
  readonly key: Buffer;
  /** The most source bytes of one batch. A test passes less. */
  readonly maxBytes?: number;
  /** The most source bytes of one chunk. A test passes less. */
  readonly sliceBytes?: number;
}

/** What the header of a file and the project map say. */
export interface GeminiSession {
  readonly nativeId: string;
  readonly cwd: string;
  readonly startedAt: string;
  /** The session of which this one is a subagent. */
  readonly parentId: string | null;
}

/** The data folder, the project folder and the parent of a session file, or undefined for another place. */
function geminiFile(path: string): { readonly data: string; readonly slug: string; readonly parent: string | null } | undefined {
  const into = dirname(path);
  const nested = basename(dirname(into)) === 'chats';
  const chats = nested ? dirname(into) : into;
  const project = dirname(chats);
  if (basename(chats) !== 'chats' || basename(dirname(project)) !== 'tmp') return undefined;
  return { data: dirname(dirname(project)), slug: basename(project), parent: nested ? basename(into) : null };
}

const mapPath = (data: string): string => join(data, 'projects.json');

/** The file beside a session file that its folder is read from. */
export function geminiBesideFiles(path: string): readonly string[] {
  const file = geminiFile(path);
  return file === undefined ? [] : [mapPath(file.data)];
}

/**
 * The folder of the project from `projects.json`, which names the project folder of each path. The header holds a hash
 * of the same path. A map and a header that do not agree give `BAD_INPUT`: the session is not ours. The path is never
 * opened.
 */
function projectOf(data: string, slug: string, hash: string): Result<string> {
  const map = readSideJson(mapPath(data), MAX_MAP_BYTES);
  if (!map.ok) return map;
  const projects = fieldsOf(fieldsOf(map.value)?.['projects']);
  const found = Object.entries(projects ?? {}).filter(([, name]) => name === slug).map(([path]) => path);
  const [path] = found;
  return found.length === 1 && path !== undefined && isHomePath(path) &&
    createHash('sha256').update(path).digest('hex') === hash ? ok(path) : err('BAD_INPUT');
}

/** The header of a file and the folder of its project, and nothing else of them. */
export function readGeminiSession(path: string, key: Buffer): Result<GeminiSession> {
  const first = firstLine(path, key);
  if (!first.ok) return first;
  const nativeId = textOf(first.value?.['sessionId']);
  const hash = textOf(first.value?.['projectHash']);
  const startedAt = textOf(first.value?.['startTime']);
  const file = geminiFile(path);
  if (nativeId === undefined || nativeId.length > MAX_ID_CHARS || hash === undefined || startedAt === undefined ||
    file === undefined) return err('BAD_INPUT');
  const cwd = projectOf(file.data, file.slug, hash);
  if (!cwd.ok) return cwd;
  return ok({ nativeId, cwd: cwd.value, startedAt, parentId: file.parent === nativeId ? null : file.parent });
}

/** The parts of a content that is a text, a part or a list of parts. */
function partsIn(content: unknown): readonly Fields[] {
  if (typeof content === 'string') return [{ text: content }];
  return (Array.isArray(content) ? content : [content]).map(part => fieldsOf(part) ?? {});
}

const textsIn = (parts: readonly Fields[]): string =>
  parts.flatMap(part => (typeof part['text'] === 'string' && part['thought'] !== true ? [part['text']] : [])).join('');

const isImage = (part: Fields): boolean => textOf(fieldsOf(part['inlineData'])?.['mimeType'])?.startsWith('image/') === true;

/** One text, call or result of one message, and how to make its rows. */
interface Form {
  /** The message that holds it. A rewind takes back messages. */
  readonly owner: string;
  readonly slot: string;
  /** Equal for two forms that give equal rows. */
  readonly content: string;
  rows(line: RowLine): readonly FormRow[];
}

const formKey = (form: Form): string => `${form.slot}\n${createHash('sha256').update(form.content).digest('base64')}`;

/**
 * The message about the editor without the selected text of a listed file, or of a file that it does not name. A JSON
 * that can not be read, or not be written again, goes whole.
 */
function withoutListedSelections(text: string, folder: string): string {
  return text.replaceAll(EDITOR_CONTEXT, (found: string, head: string, body: string) => {
    const context = parseJson(body);
    if (!context.ok) return `${head}${LISTED_FILE_DROP}`;
    let dropped = false;
    const kept = jsonText(context.value, (_, value: unknown) => {
      const file = fieldsOf(value);
      if (file?.['selectedText'] === undefined) return value;
      const path = textOf(file['path']);
      if (path !== undefined && !isListedAddress(path, folder)) return value;
      dropped = true;
      return { ...file, selectedText: LISTED_FILE_DROP };
    }, 2);
    if (kept === undefined) return `${head}${LISTED_FILE_DROP}`;
    return dropped ? `${head}${kept}` : found;
  });
}

/** The result of one call, from the parts that hold it. */
function resultForm(owner: string, callId: string, result: unknown): Form {
  const parts = partsIn(result);
  const texts = parts.map(part => {
    const response = fieldsOf(fieldsOf(part['functionResponse'])?.['response']);
    if (response === undefined) return textsIn([part]);
    return [response['output'], response['error']].find(value => typeof value === 'string') as string | undefined ??
      jsonText(response);
  });
  // A response that can not be written gives the marker for the whole result, never a part of it and never no text.
  const said = texts.includes(undefined) ? LISTED_FILE_DROP : texts.join('');
  const data = parts.filter(part => part['inlineData'] !== undefined);
  const pictures = data.filter(isImage).length;
  return {
    owner, slot: `${callId}\nresult`, content: JSON.stringify([said, pictures, data.length]),
    // Gemini CLI takes a call id as unique in a session, so it is the row id too.
    rows: line => [...resultRows(line, callId, said, callId), ...mediaRows(line, callId, pictures, data.length - pictures)],
  };
}

function mediaForm(owner: string, parts: readonly Fields[]): readonly Form[] {
  const data = parts.filter(part => part['inlineData'] !== undefined);
  if (data.length === 0) return [];
  const pictures = data.filter(isImage).length;
  return [{
    owner, slot: `${owner}\nmedia`, content: `${pictures} ${data.length}`,
    rows: line => mediaRows(line, owner, pictures, data.length - pictures),
  }];
}

/** What a user message says: a prompt of a person, words of the program, or a command that the person ran. */
function promptForms(id: string, parts: readonly Fields[], cwd: string, subagent: boolean): readonly Form[] {
  const typed = textsIn(parts);
  const media = mediaForm(id, parts);
  if (typed === '') return media;
  if (typed.startsWith(COMMAND_PREFIX)) {
    const [, command, output] = SHELL_COMMAND.exec(typed) ?? [];
    if (command === undefined || output === undefined) {
      return [{ owner: id, slot: `${id}\ntext`, content: typed, rows: line => unknownRow(line, 'user.shell') }, ...media];
    }
    return [
      {
        owner: id, slot: `${id}\ncall`, content: command,
        rows: line => callRows('gemini-cli', line, id, SHELL, { command }, id),
      },
      resultForm(id, id, output), ...media,
    ];
  }
  const attached = withoutListedSelections(withoutListedFiles(typed, cwd, ATTACHED, ATTACHED_END), cwd);
  const said = withoutBlock(attached, OUTPUT_START, OUTPUT_END);
  const start = typed.trimStart();
  const person = !subagent && start !== '' && !/^[/?]/u.test(start) && !PROGRAM_PREFIXES.some(prefix => start.startsWith(prefix));
  return [{
    owner: id, slot: `${id}\ntext`, content: said,
    rows: line => [{
      ...baseRow(line, id), type: 'prompt', text: said, mark: person ? 'later' : 'no', imported: line.imported,
    }],
  }, ...media];
}

/** The forms of an answer of the model: its reasoning, its text and the name of a part that the reader can not take. */
function answerForms(id: string, content: unknown, thoughts: unknown): readonly Form[] {
  const parts = partsIn(content ?? '');
  const said = textsIn(parts);
  const forms: Form[] = [];
  if (Array.isArray(thoughts) && thoughts.length > 0) {
    forms.push({
      owner: id, slot: `${id}\nthought`, content: '',
      rows: line => [{ ...baseRow(line, id), type: 'dropped', what: 'reasoning', imported: line.imported }],
    });
  }
  if (said !== '') {
    forms.push({
      owner: id, slot: `${id}\ntext`, content: said,
      rows: line => [{ ...baseRow(line, id), type: 'answer', text: said, imported: line.imported }],
    });
  }
  // A call in the content is a copy of one in `toolCalls`, which has its id.
  for (const part of parts) {
    const [name] = Object.keys(part);
    if (name !== undefined && !['text', 'thought', 'thoughtSignature', 'functionCall', 'inlineData'].includes(name)) {
      forms.push({ owner: id, slot: `${id}\n${name}`, content: name, rows: line => unknownRow(line, `gemini.${name}`) });
    }
  }
  return [...forms, ...mediaForm(id, parts)];
}

const unknownForm = (owner: string, name: string): Form =>
  ({ owner, slot: `${owner}\nunknown`, content: name, rows: line => unknownRow(line, name) });

interface Message {
  readonly type: string;
  /** Who says what, or `''` for a message with no text. */
  readonly said: string;
  /** The keys of the forms of the message itself, not of its calls. */
  readonly keys: readonly string[];
}

/** The messages of a file as its lines change them. Two replays of the same lines give the same forms. */
function createReplay(session: GeminiSession) {
  /** The messages that are there, in their order. */
  let messages = new Map<string, Message>();
  /** The messages that a rewind took back. */
  const rewound = new Set<string>();
  /** The calls whose result the call itself holds. A tool answer of one of them says the same. */
  const answered = new Set<string>();
  /** The messages that came after the summary of a compaction that has not removed the old ones yet. */
  let afterSummary: string[] | undefined;
  /** The keys of the forms that say again what a removed message said. */
  const copies = new Set<string>();

  /** A compaction writes the messages that it keeps again, with new ids, and then removes the old ones. */
  const findCopies = (removed: ReadonlySet<string>): void => {
    const kept = new Map<string, Message[]>();
    for (const id of afterSummary ?? []) {
      const held = removed.has(id) ? undefined : messages.get(id);
      if (held !== undefined && held.said !== '') kept.set(held.said, [...kept.get(held.said) ?? [], held]);
    }
    for (const id of removed) {
      const old = messages.get(id);
      for (const key of (old === undefined ? undefined : kept.get(old.said)?.shift())?.keys ?? []) copies.add(key);
    }
    afterSummary = undefined;
  };

  const callForms = (owner: string, calls: unknown): readonly Form[] => (Array.isArray(calls) ? calls : []).flatMap(value => {
    const call = fieldsOf(value);
    const callId = textOf(call?.['id']);
    if (call === undefined || callId === undefined) return [unknownForm(owner, 'damaged')];
    const name = textOf(call['name']);
    const forms: Form[] = [];
    // A patch holds only the id and the result.
    if (name !== undefined) {
      const args = call['args'] ?? {};
      forms.push({
        // Arguments that can not be written give no content to compare: the call is a hit, so the name stands for them.
        owner, slot: `${callId}\ncall`, content: jsonText([name, args]) ?? name,
        rows: line => callRows('gemini-cli', line, callId, name, args, callId),
      });
    }
    if (call['result'] !== undefined) {
      answered.add(callId);
      forms.push(resultForm(owner, callId, call['result']));
    }
    return forms;
  });

  const contentForms = (id: string, type: string, content: unknown, thoughts: unknown): readonly Form[] => {
    if (type === 'gemini') return typeof content === 'object' || typeof content === 'string'
      ? answerForms(id, content, thoughts) : [unknownForm(id, 'damaged')];
    const parts = partsIn(content);
    const responses = parts.filter(part => part['functionResponse'] !== undefined);
    if (responses.length === 0) return promptForms(id, parts, session.cwd, session.parentId !== null);
    return responses.flatMap(part => {
      const callId = textOf(fieldsOf(part['functionResponse'])?.['id']);
      return callId === undefined || answered.has(callId) ? [] : [resultForm(id, callId, [part])];
    });
  };

  const message = (record: Fields, id: string): readonly Form[] => {
    const type = textOf(record['type']) ?? 'damaged';
    const text = textsIn(partsIn(record['content'] ?? ''));
    const held: Message = { type, said: text === '' ? '' : `${type}\n${text}`, keys: [] };
    messages.set(id, held);
    rewound.delete(id);
    if (type === 'user' && text.startsWith('<state_snapshot>')) afterSummary = [];
    else afterSummary?.push(id);
    if (SILENT_MESSAGES.has(type)) return [];
    if (type !== 'user' && type !== 'gemini') return [unknownForm(id, type)];
    if (typeof record['content'] !== 'string' && typeof record['content'] !== 'object') return [unknownForm(id, 'damaged')];
    const forms = contentForms(id, type, record['content'], record['thoughts']);
    const all = type === 'gemini' ? [...forms, ...callForms(id, record['toolCalls'])] : forms;
    messages.set(id, { ...held, keys: all.filter(form => form.slot.startsWith(`${id}\n`)).map(formKey) });
    return all;
  };

  const change = (value: unknown): readonly Form[] => {
    const update = fieldsOf(value);
    const id = textOf(update?.['id']);
    const held = id === undefined ? undefined : messages.get(id);
    if (update === undefined || id === undefined || held === undefined) return [];
    const forms = update['content'] === undefined ? [] : contentForms(id, held.type, update['content'], undefined);
    return held.type === 'gemini' ? [...forms, ...callForms(id, update['toolCalls'])] : forms;
  };

  const patched = (changes: Fields): readonly Form[] => {
    const updates = Array.isArray(changes['updates']) ? changes['updates'] as readonly unknown[] : [];
    const forms = [changes, ...updates].flatMap(change);
    const ids = Array.isArray(changes['removeIds']) ? changes['removeIds'] as readonly unknown[] : [];
    const removed = new Set(ids.filter(id => typeof id === 'string'));
    if (removed.size > 0) findCopies(removed);
    for (const id of removed) messages.delete(id);
    const order = changes['orderIds'];
    if (Array.isArray(order)) {
      const rest = new Map(messages);
      const first = new Map<string, Message>();
      for (const id of order as readonly unknown[]) {
        const held = typeof id === 'string' ? rest.get(id) : undefined;
        if (held === undefined) continue;
        first.set(id as string, held);
        rest.delete(id as string);
      }
      messages = new Map([...first, ...rest]);
    }
    return forms;
  };

  const rewind = (from: string): void => {
    const ids = [...messages.keys()];
    for (const id of ids.slice(Math.max(0, ids.indexOf(from)))) {
      messages.delete(id);
      rewound.add(id);
    }
  };

  return {
    rewound: rewound as ReadonlySet<string>,
    copies: copies as ReadonlySet<string>,
    /** The forms that one line states. */
    apply(record: Fields | undefined, start: number): readonly Form[] {
      if (record === undefined) return [unknownForm('', 'damaged')];
      if (start === 0) return [];
      const patch = fieldsOf(record['$patch']);
      if (patch !== undefined) return patched(patch);
      if (typeof record['$rewindTo'] === 'string') {
        rewind(record['$rewindTo']);
        return [];
      }
      const update = fieldsOf(record['$set']);
      if (update !== undefined) {
        // An older form of the file states all messages again.
        if (!Array.isArray(update['messages'])) return [];
        messages = new Map();
        return (update['messages'] as readonly unknown[]).flatMap(value => {
          const held = fieldsOf(value);
          const id = textOf(held?.['id']);
          return held === undefined || id === undefined ? [unknownForm('', 'damaged')] : message(held, id);
        });
      }
      const id = textOf(record['id']);
      if (id !== undefined) return message(record, id);
      return textOf(record['sessionId']) === undefined ? [unknownForm('', 'damaged')] : [];
    },
  };
}

interface Plan {
  /** For each form, the line where it last became the present one of its slot. */
  readonly lines: ReadonlyMap<string, number>;
  /** The messages that are taken back at the end of the file. */
  readonly rewound: ReadonlySet<string>;
  /** Where the lines end that the plan was made from. */
  readonly end: number;
}

/** The first pass of a read. */
function planOf(session: GeminiSession, file: LineFile): Result<Plan> {
  const replay = createReplay(session);
  const present = new Map<string, string>();
  const lines = new Map<string, number>();
  let count = 0;
  const read = file.read(undefined, Number.MAX_SAFE_INTEGER, () => ok((line: SourceLine) => {
    if (line.bytes.length > 0) {
      for (const form of replay.apply(parsedLine(line.bytes), line.start)) {
        const key = formKey(form);
        if (present.get(form.slot) === key) continue;
        present.set(form.slot, key);
        lines.set(key, count);
      }
    }
    count += 1;
    return ok(count <= MAX_LINES);
  }));
  if (!read.ok) return read;
  for (const key of replay.copies) lines.delete(key);
  return read.value.complete
    ? ok({ lines, rewound: replay.rewound, end: read.value.offsets.offset }) : err('INPUT_TOO_LARGE');
}

/** The time of a record, or of the record that a change stands after. */
const timeOf = (record: Fields | undefined): RowLine['time'] => {
  const at = textOf(record?.['timestamp']);
  return at === undefined ? null : { at, exact: true };
};

function reader(session: GeminiSession, lines: LineFile, plan: Plan, options: GeminiOptions): FormRead {
  const replay = createReplay(session);
  const given = new Set<string>();
  let count = 0;
  let rows = 0;
  /** The position of the first row of the messages that are taken back and still go on. */
  let off: number | undefined;

  const close = (out: FormRow[]): void => {
    if (off !== undefined && rows > off) {
      out.push(undoneRow(off));
      rows += 1;
    }
    off = undefined;
  };

  const take = (line: SourceLine, out: FormRow[]): void => {
    const record = line.bytes.length === 0 ? undefined : parsedLine(line.bytes);
    const at = count;
    count += 1;
    if (line.bytes.length === 0) return;
    const row: RowLine = { time: timeOf(record), imported: false, start: line.start, bytes: line.bytes.length };
    for (const form of replay.apply(record, line.start)) {
      // A line that the reader can not take is counted each time.
      const key = form.owner === '' ? undefined : formKey(form);
      if (key !== undefined && (plan.lines.get(key) !== at || given.has(key))) continue;
      if (key !== undefined) given.add(key);
      if (plan.rewound.has(form.owner)) off ??= rows;
      else close(out);
      const made = form.rows(row);
      out.push(...made);
      rows += made.length;
    }
  };

  const chunks = fileChunks(
    [{ file: { path: options.file, name: 'main' }, lines, previous: undefined }], options.maxBytes ?? MAX_BATCH_BYTES,
    (_opened, _first, out) => line => {
      // Lines that were added after the first pass wait for the next read.
      if (line.start >= plan.end) return ok(false);
      take(line, out);
      return ok(true);
    },
    options.sliceBytes,
  );
  /** The last chunk also gives the mark of the messages that are still taken back. */
  const next = (): Result<FormChunk> => {
    const chunk = chunks();
    if (!chunk.ok || !chunk.value.done) return chunk;
    const last: FormRow[] = [];
    close(last);
    return ok({ ...chunk.value, rows: [...chunk.value.rows, ...last] });
  };
  return { fromStart: true, next };
}

/** The source of one Gemini CLI session. It reads the header here, and the records at each `open`. */
export function geminiSource(options: GeminiOptions): Result<FormSource> {
  const header = readGeminiSession(options.file, options.key);
  if (!header.ok) return header;
  const agent: Result<AgentKey> = parseAgentKey('gemini-cli');
  if (!agent.ok) return agent;
  const { nativeId, cwd, startedAt, parentId } = header.value;
  const session: FormSession = {
    agent: agent.value, way: 'reader', nativeId, folder: cwd, startedAt: { at: startedAt, exact: true },
    productVersion: null, gitBranch: null, copyOf: null,
    parent: parentId !== null && isStoredNativeId(parentId) ? parentId : null,
  };
  const open = (): Result<FormRead> => {
    const file = openLineFile(options.file, options.key, 'main');
    const plan = planOf(header.value, file);
    return plan.ok ? ok(reader(header.value, file, plan.value, options)) : plan;
  };
  return ok({ session, reader: GEMINI_READER, open });
}
