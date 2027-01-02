import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, normalize, parse, relative, sep } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { settingEnvKey, settingsOnlyVariables } from '../agents/settings-places.js';
import { AGENT_TABLE, activeVariables, isHomePath } from '../agents/table.js';
import type { AgentTable } from '../agents/table.js';
import { raiseWake } from '../agents/wake.js';
import { system } from '../system.js';
import { workerPidState } from './pid.js';

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const COPIED = ['PATH', 'HOME', 'TMPDIR', 'LANG', NAMES.claudeProjectDirEnv, NAMES.claudeConfigDirEnv] as const;

/** Only a worker that starts a successor can pass this state. */
export const EXTRA_WAKE_ENV = 'ARCHIVE_EXTRA_WAKE';
export type ExtraWake = 'free' | 'owed' | 'used';

export function parseExtraWake(word: unknown): ExtraWake {
  return word === 'owed' || word === 'used' ? word : 'free';
}

export type SpawnFunction = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

/** What a worker may do for the reason of its start. Only an active agent is read or changed. */
export interface StartRights {
  readonly readsSessions: boolean;
  readonly changesSettings: boolean;
  /** It makes `agents.json` and puts the project on the list of this machine. */
  readonly writesDecision: boolean;
}

const SERVER_RIGHTS = Object.freeze({ readsSessions: true, changesSettings: true, writesDecision: false });
const RIGHTS = Object.freeze({
  hook: Object.freeze({ readsSessions: true, changesSettings: true, writesDecision: true }),
  command: Object.freeze({ readsSessions: true, changesSettings: true, writesDecision: true }),
  server: SERVER_RIGHTS,
  watch: SERVER_RIGHTS,
  tool: Object.freeze({ readsSessions: true, changesSettings: false, writesDecision: false }),
}) satisfies Readonly<Record<string, StartRights>>;

/** Who started a worker. An MCP server can request one extra scan with `watch`. */
export type StartReason = keyof typeof RIGHTS;

/** The reason in the variable of a worker. A missing or unknown word is `tool`, which has the least rights. */
export function parseStartReason(word: unknown): StartReason {
  return typeof word === 'string' && Object.hasOwn(RIGHTS, word) ? word as StartReason : 'tool';
}

export function startRights(reason: StartReason): StartRights {
  return RIGHTS[reason];
}

export interface SpawnWorkerOptions {
  /** The absolute path of the bin that the hook runs. The worker is the same file with an internal command. */
  readonly entry: string;
  /** The environment of the hook parent. Only the allow list is copied. */
  readonly env: NodeJS.ProcessEnv;
  readonly reason: StartReason;
  readonly extraWake?: ExtraWake;
  readonly execPath?: string;
  readonly spawn?: SpawnFunction;
  readonly table?: AgentTable;
  /** Folders to try as the working directory, in order. The first one outside the project folder wins. */
  readonly outside?: readonly string[];
}

/**
 * The env of the worker: the allow list of contract 9.1b, the variables that move the sessions of the active agents,
 * the start reason, and nothing else.
 */
export function workerEnv(
  source: NodeJS.ProcessEnv, root: string, reason: StartReason, table: AgentTable = AGENT_TABLE,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of [...COPIED, ...system.workerVariables]) {
    const value = source[key];
    if (typeof value === 'string' && value !== '' && !value.includes('\0')) env[key] = value;
  }
  // A bad value must not select the default place. Only a real empty value can do that.
  const pathValue = (value: string): string => value === '' || isHomePath(value) ? value : 'invalid-path';
  for (const name of activeVariables(table)) {
    const value = source[name];
    if (value !== undefined && !COPIED.some(key => key === name)) env[name] = pathValue(value);
  }
  for (const name of settingsOnlyVariables(table)) {
    const key = settingEnvKey(name);
    const value = source[name] ?? source[key];
    if (value !== undefined) env[key] = pathValue(value);
  }
  const consentPath = source[NAMES.consentFileEnv];
  if (consentPath !== undefined) env[NAMES.consentFileEnv] = consentPath.includes('\0') ? '' : consentPath;
  env[NAMES.internalEnv] = '1';
  env[NAMES.projectRootEnv] = root;
  env[NAMES.startReasonEnv] = reason;
  return env;
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function outsideFolder(root: string, candidates: readonly string[]): string | undefined {
  return candidates.find(path => {
    try {
      return isAbsolute(path) && !CONTROL.test(path) && statSync(path).isDirectory() && !isInside(root, path);
    } catch {
      return false;
    }
  });
}

/**
 * Start the detached capture worker (contract 9.1b): shell false, ignored stdio, a working directory outside the
 * project, then unref. Argv holds only the internal command name. A failure is a result, never a throw.
 */
export function spawnWorker(p: ProjectRef, options: SpawnWorkerOptions): Result<void> {
  const { entry } = options;
  if (!isAbsolute(entry) || normalize(entry) !== entry || CONTROL.test(entry)) return err('BAD_INPUT');
  const cwd = outsideFolder(p.root, options.outside ?? [tmpdir(), homedir(), parse(process.execPath).root]);
  if (cwd === undefined) return err('IO_ERROR');
  try {
    const run: SpawnFunction = options.spawn ?? ((command, args, spawnOptions) => nodeSpawn(command, [...args], spawnOptions));
    const env = workerEnv(options.env, p.root, options.reason, options.table);
    if (options.extraWake === 'owed' || options.extraWake === 'used') env[EXTRA_WAKE_ENV] = options.extraWake;
    const child = run(
      options.execPath ?? process.execPath,
      ['--disable-warning=ExperimentalWarning', entry, NAMES.captureWorkerCommand],
      { shell: false, detached: true, stdio: 'ignore', windowsHide: true, cwd, env },
    );
    // A start that fails later must not raise an unhandled error in the hook parent.
    child.on('error', () => undefined);
    child.unref();
    return ok(undefined);
  } catch {
    return err('IO_ERROR');
  }
}

export interface WakeOptions {
  /** The environment of the process that asks. */
  readonly env: NodeJS.ProcessEnv;
  /** The bin that the worker runs. With none, only the flag is raised. */
  readonly entry?: string | undefined;
  readonly table?: AgentTable;
  readonly spawn?: SpawnFunction;
}

/**
 * Ask for the new text of other agents, for a process that serves one of them: raise the wake flag, and start a worker
 * if none is alive. A flag or a start that fails is left to the next one. The project of such a process comes from its
 * folder only, so no other folder name goes to the worker.
 */
export function wakeReader(p: ProjectRef, reason: StartReason, { env, entry, table, spawn }: WakeOptions): void {
  raiseWake(p);
  const worker = workerPidState(p);
  // A worker that runs finds the flag.
  if ((worker.ok && worker.value === 'alive') || entry === undefined) return;
  const { [NAMES.claudeProjectDirEnv]: _ignored, ...rest } = env;
  spawnWorker(p, {
    entry, env: rest, reason, ...(table === undefined ? {} : { table }), ...(spawn === undefined ? {} : { spawn }),
  });
}
