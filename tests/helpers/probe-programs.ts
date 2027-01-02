// The real agent programs of a probe: where they are, how one is started, and the tool calls that the model server gives
// them. A probe installs none: the person puts the ones that it names into the folder that ARCHIVE_PROOF_DIR names.
// All text is invented.
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { expect } from 'vitest';
import { assertScratchPath } from './agent-scratch.js';
import type { Exit, Running, Scratch } from './agent-scratch.js';
import type { ModelCall } from './fake-model.js';

const PROGRAM_FILES = {
  opencode1: 'oc1/node_modules/opencode-darwin-arm64/bin/opencode',
  opencode2: 'oc2/node_modules/@opencode/cli-darwin-arm64/bin/opencode',
  goose: 'goose/goose',
  cline: 'cline/node_modules/@cline/cli-darwin-arm64/bin/cline',
  // The folder inside the release file of Crush is not checked. If the file has another layout, correct this line.
  crush: 'crush/crush_1.2.1_Darwin_arm64/crush',
  // The program of a Python environment that is made at `aider`.
  aider: 'aider/bin/aider',
} as const;

export type ProgramName = keyof typeof PROGRAM_FILES;
export type Programs<N extends ProgramName = ProgramName> = Readonly<Record<N | 'folder', string>>;
export const OPENCODE_GOOSE = ['opencode1', 'opencode2', 'goose'] as const;

/** The full paths of the programs that a probe names, or an error of one line that says what is missing. */
export function probePrograms<N extends ProgramName>(
  names: readonly N[], env: NodeJS.ProcessEnv = process.env,
): Programs<N> {
  const named = env['ARCHIVE_PROOF_DIR'];
  if (named === undefined || named === '') {
    throw new Error('Set ARCHIVE_PROOF_DIR to the folder that holds the programs of the probe.');
  }
  if (!isAbsolute(named)) throw new Error('ARCHIVE_PROOF_DIR must be a full path.');
  // Before the first look into it: a program of the person is never one of a probe.
  assertScratchPath(named);
  const missing = names.map(name => PROGRAM_FILES[name])
    .filter(file => statSync(join(named, file), { throwIfNoEntry: false })?.isFile() !== true);
  if (missing.length > 0) throw new Error(`ARCHIVE_PROOF_DIR has no program file at: ${missing.join(', ')}`);
  // A process list shows real paths.
  const folder = realpathSync(named);
  return Object.fromEntries([
    ['folder', folder], ...names.map(name => [name, join(folder, PROGRAM_FILES[name])]),
  ]) as Programs<N>;
}

export const START_LIMIT_MS = 90_000;
export const MODEL_ID = 'invented-model';
/** The model of each OpenCode run, as its settings name it. */
export const OPENCODE_MODEL = `invented/${MODEL_ID}`;

export const OPENCODE_SWITCHES: Readonly<Record<string, string>> = {
  OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
};

/** The programs want a key, and the model server checks none. So it is a new value of each test process. */
const UNCHECKED_KEY = randomUUID();

/** The settings of a provider that is the model server, in the form of each line. */
export const openCodeSettings = (program: 'opencode1' | 'opencode2', url: string): Readonly<Record<string, unknown>> => {
  const models = { [MODEL_ID]: { name: 'Invented' } };
  const reach = { baseURL: url, apiKey: UNCHECKED_KEY };
  return program === 'opencode1'
    ? { provider: { invented: { npm: '@ai-sdk/openai-compatible', name: 'Invented', options: reach, models } } }
    : { providers: { invented: { name: 'Invented', package: '@opencode/ai/providers/openai-compatible', settings: reach, models } } };
};

export const gooseVariables = (url: string): Readonly<Record<string, string>> => ({
  GOOSE_PROVIDER: 'openai', GOOSE_MODEL: MODEL_ID, OPENAI_API_KEY: UNCHECKED_KEY, OPENAI_HOST: new URL(url).origin,
  GOOSE_DISABLE_KEYRING: '1', GOOSE_DISABLE_SESSION_NAMING: 'true', GOOSE_TELEMETRY_ENABLED: 'false',
  OTEL_SDK_DISABLED: 'true',
});

