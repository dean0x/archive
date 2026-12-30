import { NAMES, err, ok } from '@internal/contract';
import { SYSTEM_PROMPT } from './curator-io.js';
import { isCodexToolLine, isPiToolLine, readCodexOutput, readEnvelope, readPiOutput } from './envelope.js';
import type { RunOutput } from './envelope.js';
import type { ShellResult } from './errors.js';
import { MIN_CLAUDE_VERSION, answerFormOf, parseVersion } from './install.js';
import type { AnswerForm } from './install.js';
import { parseCuratorModel } from './model.js';
import { REPLY_SCHEMA, STRICT_REPLY_SCHEMA } from './reply-schema.js';
import type { RunnerAgent } from './runner-record.js';

// The table of the programs that can write the lessons. A row holds every fact of one program that the model call
// needs, and no row has an empty cell. A draft is a row of a program that had no live test yet: it has no date, so
// the model call does not take it.

/** What the arguments of one model call are made of. */
export interface RunnerCall {
  readonly form: AnswerForm;
  /** The model of the project, else the default of the row. Absent: the program chooses. */
  readonly model: string | undefined;
  /** The provider of the model, for a program that asks for one. */
  readonly provider: string | undefined;
  /** Where the file of the answer form lies, when the row has one. */
  readonly schemaFile: string;
}

/** A status command of a program. Exit 0 is signed in. Another exit is signed out only when `signedOut` says so. */
export interface StatusCommand {
  readonly args: readonly string[];
  readonly signedOut: (exitCode: number, stdout: string, stderr: string) => boolean;
}

/** How a signed-out program shows: in its answer, or by a status command that runs before the model call. */
export type SignInCheck =
  | { readonly by: 'answer' }
  | (StatusCommand & { readonly by: 'status' });

/** How the output of the program is read. */
export interface OutputReader {
  /** True for a line that shows a tool at work. The child ends at once and its answer is discarded. */
  readonly isToolLine: (line: string) => boolean;
  /** The answer and the token counts of the whole output. A null exit code means a signal stopped the child. */
  readonly read: (stdout: string, exitCode: number | null, asked: Pick<RunnerCall, 'model' | 'provider'>) => RunOutput;
}

export type { RunnerAgent };

export interface RunnerDraft {
  readonly agent: RunnerAgent;
  /** The command that starts the program. */
  readonly program: string;
  /** The name of the program for a user. */
  readonly title: string;
  readonly company: string;
  readonly minVersion: string;
  /** The version number in the output of `--version`. */
  readonly versionOf: (output: string) => string | undefined;
  readonly formOf: (version: string) => AnswerForm;
  /** The arguments of the model call. It fails, and nothing starts, when the call misses a part that the program needs. */
  readonly args: (call: RunnerCall) => ShellResult<readonly string[]>;
  /** The text of the answer form that goes in a file, or `null`: the program takes no file. */
  readonly answerSchema: string | null;
  /** The model when the project names none. `null`: the program chooses. */
  readonly defaultModel: string | null;
  readonly env: {
    /** The variable that names the config folder of the program. */
    readonly configDirVariable: string;
    /** The fixed switches of a model call. */
    readonly switches: Readonly<Record<string, string>>;
  };
  readonly signIn: SignInCheck;
  /**
   * The status command that a choice of this program by the worker asks first. `null`: the program is never chosen by
   * itself, only by its name.
   */
  readonly choiceCheck: StatusCommand | null;
  readonly output: OutputReader;
}

export interface Runner extends RunnerDraft {
  /** The day of the live test with the real program, as `YYYY-MM-DD`. */
  readonly liveTested: string;
}

// ---- Claude Code ----

const argvOf = (maxTurns: string): readonly string[] => [
  '-p',
  '--system-prompt', SYSTEM_PROMPT,
  '--tools', '',
  '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
  '--max-turns', maxTurns,
  '--settings', '{"disableAllHooks":true}',
  '--setting-sources', 'user',
  '--safe-mode',
  '--permission-mode', 'dontAsk',
  '--permission-prompts', 'none',
  '--disable-slash-commands',
  '--no-session-persistence',
  '--output-format', 'json',
];

