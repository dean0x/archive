import { err, ok } from '@internal/contract';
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
// The fields that name a file or a glob of files, in any tool. A field name is compared in lower case, without `_` and `-`.
const PATH_FIELDS: ReadonlySet<string> = new Set(['filepath', 'notebookpath', 'path', 'paths', 'filename', 'file', 'glob']);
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
 * or a glob that stands in the text counts: a name that the shell builds from a variable or from quoted pieces is a
 * known limit.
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

function isPathField(key: string): boolean {
  return PATH_FIELDS.has(key.toLowerCase().replaceAll(/[_-]/gu, ''));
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

function pathOnly(input: Fields): Fields {
  return Object.fromEntries(Object.entries(input).filter(([key, value]) => isPathField(key) && isPathValue(value)));
}

/**
 * Judge one tool use. A read tool (Read, NotebookRead, Grep) hits on a listed path and a Bash tool on a command that
 * names a listed file. Every other tool hits on a path field that names a listed file, or a glob that can name one.
 * Such a tool, a write tool (Write, Edit, MultiEdit, NotebookEdit) among them, keeps only its path fields, and its
 * result is dropped too, because the other fields and the result can echo lines of the file. An input that is not an
 * object cannot be judged, so a read or write tool fails closed on it. Another tool has no path field in it.
 */
export function judgeToolUse(name: string, input: unknown): ToolUseJudgement {
  const fields = fieldsOf(input);
  if (READ_TOOLS.has(name)) return { hit: fields === undefined || namesListedPath(fields), input };
  if (COMMAND_TOOLS.has(name)) {
    const command = fields?.['command'];
    return { hit: typeof command !== 'string' || namesSecretFile(command), input };
  }
  if (fields === undefined) return WRITE_TOOLS.has(name) ? { hit: true, input: {} } : { hit: false, input };
  return namesListedPath(fields) ? { hit: true, input: pathOnly(fields) } : { hit: false, input };
}

/** The ids of the open tool uses that need rule 7 on their result. */
export function restoreOpenPairs(stored: Readonly<Record<string, boolean>>): Set<string> {
  return new Set(Object.entries(stored).filter(([, hit]) => hit).map(([id]) => id));
}

/** The pairs for `open_tool_pairs`. A set over the bound is refused, never cut. */
export function snapshotOpenPairs(open: ReadonlySet<string>): Result<Readonly<Record<string, boolean>>> {
  if (open.size > MAX_OPEN_SECRET_PAIRS) return err('INPUT_TOO_LARGE');
  return ok(Object.fromEntries([...open].map(id => [id, true] as const)));
}
