import { err, ok, parseJson } from '@internal/contract';
import type { Result } from '@internal/contract';
import { CLAUDE_CODE_TOOLS, UNKNOWN_USE, fieldsOf } from '../agents/tools.js';
import type { Fields, ToolClass, ToolUse } from '../agents/tools.js';
import { namesSessionFile } from './late-output.js';
import { createGlobTest, normalPath, withoutJsonEscapes } from './secret-glob.js';

/**
 * Rule 7 of contract 7.2: secret files. The rule works on tool pairs, never on text, so it runs before the
 * redaction runner. It judges the input of a tool call, and judges its result by id. Claude Code gives the tool name
 * and the input. Another agent gives the use that its table in `agents/tools.ts` reads from the input.
 */

/** The text of a `tool_result` that rule 7 drops. */
export const LISTED_FILE_DROP = '[DROPPED:secret-file]';

/** A session that holds more open secret-file reads than this cannot be captured: the pair state would be partial. */
export const MAX_OPEN_SECRET_PAIRS = 1_000;

/** A path field that holds more values than this cannot be judged one by one, so it counts as a hit. */
export const MAX_PATH_VALUES = 256;

/** An input that nests deeper than this, with the JSON texts in it, is not judged. It counts as a hit. */
export const MAX_INPUT_DEPTH = 32;

// Names are compared in lower case, so a case-insensitive file system gives no way round the list.
const EXACT_NAMES: readonly string[] = [
  '.env', '.npmrc', '.netrc', '.pgpass', '.git-credentials', '.pypirc', '.htpasswd', 'kubeconfig',
];
const NAME_PREFIXES: readonly string[] = ['.env.', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'credentials'];
const NAME_SUFFIXES: readonly string[] = ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.tfvars', '.tfstate'];
const DOCKER_CONFIG = '.docker/config.json';
const [DOCKER_DIR = '', DOCKER_FILE = ''] = DOCKER_CONFIG.split('/');
// A shell does not match the dot of a name with a glob, so a glob for the Docker folder starts with a part of its name.
const DOCKER_DIR_GLOB = /^\.do/u;

/** A text with none of these stems names no file of the list. */
export const LISTED_STEMS: readonly string[] = [...EXACT_NAMES, ...NAME_PREFIXES, ...NAME_SUFFIXES, DOCKER_FILE];

// The fields that name a file or a glob of files, in any tool. A field name is compared in lower case, without `_` and `-`.
const PATH_FIELDS: ReadonlySet<string> =
  new Set(['filepath', 'notebookpath', 'path', 'paths', 'filename', 'file', 'glob', 'includepattern']);