/** No client server, no metrics and no update of the provider list. Crush has no switch for its look for a new release. */
export const CRUSH_SWITCHES: Readonly<Record<string, string>> = {
  CRUSH_CLIENT_SERVER: 'false', CRUSH_DISABLE_METRICS: '1', CRUSH_DISABLE_PROVIDER_AUTO_UPDATE: '1', DO_NOT_TRACK: '1',
};

/** The settings of Crush with the model server as its only provider. Their form is read from the sources. */
export const crushSettings = (url: string): Readonly<Record<string, unknown>> => ({
  options: { disable_metrics: true, disable_provider_auto_update: true, disable_default_providers: true },
  providers: {
    invented: {
      type: 'completions', base_url: url, api_key: UNCHECKED_KEY,
      models: [{ id: MODEL_ID, name: 'Invented', context_window: 100_000, default_max_tokens: 1_000 }],
    },
  },
  models: { large: { provider: 'invented', model: MODEL_ID }, small: { provider: 'invented', model: MODEL_ID } },
});

/** The words of one headless run of Crush. */
export const crushRun = (prompt: string, ...more: readonly string[]): readonly string[] =>
  ['run', '--quiet', ...more, '--model', `invented/${MODEL_ID}`, prompt];

/** No hub, no update and no telemetry. A headless run stops in a folder that is not trusted. */
export const CLINE_SWITCHES: Readonly<Record<string, string>> = {
  CLINE_SESSION_BACKEND_MODE: 'local', CLINE_NO_AUTO_UPDATE: '1', CLINE_TELEMETRY_DISABLED: '1', DO_NOT_TRACK: '1',
  CLINE_TRUST_WORKSPACE: '1',
};

/** The words that set the model server as the provider of Cline. */
export const clineAuth = (url: string): readonly string[] =>
  ['auth', '-p', 'openai-compatible', '-k', UNCHECKED_KEY, '-b', url, '-m', MODEL_ID];

/** `LITELLM_LOCAL_MODEL_COST_MAP` keeps the library of the models from the download of its own price list. */
export const aiderVariables = (url: string): Readonly<Record<string, string>> => ({
  OPENAI_API_BASE: url, OPENAI_API_KEY: UNCHECKED_KEY, LITELLM_LOCAL_MODEL_COST_MAP: 'True',
});

/** The words of each start of Aider: one model, no question, and nothing that it loads from the network. */
export const aiderArgs = (...more: readonly string[]): readonly string[] => [
  '--model', `openai/${MODEL_ID}`, '--weak-model', `openai/${MODEL_ID}`, '--edit-format', 'diff', '--yes-always',
  '--no-analytics', '--no-check-update', '--no-show-release-notes', '--no-show-model-warnings', '--no-detect-urls',
  '--no-suggest-shell-commands', '--no-auto-lint', '--map-tokens', '0', '--no-pretty', '--no-fancy-input', ...more,
];

/** Give a scratch home what keeps Aider off the network, and an invented name for its commits. */
export function aiderHome(home: string): void {
  assertScratchPath(home);
  const caches = join(home, '.aider', 'caches');
  mkdirSync(caches, { recursive: true });
  // A fresh price list stops the download of one. That it must not be empty is read from the sources.
  const prices = {
    [`openai/${MODEL_ID}`]: {
      max_input_tokens: 100_000, max_output_tokens: 1_000, input_cost_per_token: 0, output_cost_per_token: 0,
      litellm_provider: 'openai', mode: 'chat',
    },
  };
  writeFileSync(join(caches, 'model_prices_and_context_window.json'), `${JSON.stringify(prices)}\n`);
  writeFileSync(join(home, '.gitconfig'),
    '[user]\n\tname = Invented Person\n\temail = invented@example.invalid\n[commit]\n\tgpgSign = false\n');
}

const call = (id: string, name: string, args: Readonly<Record<string, unknown>>): ModelCall =>
  ({ id, name, args: JSON.stringify(args) });

/**
 * A headless run of Cline with no `--auto-approve false` approves each tool, and has one tool more, which ends the run.
 * That its fields are these is inferred.
 */
export const clineEndCall = (id: string): ModelCall =>
  call(id, 'submit_and_exit', { summary: 'Invented summary.', verified: true });

