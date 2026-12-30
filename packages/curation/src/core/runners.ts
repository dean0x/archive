import { NAMES, ok } from '@internal/contract';
import { SYSTEM_PROMPT } from './curator-io.js';
import { readEnvelope } from './envelope.js';
import type { RunOutput } from './envelope.js';
import type { ShellResult } from './errors.js';
import { MIN_CLAUDE_VERSION, answerFormOf, parseVersion } from './install.js';
import type { AnswerForm } from './install.js';
import { REPLY_SCHEMA } from './reply-schema.js';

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

/** How a signed-out program shows: in its answer, or by a status command that runs before the model call. */
export type SignInCheck =
  | { readonly by: 'answer' }
  | { readonly by: 'status'; readonly args: readonly string[]; readonly signedOut: (exitCode: number, words: string) => boolean };

/** How the output of the program is read. */
export interface OutputReader {
  /** True for a line that shows a tool at work. The child ends at once and its answer is discarded. */
  readonly isToolLine: (line: string) => boolean;
  /** The answer and the token counts of the whole output. A null exit code means a signal stopped the child. */
  readonly read: (stdout: string, exitCode: number | null, asked: Pick<RunnerCall, 'model' | 'provider'>) => RunOutput;
}

export type RunnerAgent = 'claude-code' | 'codex' | 'pi';

export interface RunnerDraft {
  readonly agent: RunnerAgent;
  /** The command that starts the program. */
  readonly program: string;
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

const CLAUDE_CODE: Runner = Object.freeze({
  agent: 'claude-code',
  program: 'claude',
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
  output: Object.freeze({ isToolLine: () => false, read: readEnvelope }),
  liveTested: '2026-12-17',
});

/** The programs that curation starts. */
export const RUNNERS: readonly Runner[] = Object.freeze([CLAUDE_CODE]);

/** The row of an agent, or `undefined` for an agent with no row. */
export function runnerOf(agent: string): Runner | undefined {
  return RUNNERS.find(row => row.agent === agent);
}
