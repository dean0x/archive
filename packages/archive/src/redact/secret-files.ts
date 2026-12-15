import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';

/**
 * Rule 7 of contract 7.2: secret files. The rule works on tool pairs, never on text, so it runs before the
 * redaction runner. It reads the tool name and the input of a `tool_use`, and judges its `tool_result` by id.
 */

/** The text of a `tool_result` that rule 7 drops. */
export const LISTED_FILE_DROP = '[DROPPED:secret-file]';

/** A session that holds more open secret-file reads than this cannot be captured: the pair state would be partial. */
export const MAX_OPEN_SECRET_PAIRS = 1_000;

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
const PATH_FIELDS: readonly string[] = ['file_path', 'notebook_path', 'path', 'glob'];
// Each separator ends a name in a shell command. A glob character ends it too, so `*.pem` still names `.pem`.
const COMMAND_SEPARATORS = /[\s;&|<>()`"'$={}[\],:*?!#~\\]+/u;

/** True if the path names a file of the list: by its last component, or `.docker/config.json` by its last two. */
export function isSecretFilePath(path: string): boolean {
  const normal = path.trim().replaceAll('\\', '/').toLowerCase();
  if (normal === DOCKER_CONFIG || normal.endsWith(`/${DOCKER_CONFIG}`)) return true;
  const name = normal.slice(normal.lastIndexOf('/') + 1);
  return EXACT_NAMES.includes(name) ||
    NAME_PREFIXES.some(prefix => name.startsWith(prefix)) ||
    NAME_SUFFIXES.some(suffix => name.endsWith(suffix));
}

/**
 * True if a shell command names a file of the list. Only a name that stands in the text counts: a name that the
 * shell builds from a variable or from quoted pieces is a known limit.
 */
export function namesSecretFile(command: string): boolean {
  return command.split(COMMAND_SEPARATORS).some(token => token !== '' && isSecretFilePath(token));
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

/** A path field that is present must be text. A value of another type cannot be judged, so it counts as a hit. */
function namesListedPath(input: Fields): boolean {
  return PATH_FIELDS.some(field => {
    const value = input[field];
    if (value === undefined) return false;
    return typeof value !== 'string' || isSecretFilePath(value);
  });
}

function pathOnly(input: Fields): Fields {
  const kept = PATH_FIELDS.filter(field => typeof input[field] === 'string');
  return Object.fromEntries(kept.map(field => [field, input[field]]));
}

/**
 * Judge one tool use. A read tool (Read, NotebookRead, Grep) hits on a listed path and a Bash tool on a command that
 * names a listed file. A write tool (Write, Edit, MultiEdit, NotebookEdit) to a listed path keeps only the path,
 * and its result is dropped too, because an edit result echoes lines of the file. An input that is not an object
 * cannot be judged, so the tools above fail closed on it.
 */
export function judgeToolUse(name: string, input: unknown): ToolUseJudgement {
  const fields = fieldsOf(input);
  if (READ_TOOLS.has(name)) return { hit: fields === undefined || namesListedPath(fields), input };
  if (COMMAND_TOOLS.has(name)) {
    const command = fields?.['command'];
    return { hit: typeof command !== 'string' || namesSecretFile(command), input };
  }
  if (!WRITE_TOOLS.has(name)) return { hit: false, input };
  if (fields === undefined) return { hit: true, input: {} };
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