/**
 * The arguments of the model call of Claude Code on the `text` way. The fixed instructions are the system prompt; the
 * events of the archive reach the model only as JSON on stdin. No tool, a strict empty MCP config, one turn, no hook,
 * user settings only, every permission prompt denied, no slash command and no stored session. `--bare` is not used.
 */
export const CURATOR_ARGV: readonly string[] = Object.freeze(argvOf('1'));

/**
 * The arguments of each way. The `structured` way adds the form of the answer and allows three turns, so that `claude`
 * can ask the model to correct a refused form. There is no tool, so another turn can only be such a correction. A good
 * answer uses two turns. With a limit of two, one refused form fails the call, and the next call costs the same again.
 */
const CLAUDE_ARGV: Readonly<Record<AnswerForm, readonly string[]>> = Object.freeze({
  text: CURATOR_ARGV,
  structured: Object.freeze([...argvOf('3'), '--json-schema', JSON.stringify(REPLY_SCHEMA)]),
});

/**
 * `claude auth status` prints JSON. Only exit 1 with `"loggedIn": false` says that no one is signed in. The output can
 * name an account, so it is never kept.
 */
function claudeSignedOut(exitCode: number, stdout: string): boolean {
  if (exitCode !== 1) return false;
  try {
    const status: unknown = JSON.parse(stdout);
    return typeof status === 'object' && status !== null && 'loggedIn' in status && status.loggedIn === false;
  } catch {
    return false;
  }
}

/** The row that the model call runs when its caller names none. */
export const CLAUDE_CODE: Runner = Object.freeze({
  agent: 'claude-code',
  program: 'claude',
  title: 'Claude Code',
  company: 'Anthropic',
  minVersion: MIN_CLAUDE_VERSION,
  versionOf: parseVersion,
  formOf: answerFormOf,
  args: ({ form, model }: RunnerCall) => ok(model === undefined ? CLAUDE_ARGV[form] : [...CLAUDE_ARGV[form], '--model', model]),
  answerSchema: null,
  defaultModel: null,
  env: Object.freeze({
    configDirVariable: NAMES.claudeConfigDirEnv,
    /** The two switches that keep instruction files and automatic memory out of the model call. */
    switches: Object.freeze({ CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }),
  }),
  signIn: Object.freeze({ by: 'answer' }),
  // A model call shows a sign-out in its answer. Only a choice asks first.
  choiceCheck: Object.freeze({ args: Object.freeze(['auth', 'status']), signedOut: claudeSignedOut }),
  output: Object.freeze({ isToolLine: () => false, read: readEnvelope }),
  // The last day of the measured calls that the daily estimate comes from.
  liveTested: '2026-12-28',
});

// ---- Codex ----

/** The features of Codex that a model call turns off. The names are those of the feature list of 0.178.0. */
export const CODEX_FEATURES_OFF: readonly string[] = Object.freeze([
  'hooks', 'shell_tool', 'unified_exec', 'plugins', 'apps', 'image_generation', 'multi_agent', 'goals', 'browser_use',
  'computer_use', 'view_image', 'tool_suggest', 'sleep_tool', 'daemon_auto_start',
]);

/**
 * The arguments before the model. No stored session, no config file, no rule file, a sandbox that can only read, no
 * web search, no instruction file of a project, no MCP server, no update check and no analytics. The fixed
 * instructions go as developer instructions; the events reach the model only on stdin.
 */
const CODEX_ARGV: readonly string[] = Object.freeze([
  'exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
  '--sandbox', 'read-only', '--color', 'never',
  ...CODEX_FEATURES_OFF.flatMap(feature => ['--disable', feature]),
  '-c', 'web_search="disabled"',
  '-c', 'project_doc_max_bytes=0',
  '-c', 'mcp_servers={}',
  '-c', 'check_for_update_on_startup=false',
  '-c', 'analytics.enabled=false',
  // A JSON string is a TOML string too, which is what `-c` reads.
  '-c', `developer_instructions=${JSON.stringify(SYSTEM_PROMPT)}`,
]);