// The fields that hold a command or its arguments, compared in the same way. A name that holds `command` is one too.
const COMMAND_FIELDS: ReadonlySet<string> = new Set([
  'cmd', 'script', 'shell', 'run', 'input', 'keys', 'args', 'argv', 'arguments',
]);
// The one name of the list that also starts common words. With no dot or folder, in a sentence, it names no file.
export const PROSE_WORD = /^credentials[\w-]*$/iu;
const WEB_ADDRESS = /^\s*https?:\/\//iu;
// Marks that can touch a name in a sentence.
const EDGE_MARKS = '.@\u2018\u2019\u201c\u201d';
// Each separator ends a name in a shell command. A glob character ends it too, so `*.pem` still names `.pem`.
const COMMAND_SEPARATORS = /[\s;&|<>()`"'$={}[\],:*?!#~\\]+/u;
// A word keeps its glob characters, its commas and its `!`, so that the glob test sees a whole glob such as `[!x]*.{pem,key}`.
const WORD_SEPARATORS = /[\s;&|<>()`"'$=:#~\\]+/u;
const GLOB_CHARACTER = /[*?[\]{}]/u;

/** True if the path names a file of the list: by its last component, or `.docker/config.json` by its last two. */
export function isSecretFilePath(path: string): boolean {
  const normal = normalPath(path);
  if (normal === DOCKER_CONFIG || normal.endsWith(`/${DOCKER_CONFIG}`)) return true;
  const name = normal.slice(normal.lastIndexOf('/') + 1);
  return EXACT_NAMES.includes(name) ||
    NAME_PREFIXES.some(prefix => name.startsWith(prefix)) ||
    NAME_SUFFIXES.some(suffix => name.endsWith(suffix));
}

const globNamesListedFile = createGlobTest(
  { exact: EXACT_NAMES, prefixes: NAME_PREFIXES, suffixes: NAME_SUFFIXES, dockerConfig: DOCKER_CONFIG },
  isSecretFilePath,
);

/**
 * True if one word names the Docker folder and another one its listed file, as in a command that goes to the folder
 * first. One of the two can be a glob. A file glob such as `*` counts only if it names no other folder.
 */
function namesDockerParts(text: string): boolean {
  let dir = false;
  let file = false;
  const globs: (readonly string[])[] = [];
  for (const word of text.split(WORD_SEPARATORS)) {
    const parts = normalPath(word).split('/');
    if (GLOB_CHARACTER.test(word)) globs.push(parts);
    dir ||= parts.includes(DOCKER_DIR);
    file ||= parts.at(-1) === DOCKER_FILE;
  }
  if (dir && file) return true;
  if (dir) {
    return globs.some(parts => (parts.length === 1 || /\w/u.test(parts.at(-1) ?? '')) &&
      globNamesListedFile(`${DOCKER_DIR}/${parts.at(-1) ?? ''}`));
  }
  return file && globs.some(parts => DOCKER_DIR_GLOB.test(parts.at(-1) ?? '') &&
    globNamesListedFile(`${parts.at(-1) ?? ''}/${DOCKER_FILE}`));
}

/**
 * True if a shell command, or a path field, names a file of the list, or holds a glob that can name one. Only a name
 * or a glob that stands in the text counts.
 */
export function namesSecretFile(command: string): boolean {
  return command.split(COMMAND_SEPARATORS).some(token => token !== '' && isSecretFilePath(token)) ||
    command.split(WORD_SEPARATORS).some(word => GLOB_CHARACTER.test(word) && globNamesListedFile(word)) ||
    namesDockerParts(command);
}

export interface ToolUseJudgement {
  /** True if the result of this tool use must be dropped. */
  readonly hit: boolean;
  /** The input that the archive keeps as the text of the event. */
  readonly input: unknown;
  /** Set if the call is no hit and names a session file of another program: only its result is dropped. */
  readonly resultOnly?: true;
}

/** True if the result of the judged call must be dropped. */
export const dropsResult = (verdict: ToolUseJudgement): boolean => verdict.hit || verdict.resultOnly === true;

/** True if a text of the places of a call, at any depth, names a session file. A deeper value counts as one. */
function namesSessionPlace(value: unknown, depth = 0): boolean {
  if (depth > MAX_INPUT_DEPTH) return true;
  if (typeof value === 'string') return namesSessionFile(withoutPercentForms(value));
  if (Array.isArray(value)) return value.some(item => namesSessionPlace(item, depth + 1));
  return Object.entries(fieldsOf(value) ?? {}).some(([key, item]) =>
    namesSessionPlace(key, depth + 1) || namesSessionPlace(item, depth + 1));
}

const withSessionFiles = (verdict: ToolUseJudgement, places: unknown): ToolUseJudgement =>
  (!verdict.hit && namesSessionPlace(places) ? { ...verdict, resultOnly: true } : verdict);

const claudeClassOf = (name: string): ToolClass => CLAUDE_CODE_TOOLS.tools.get(name)?.class ?? 'unknown';

const fieldName = (key: string): string => key.toLowerCase().replaceAll(/[_-]/gu, '');

function isPathField(key: string): boolean {
  return PATH_FIELDS.has(fieldName(key));
}

/** A path value is a text or a bounded list of texts. */
function isPathValue(value: unknown): boolean {
  return typeof value === 'string' ||
    (Array.isArray(value) && value.length <= MAX_PATH_VALUES && value.every(item => typeof item === 'string'));
}

function namesListedValue(value: string): boolean {
  return isSecretFilePath(value) || namesSecretFile(value);
}

/** A path field that is present must be text or a bounded list of texts. A value that cannot be judged counts as a hit. */
function namesListedPath(input: Fields): boolean {
  return Object.entries(input).some(([key, value]) => {
    if (!isPathField(key) || value === undefined) return false;
    if (typeof value === 'string') return namesListedValue(value);
    if (!isPathValue(value)) return true;
    return Array.isArray(value) && value.some(item => typeof item !== 'string' || namesListedValue(item));
  });
}

function isCommandField(key: string): boolean {
  const name = fieldName(key);
  return name.includes('command') || COMMAND_FIELDS.has(name);
}

/** The word without the marks at its end, and without the marks at its start other than the dot of a name. */
function withoutEdgeMarks(word: string): string {
  let from = 0;
  let to = word.length;
  while (from < to && word[from] !== '.' && EDGE_MARKS.includes(word[from] ?? '')) from += 1;
  while (to > from && EDGE_MARKS.includes(word[to - 1] ?? '')) to -= 1;
  return word.slice(from, to);
}

function withoutPercentForms(text: string): string {
  return text.replaceAll(/%([2-7][0-9a-f])/giu, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)));
}