/** The programs that the model server can give a tool call. Aider has no tools. */
export type ToolProgram = Exclude<ProgramName, 'aider'>;

/** A call of the shell tool of a program. The names and fields are read from the sources, and no run showed them yet. */
export function shellCall(program: ToolProgram, id: string, command: string): ModelCall {
  switch (program) {
    case 'opencode1':
    case 'crush':
      return call(id, 'bash', { command, description: 'An invented command' });
    case 'cline':
      return call(id, 'run_commands', { commands: [command] });
    case 'opencode2':
    case 'goose':
      return call(id, 'shell', { command });
    default: {
      const unreachable: never = program;
      return unreachable;
    }
  }
}

/**
 * A call that reads one file. Goose has no tool for this, so it uses its shell. The names and fields are read from the
 * sources, and no run showed them yet.
 */
export function readCall(program: ToolProgram, id: string, path: string): ModelCall {
  switch (program) {
    case 'goose': return shellCall(program, id, `cat '${path}'`);
    case 'cline': return call(id, 'read_files', { files: [{ path }] });
    case 'crush': return call(id, 'view', { file_path: path });
    case 'opencode1': return call(id, 'read', { filePath: path });
    case 'opencode2': return call(id, 'read', { path });
    default: {
      const unreachable: never = program;
      return unreachable;
    }
  }
}

/**
 * A relay between this process and a terminal, for a program that wants one. It answers the two questions of such a
 * program about the terminal. Returns the file of the script, which `/usr/bin/expect` runs with the program.
 */
export function terminalRelay(folder: string): string {
  const relay = join(folder, 'relay.exp');
  writeFileSync(relay, [
    'set stty_init "rows 50 columns 160"', 'set timeout 150', 'spawn -noecho {*}$argv', 'set pty $spawn_id', 'expect {',
    '  -i $pty -re {\\x1b\\[6n} { send -i $pty "\\x1b\\[1;1R"; exp_continue }',
    '  -i $pty -re {\\x1b\\[c} { send -i $pty "\\x1b\\[?62;22c"; exp_continue }',
    '  -i $pty -re {.+?(?=\\x1b)} { exp_continue }',
    '  -i $user_spawn_id -re {.+} { send -i $pty -- $expect_out(0,string); exp_continue }',
    '  -i $pty eof {}', '}', '',
  ].join('\n'));
  return relay;
}

/** The text of a screen of a terminal, with each control sequence as a space. */
export const plainScreen = (screen: string): string => screen.replace(/\x1b\[[0-9;?<>=$ "]*[a-zA-Z~]/gu, ' ');

/** A reader takes a closed database only when its last change is older than 50 ms. The product tries again later. */
const SETTLE_MS = 200;

export type Started = Exit & { readonly args: readonly string[] };

/** The starts of one suite. Each has the time limit, and `ended` keeps how each one ended. */
export function startsOf(scratch: Scratch) {
  const ended: Started[] = [];
  /** A run that the caller feeds and waits for. */
  const start = (
    file: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd: string,
  ): { readonly child: Running['child']; readonly exit: Promise<Started> } => {
    const running = scratch.start(file, args, { env, cwd, timeoutMs: START_LIMIT_MS });
    const exit = running.exit.then(async done => {
      const started = { ...done, args };
      ended.push(started);
      await new Promise(settled => setTimeout(settled, SETTLE_MS));
      return started;
    });
    return { child: running.child, exit };
  };
  /** A run that gets `input` and then no more of it. */
  const run = (
    file: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd: string, input?: string,
  ): Promise<Started> => {
    const started = start(file, args, env, cwd);
    started.child.stdin?.end(input);
    return started.exit;
  };
  return { start, run, ended };
}

/** Each start ended with 0. The message holds the end of the error output of each one that did not. */
export function expectNormalEnds(ended: readonly Started[]): void {
  const wrong = ended.filter(one => one.status !== 0)
    .map(one => `${one.args.join(' ')}: ${one.status ?? one.signal}: ${one.stderr.slice(-800)}`);
  expect(ended.map(one => one.status), wrong.join('\n')).toEqual(ended.map(() => 0));
}
