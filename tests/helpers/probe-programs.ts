// The real OpenCode and Goose of a probe: where their programs are, how one is started, and the tool calls that the
// model server gives them. A probe installs neither: the person puts them into the folder that ARCHIVE_PROOF_DIR names.
// All text is invented.
import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { expect } from 'vitest';
import { assertScratchPath } from './agent-scratch.js';
import type { Exit, Scratch } from './agent-scratch.js';
import type { ModelCall } from './fake-model.js';

const PROGRAM_FILES = {
  opencode1: 'oc1/node_modules/opencode-darwin-arm64/bin/opencode',
  opencode2: 'oc2/node_modules/@opencode/cli-darwin-arm64/bin/opencode',
  goose: 'goose/goose',
} as const;

export type ProgramName = keyof typeof PROGRAM_FILES;
export type Programs = Readonly<Record<ProgramName | 'folder', string>>;

/** The full paths of the three programs, or an error of one line that says what is missing. */
export function probePrograms(env: NodeJS.ProcessEnv = process.env): Programs {
  const named = env['ARCHIVE_PROOF_DIR'];
  if (named === undefined || named === '') {
    throw new Error('Set ARCHIVE_PROOF_DIR to the folder that holds the OpenCode and Goose programs.');
  }
  if (!isAbsolute(named)) throw new Error('ARCHIVE_PROOF_DIR must be a full path.');
  // Before the first look into it: a program of the person is never one of a probe.
  assertScratchPath(named);
  const missing = Object.values(PROGRAM_FILES)
    .filter(file => statSync(join(named, file), { throwIfNoEntry: false })?.isFile() !== true);
  if (missing.length > 0) throw new Error(`ARCHIVE_PROOF_DIR has no program file at: ${missing.join(', ')}`);
  // A process list shows real paths.
  const folder = realpathSync(named);
  const at = (name: ProgramName): string => join(folder, PROGRAM_FILES[name]);
  return { folder, opencode1: at('opencode1'), opencode2: at('opencode2'), goose: at('goose') };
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

const call = (id: string, name: string, args: Readonly<Record<string, unknown>>): ModelCall =>
  ({ id, name, args: JSON.stringify(args) });

/** A call of the shell tool of a program. The names and fields are read from the sources, and no run showed them yet. */
export const shellCall = (program: ProgramName, id: string, command: string): ModelCall =>
  (program === 'opencode1' ? call(id, 'bash', { command, description: 'An invented command' })
    : call(id, 'shell', { command }));

/**
 * A call that reads one file. Goose has no tool for this, so it uses its shell. The names and fields are read from the
 * sources, and no run showed them yet.
 */
export function readCall(program: ProgramName, id: string, path: string): ModelCall {
  if (program === 'goose') return shellCall(program, id, `cat '${path}'`);
  return call(id, 'read', program === 'opencode1' ? { filePath: path } : { path });
}

export type Started = Exit & { readonly args: readonly string[] };

/** The starts of one suite. Each has the time limit, and `ended` keeps how each one ended. */
export function startsOf(scratch: Scratch) {
  const ended: Started[] = [];
  const run = async (
    file: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd: string,
  ): Promise<Started> => {
    const exit = { ...await scratch.run(file, args, { env, cwd, timeoutMs: START_LIMIT_MS }), args };
    ended.push(exit);
    return exit;
  };
  return { run, ended };
}

/** Each start ended with 0. The message holds the end of the error output of each one that did not. */
export function expectNormalEnds(ended: readonly Started[]): void {
  const wrong = ended.filter(one => one.status !== 0)
    .map(one => `${one.args.join(' ')}: ${one.status ?? one.signal}: ${one.stderr.slice(-800)}`);
  expect(ended.map(one => one.status), wrong.join('\n')).toEqual(ended.map(() => 0));
}