/** True if a listed name stands in a text, also with the `%2E` form of a character. A glob is not judged here. */
function namesListedText(text: string): boolean {
  return withoutPercentForms(text).split(COMMAND_SEPARATORS).some(token => {
    const word = withoutEdgeMarks(token);
    return isSecretFilePath(word) && !PROSE_WORD.test(word);
  });
}

/** The value inside a text that is a JSON object, list or string, else undefined. */
function decodedJson(text: string): unknown {
  if (!/^\s*[[{"]/u.test(text)) return undefined;
  const parsed = parseJson(text);
  return parsed.ok ? parsed.value : undefined;
}

/**
 * True if any text of an input names a listed file, at every depth and inside JSON texts. A glob, and a common word
 * that is also a listed name, count only in a text of one word that is no web address, and where `exact` is true:
 * below a path field or a command field.
 */
function namesListedAnywhere(value: unknown, exact: boolean, depth: number): boolean {
  if (depth > MAX_INPUT_DEPTH) return true;
  if (typeof value === 'string') {
    if (namesListedText(value)) return true;
    const decoded = decodedJson(value);
    if (decoded !== undefined) return namesListedAnywhere(decoded, exact, depth + 1);
    const oneWord = !/\s/u.test(value.trim()) && !WEB_ADDRESS.test(value);
    return (exact || oneWord) && namesListedValue(value);
  }
  if (Array.isArray(value)) return value.some(item => namesListedAnywhere(item, exact, depth + 1));
  const fields = fieldsOf(value);
  return fields !== undefined && Object.entries(fields).some(([key, item]) =>
    namesListedText(key) || namesListedAnywhere(item, exact || isPathField(key) || isCommandField(key), depth + 1));
}

/** The values of an input that can name a file, and the current folder, as one text. */
const placesText = (places: unknown, cwd: string): string =>
  withoutPercentForms(withoutJsonEscapes(JSON.stringify([cwd, places])));

/** The values of an input of Claude Code that can name a file. */
function placesOf(toolClass: ToolClass, input: unknown): unknown {
  if (toolClass === 'unknown') return input;
  const fields = fieldsOf(input) ?? {};
  return toolClass === 'shell' ? fields['command'] : pathOnly(fields);
}

function pathOnly(input: Fields): Fields {
  return Object.fromEntries(Object.entries(input).filter(([key, value]) => isPathField(key) && isPathValue(value)));
}

/**
 * Judge one tool use. A read tool (Read, NotebookRead, Grep) hits on a listed path and a Bash tool on a command that
 * names a listed file. Every other tool hits on a path field that names a listed file, or a glob that can name one.
 * A tool that is not in the lists above, such as a tool of an MCP server, hits on any text of its input that names a
 * listed file. A hit on a tool that is not a read tool or Bash keeps only the path fields, and its result is dropped
 * too, because the other fields and the result can echo lines of the file. An input that is not an object cannot be
 * judged, so a read or write tool fails closed on it. `cwd` is the current folder of the call, if it is known.
 */
export function judgeToolUse(name: string, input: unknown, cwd = ''): ToolUseJudgement {
  const toolClass = claudeClassOf(name);
  const places = placesOf(toolClass, input);
  const inDockerDir = () => namesDockerParts(placesText(places, cwd));
  return withSessionFiles(judgeListedUse(toolClass, input, inDockerDir), [cwd, places]);
}

/** `judgeToolUse` for the listed files alone. */
function judgeListedUse(toolClass: ToolClass, input: unknown, inDockerDir: () => boolean): ToolUseJudgement {
  const fields = fieldsOf(input);
  if (toolClass === 'read') return { hit: fields === undefined || namesListedPath(fields) || inDockerDir(), input };
  if (toolClass === 'shell') {
    const command = fields?.['command'];
    return { hit: typeof command !== 'string' || namesSecretFile(command) || inDockerDir(), input };
  }
  const hit = (fields === undefined ? toolClass === 'write' : namesListedPath(fields)) ||
    (toolClass === 'unknown' && namesListedAnywhere(input, false, 0)) || inDockerDir();
  return hit ? { hit, input: pathOnly(fields ?? {}) } : { hit, input };
}

/**
 * Judge the stored text of a tool use again. A text that was cut is no JSON. For a tool of the lists above, the capture
 * judged the whole input with the same rules, so a cut text gives no hit. For any other tool, the text itself is judged.
 * A cut command is also judged for the session files, because its result can be stored from before that rule.
 */
export function judgeStoredToolUse(name: string, text: string): ToolUseJudgement {
  const parsed = parseJson(text);
  if (parsed.ok) return judgeToolUse(name, parsed.value);
  const toolClass = claudeClassOf(name);
  if (toolClass === 'unknown') return judgeToolUse(name, text);
  const verdict = { hit: false, input: text };
  return toolClass === 'shell' ? withSessionFiles(verdict, withoutJsonEscapes(text)) : verdict;
}

/** The judged tool uses that wait for their result, by id. The value is true if the result must be dropped. */
export type OpenPairs = Map<string, boolean>;

export function restoreOpenPairs(stored: Readonly<Record<string, boolean>>): OpenPairs {
  return new Map(Object.entries(stored));
}

/**
 * The pairs for `open_tool_pairs`. More hits than the bound are refused, never cut. The other pairs only keep the count
 * of unjudged results right, so the newest of them fill the room that is left. The pairs keep their order, so the
 * oldest stays first in the next batch.
 */
export function snapshotOpenPairs(open: ReadonlyMap<string, boolean>): Result<Readonly<Record<string, boolean>>> {
  const others = [...open].filter(([, hit]) => !hit);
  const room = MAX_OPEN_SECRET_PAIRS - (open.size - others.length);
  if (room < 0) return err('INPUT_TOO_LARGE');
  const cut = new Set(others.slice(0, Math.max(0, others.length - room)).map(([id]) => id));
  return ok(Object.fromEntries([...open].filter(([id]) => !cut.has(id))));
}

/** The text of a result that has no judged call, for an agent other than Claude Code. */
export const NO_CALL_DROP = '[DROPPED:no-call]';

/** The agents that keep the call id as the model gives it, so two calls of one session can have the same one. */
const REPEATS_CALL_IDS: ReadonlySet<string> = new Set(['pi', 'kimi-code', 'qwen-code', 'opencode', 'goose', 'crush']);

/** A tool of the class `unknown` with more texts than this is not judged. It counts as a hit. */
export const MAX_UNKNOWN_TEXTS = 256;

/** A tool of the class `unknown` or `shell` that nests deeper than this is not judged. It counts as a hit. */
export const MAX_UNKNOWN_DEPTH = 16;

/** True if a value nests deeper than `MAX_UNKNOWN_DEPTH`. It looks no deeper than that. */
function nestsTooDeep(value: unknown, depth = 0): boolean {
  if (depth > MAX_UNKNOWN_DEPTH) return true;
  const items = Array.isArray(value) ? value : Object.values(fieldsOf(value) ?? {});
  return items.some(item => nestsTooDeep(item, depth + 1));
}

/** True if a text names a listed file as a path or as a command. */
const namesListedEitherWay = (text: string): boolean => namesListedText(text) || namesListedValue(text);

/** True if a text of an input at any depth names a listed file, or if the input is over a limit. */
function namesListedInEachText(input: unknown): boolean {
  let texts = 0;
  const judge = (value: unknown, depth: number): boolean => {
    if (depth > MAX_UNKNOWN_DEPTH) return true;
    if (typeof value === 'string') {
      texts += 1;
      if (texts > MAX_UNKNOWN_TEXTS || namesListedEitherWay(value)) return true;
      const decoded = decodedJson(value);
      return decoded !== undefined && judge(decoded, depth + 1);
    }
    if (Array.isArray(value)) return value.some(item => judge(item, depth + 1));
    const fields = fieldsOf(value);
    return fields !== undefined &&
      Object.entries(fields).some(([key, item]) => namesListedEitherWay(key) || judge(item, depth + 1));
  };
  return judge(input, 0);
}

/** A use with nothing to judge, or with too much of it, counts as a hit. */
function namesListedUse({ class: toolClass, paths, commands }: ToolUse, input: unknown): boolean {
  const needed = toolClass === 'shell' ? commands : paths;
  if (toolClass !== 'other' && needed.length === 0) return true;
  if (paths.length > MAX_PATH_VALUES || commands.length > MAX_PATH_VALUES) return true;
  // The path fields count also where the table reads no path from them.
  const fields = fieldsOf(typeof input === 'string' ? decodedJson(input) : input);
  return paths.some(namesListedValue) || commands.some(namesSecretFile) ||
    (fields !== undefined && namesListedPath(fields));
}

/**
 * Judge one tool call of an agent other than Claude Code, by the use that its table reads. `input` is the argument as
 * the agent stored it. A hit keeps only the paths and the commands of the use. A hit on a use of the class `unknown`
 * keeps nothing of the input. `cwd` is the current folder of the call, if it is known.
 */
export function judgeAgentUse(use: ToolUse, input: unknown, cwd = ''): ToolUseJudgement {
  const places = agentPlacesOf(use, input);
  // The text of the places is made by a recursive call, so a deep value is a hit before that call.
  const inDockerDir = () => nestsTooDeep(places) || namesDockerParts(placesText(places, cwd));
  const done = (verdict: ToolUseJudgement) => withSessionFiles(verdict, [cwd, places, use.commands]);
  if (use.class === 'unknown') {
    const listed = namesListedInEachText(input) || inDockerDir();
    return done(listed ? { hit: true, input: LISTED_FILE_DROP } : { hit: false, input });
  }
  const hit = namesListedUse(use, input) || inDockerDir();
  return done({ hit, input: hit ? { paths: use.paths, commands: use.commands } : input });
}

/** The values of a call that can name a file. A shell call can also name its folder in a field of its own. */
function agentPlacesOf(use: ToolUse, input: unknown): unknown {
  const decoded = typeof input === 'string' ? decodedJson(input) ?? input : input;
  if (use.class === 'shell' || use.class === 'unknown') return decoded;
  return [use.paths, pathOnly(fieldsOf(decoded) ?? {})];
}

/** The form that `judgeAgentUse` keeps of a dropped call: the marker, or only the paths and the commands. */
function isKeptHit(input: unknown): boolean {
  const fields = fieldsOf(input);
  return input === LISTED_FILE_DROP ||
    (fields !== undefined && Object.keys(fields).sort().join() === 'commands,paths');
}

/**
 * Judge the stored text of a call of an agent other than Claude Code again, with the use that `useOf` reads now. A
 * text that was cut is no JSON, so the table reads no use from it, and the rule tests the text itself. The kept form
 * of a dropped call stays as it is.
 */
export function judgeStoredAgentUse(useOf: (input: unknown) => ToolUse, text: string): ToolUseJudgement {
  const parsed = parseJson(text);
  const input = parsed.ok ? parsed.value : text;
  const kept = isKeptHit(input);
  const verdict = judgeAgentUse(kept ? UNKNOWN_USE : useOf(input), input);
  return kept && verdict.hit ? { hit: true, input } : verdict;
}

/**
 * Keep a judged call of an agent other than Claude Code for its result. At most `MAX_OPEN_SECRET_PAIRS` calls stay:
 * the oldest goes, so its result has no judged call. A call with no id is not kept.
 */
export function openAgentCall(open: OpenPairs, callId: string, hit: boolean): void {
  if (callId === '') return;
  const held = hit || open.get(callId) === true;
  open.delete(callId);
  open.set(callId, held);
  for (const oldest of open.keys()) {
    if (open.size <= MAX_OPEN_SECRET_PAIRS) break;
    open.delete(oldest);
  }
}

/**
 * The marker that replaces the text of a result of an agent other than Claude Code, or undefined if the text stays. A
 * result with no judged call can hold anything, so it goes. A clean call ends with its result. A hit stays, so each
 * copy of its output goes. For an agent that can give a call id again, a hit ends with its result too: the later call
 * is judged by itself, and a second result of the earlier one has no judged call, so it goes all the same.
 */
export function agentResultDrop(open: OpenPairs, callId: string, agent?: string): string | undefined {
  const hit = open.get(callId);
  if (hit === undefined) return NO_CALL_DROP;
  if (!hit || (agent !== undefined && REPEATS_CALL_IDS.has(agent))) open.delete(callId);
  return hit ? LISTED_FILE_DROP : undefined;
}
