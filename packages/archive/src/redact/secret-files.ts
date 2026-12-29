import { err, ok, parseJson } from '@internal/contract';
import type { Result } from '@internal/contract';
import { createGlobTest } from './secret-glob.js';

/**
 * Rule 7 of contract 7.2: secret files. The rule works on tool pairs, never on text, so it runs before the
 * redaction runner. It reads the tool name and the input of a `tool_use`, and judges its `tool_result` by id.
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

const READ_TOOLS: ReadonlySet<string> = new Set(['Read', 'NotebookRead', 'Grep']);
const WRITE_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const COMMAND_TOOLS: ReadonlySet<string> = new Set(['Bash']);
// Tools of Claude Code that take prose, ids or a web address. Only their path fields can name a file that they read.
const PATH_FIELD_TOOLS: ReadonlySet<string> = new Set([
  'Agent', 'AskUserQuestion', 'BashOutput', 'CronCreate', 'CronDelete', 'CronList', 'EnterPlanMode', 'EnterWorktree',
  'ExitPlanMode', 'ExitWorktree', 'Glob', 'KillBash', 'KillShell', 'LS', 'ListAgents', 'PushNotification',
  'RemoteTrigger', 'ReportFindings', 'ScheduleWakeup', 'SendMessage', 'Skill', 'SlashCommand', 'StructuredOutput',
  'Task', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskOutput', 'TaskStop', 'TaskUpdate', 'TodoRead', 'TodoWrite',
  'ToolSearch', 'WebFetch', 'WebSearch', 'Workflow',
]);
// The fields that name a file or a glob of files, in any tool. A field name is compared in lower case, without `_` and `-`.
const PATH_FIELDS: ReadonlySet<string> = new Set(['filepath', 'notebookpath', 'path', 'paths', 'filename', 'file', 'glob']);
// The fields that hold a command or its arguments, compared in the same way.
const COMMAND_FIELDS: ReadonlySet<string> = new Set([
  'command', 'commands', 'commandline', 'cmd', 'script', 'shell', 'args', 'argv', 'arguments',
]);
// The one name of the list that is also a common word. Alone in a sentence, it names no file.
const PROSE_WORD = /^credentials\.*$/iu;
// Each separator ends a name in a shell command. A glob character ends it too, so `*.pem` still names `.pem`.
const COMMAND_SEPARATORS = /[\s;&|<>()`"'$={}[\],:*?!#~\\]+/u;
// A word keeps its glob characters, its commas and its `!`, so that the glob test sees a whole glob such as `[!x]*.{pem,key}`.
const WORD_SEPARATORS = /[\s;&|<>()`"'$=:#~\\]+/u;
const GLOB_CHARACTER = /[*?[\]{}]/u;

/** True if the path names a file of the list: by its last component, or `.docker/config.json` by its last two. */
export function isSecretFilePath(path: string): boolean {
  const normal = path.trim().replaceAll('\\', '/').toLowerCase();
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
 * True if a shell command, or a path field, names a file of the list, or holds a glob that can name one. Only a name
 * or a glob that stands in the text counts.
 */
export function namesSecretFile(command: string): boolean {
  return command.split(COMMAND_SEPARATORS).some(token => token !== '' && isSecretFilePath(token)) ||
    command.split(WORD_SEPARATORS).some(word => GLOB_CHARACTER.test(word) && globNamesListedFile(word));
}

export interface ToolUseJudgement {
  /** True if the result of this tool use must be dropped. */
  readonly hit: boolean;
  /** The input that the archive keeps as the text of the event. */
  readonly input: unknown;
}

type Fields = Readonly<Record<string, unknown>>;

function fieldsOf(value: unknown): Fields | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;
}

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

/** A sentence hits on a listed name in it. The glob test is only for a command or one word: prose holds `*`, `?` and `[`. */
function namesListedText(text: string): boolean {
  if (!/\s/u.test(text.trim())) return namesListedValue(text);
  return text.split(COMMAND_SEPARATORS).some(token => isSecretFilePath(token) && !PROSE_WORD.test(token));
}

/** The value inside a text that is a JSON object, list or string, else undefined. */
function decodedJson(text: string): unknown {
  if (!/^\s*[[{"]/u.test(text)) return undefined;
  const parsed = parseJson(text);
  return parsed.ok ? parsed.value : undefined;
}

/**
 * True if any text of an input names a listed file, at every depth and inside JSON texts. `exact` is true below a path
 * field or a command field: there, each word can be a file name.
 */
function namesListedAnywhere(value: unknown, exact: boolean, depth: number): boolean {
  if (depth > MAX_INPUT_DEPTH) return true;
  if (typeof value === 'string') {
    const decoded = decodedJson(value);
    if (decoded !== undefined) return namesListedAnywhere(decoded, exact, depth + 1);
    return exact ? namesListedValue(value) : namesListedText(value);
  }
  if (Array.isArray(value)) return value.some(item => namesListedAnywhere(item, exact, depth + 1));
  const fields = fieldsOf(value);
  return fields !== undefined && Object.entries(fields).some(([key, item]) =>
    (isSecretFilePath(key) && !PROSE_WORD.test(key)) ||
    namesListedAnywhere(item, exact || isPathField(key) || COMMAND_FIELDS.has(fieldName(key)), depth + 1));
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
 * judged, so a read or write tool fails closed on it.
 */
export function judgeToolUse(name: string, input: unknown): ToolUseJudgement {
  const fields = fieldsOf(input);
  if (READ_TOOLS.has(name)) return { hit: fields === undefined || namesListedPath(fields), input };
  if (COMMAND_TOOLS.has(name)) {
    const command = fields?.['command'];
    return { hit: typeof command !== 'string' || namesSecretFile(command), input };
  }
  const hit = (fields === undefined ? WRITE_TOOLS.has(name) : namesListedPath(fields)) ||
    (!WRITE_TOOLS.has(name) && !PATH_FIELD_TOOLS.has(name) && namesListedAnywhere(input, false, 0));
  return hit ? { hit, input: pathOnly(fields ?? {}) } : { hit, input };
}

/** The judged tool uses that wait for their result, by id. The value is true if the result must be dropped. */
export type OpenPairs = Map<string, boolean>;

export function restoreOpenPairs(stored: Readonly<Record<string, boolean>>): OpenPairs {
  return new Map(Object.entries(stored));
}

/**
 * The pairs for `open_tool_pairs`. More hits than the bound are refused, never cut. The other pairs only keep the count
 * of unjudged results right, so the newest of them fill the room that is left.
 */
export function snapshotOpenPairs(open: ReadonlyMap<string, boolean>): Result<Readonly<Record<string, boolean>>> {
  const hits = [...open].filter(([, hit]) => hit);
  const room = MAX_OPEN_SECRET_PAIRS - hits.length;
  if (room < 0) return err('INPUT_TOO_LARGE');
  const others = [...open].filter(([, hit]) => !hit);
  return ok(Object.fromEntries([...hits, ...others.slice(Math.max(0, others.length - room))]));
}