/** `codex --version` prints the name `codex-cli` before the number. */
function codexVersion(output: string): string | undefined {
  const [name, version, ...rest] = output.split('\n', 1)[0]?.trim().split(' ') ?? [];
  return name === 'codex-cli' && version !== undefined && rest.length === 0 ? parseVersion(version) : undefined;
}

const CODEX_STATUS: StatusCommand = Object.freeze({
  args: Object.freeze(['login', 'status']),
  signedOut: (exitCode: number, stdout: string, stderr: string) => exitCode === 1 && `${stdout}\n${stderr}`.includes('Not logged in'),
});

export const CODEX_DRAFT: RunnerDraft = Object.freeze({
  agent: 'codex',
  program: 'codex',
  title: 'Codex',
  company: 'OpenAI',
  minVersion: '0.180.0',
  versionOf: codexVersion,
  formOf: () => 'structured',
  // The last argument `-` makes Codex read the prompt from stdin.
  args: ({ model, schemaFile }: RunnerCall) => model === undefined
    ? err('BAD_INPUT')
    : ok([...CODEX_ARGV, '-m', model, '--output-schema', schemaFile, '-']),
  answerSchema: JSON.stringify(STRICT_REPLY_SCHEMA),
  defaultModel: 'gpt-6-luna',
  env: Object.freeze({ configDirVariable: NAMES.codexHomeEnv, switches: Object.freeze({}) }),
  signIn: Object.freeze({ by: 'status', ...CODEX_STATUS }),
  choiceCheck: CODEX_STATUS,
  output: Object.freeze({ isToolLine: isCodexToolLine, read: readCodexOutput }),
});

// ---- Pi ----

/**
 * The arguments before the provider and the model: one JSON run with no stored session, no tool, no extension, no MCP
 * server, no skill, no context file, no prompt template, no theme, no trust in project files and no network use of its
 * own. The events reach the model only on stdin, which Pi takes as the first prompt. No live test ran.
 */
const PI_ARGV: readonly string[] = Object.freeze([
  '-p', '--mode', 'json', '--no-session', '--no-tools', '--no-extensions', '--no-mcp', '--no-skills', '--no-context-files',
  '--no-prompt-templates', '--no-themes', '--no-approve', '--offline',
  '--system-prompt', SYSTEM_PROMPT,
]);

/** Pi has no default: the call names its provider and its model, or nothing starts. */
function piArgs({ provider, model }: RunnerCall): ShellResult<readonly string[]> {
  // A name has the form of a model id, so it is never read as a flag.
  const named = parseCuratorModel(provider);
  if (!named.ok || model === undefined) return err('BAD_INPUT');
  return ok([...PI_ARGV, '--provider', named.value, '--model', model]);
}

export const PI_DRAFT: RunnerDraft = Object.freeze({
  agent: 'pi',
  program: 'pi',
  title: 'Pi',
  company: 'Earendil Works',
  // The newest release in the changelog of Pi on 2026-12-30. No live test ran with it.
  minVersion: '1.12.0',
  versionOf: parseVersion,
  formOf: () => 'text',
  args: piArgs,
  answerSchema: null,
  defaultModel: null,
  env: Object.freeze({
    configDirVariable: 'PI_CODING_AGENT_DIR',
    switches: Object.freeze({ PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1' }),
  }),
  signIn: Object.freeze({ by: 'answer' }),
  // The provider of Pi can be any company, so only a user chooses it.
  choiceCheck: null,
  output: Object.freeze({ isToolLine: isPiToolLine, read: readPiOutput }),
});

/** The programs that curation starts, in the order of a choice. */
export const RUNNERS: readonly Runner[] = Object.freeze([CLAUDE_CODE]);

/** The row of an agent in `table`, or `undefined` for an agent with no row. */
export function runnerOf(agent: string, table: readonly Runner[] = RUNNERS): Runner | undefined {
  return table.find(row => row.agent === agent);
}
