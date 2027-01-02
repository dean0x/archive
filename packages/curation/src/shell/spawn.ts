import { execFileSync, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess, SpawnOptions, SpawnSyncOptions, SpawnSyncReturns } from 'node:child_process';
import { dirname, join, win32 } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { MAX_INPUT_CHARS, MAX_STDOUT_BYTES, parseCheckOutput, parseCuratorOutput } from '../core/curator-io.js';
import type { CheckReply, PackedBatch } from '../core/curator-io.js';
import { costsNoSlot, costsNothing } from '../core/daily-budget.js';
import { UNKNOWN_USAGE } from '../core/envelope.js';
import type { TokenUsage } from '../core/envelope.js';
import { logCuratorCall } from './errlog.js';
import { curationErr, refusalsIn, refused } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { isPhysicalPath, versionAtLeast, windowsDirectory } from '../core/install.js';
import type { InstallRecord } from '../core/install.js';
import type { Refusals } from '../core/refusal.js';
import { CLAUDE_CODE, CURATOR_ARGV } from '../core/runners.js';
import type { Runner, RunnerCall, SignInCheck, StatusCommand } from '../core/runners.js';
import type { CuratorDelta } from '../core/schema.js';
import { createWorkFile, createWorkFolder, inspectTempRoot, removeWorkFolder, withUmask } from './fsguard.js';
import type { FileIdentity } from './fsguard.js';
import { randomSuffix } from './guarded-file.js';
import { SYSTEMS } from '../core/system.js';
import type { SystemName } from '../core/system.js';
import { SYSTEM, checkOutside, envValue, programSearchPath, safeConfigDirectory, safeSearchPath } from './executable.js';
import type { FolderArchive } from './executable.js';
import { validateExecutable } from './install.js';
import type { EnvMap } from './install.js';
import { readCuratorModel } from './model-config.js';
import { archive as realArchive, noStages } from './ports.js';
import { DEFAULT_BUSY_MS } from './purge.js';
import type { ArchivePort } from './ports.js';

// The one place that starts a model program: the version probe and the model call. The row of the program in the
// runner table holds its arguments, its switches and its reader. Every start passes the trusted-record check first,
// uses only the path of the validated record, and gets an environment of named variables. The model child runs with
// no tool, no hook and no project setting, in a new private folder outside the project. The call log holds only the
// start time, token counts, result code and the fixed names of failed checks.

/** The model call stops after this long: a termination signal first, then a forced stop after the grace time. */
export const CHILD_TIMEOUT_MS = 180_000;
export const CHILD_KILL_GRACE_MS = 5_000;

const PROBE_MAX_OUTPUT = 4_096;
// Two attempts and two waits leave time for the worker to release the claim.
const WINDOWS_TREE_STOP_MS = 3_000;
const WINDOWS_STOP_GRACE_MS = 3_000;
const PRIVATE_UMASK = 0o077;
const FOLDER_PREFIX = 'curation-';
/** The file of the answer form in the working folder, for a program that reads it from a file. */
const SCHEMA_FILE = 'answer-schema.json';
const SUFFIX = /^[A-Za-z0-9]{1,64}$/u;

/** Use the system default if all temp variables are absent or empty. Linux often has no `TMPDIR`. */
function tempRoot(source: EnvMap, system: SystemName): string {
  const row = SYSTEMS[system];
  for (const key of row.tempVariables) {
    const value = envValue(source, key, system);
    if (value !== undefined && value !== '') return system === 'windows' ? windowsDirectory(value) : value;
  }
  return row.defaultTempRoot;
}

function tempEnv(root: string, system: SystemName): Record<string, string> {
  return Object.fromEntries(SYSTEMS[system].tempVariables.map(key => [key, root]));
}

const startOptions = { shell: false, ...(SYSTEM === 'windows' ? { windowsHide: true } : {}) } as const;

export { CURATOR_ARGV };

/** The check of the trusted record of the program that runs. */
export type TrustedCheck = (p: ProjectRef) => Result<InstallRecord>;

/**
 * Pass only the named variables. The child never gets a credential, a token or an endpoint from the parent.
 * Check the search path and the optional config folder first. On Windows, `TEMP` and `TMP` use one checked folder.
 */
export function programEnv(
  p: Pick<ProjectRef, 'root'>, archive: FolderArchive, source: EnvMap, configDirVariable: string, system = SYSTEM,
): Result<Record<string, string>> {
  const searchPath = safeSearchPath(p, archive, programSearchPath(source, system), system);
  if (!searchPath.ok) return searchPath;
  const env: Record<string, string> = { PATH: searchPath.value };
  for (const key of SYSTEMS[system].childVariables) {
    const value = envValue(source, key, system);
    if (typeof value === 'string' && value !== '' && !value.includes('\0')) env[key] = value;
  }
  const config = safeConfigDirectory(p, archive, envValue(source, configDirVariable, system), system);
  if (config !== undefined) env[configDirVariable] = config;
  env[NAMES.internalEnv] = '1';
  if (system !== 'windows') return ok(env);
  const temp = safeConfigDirectory(p, archive, tempRoot(source, system), system);
  return temp === undefined ? err('UNTRUSTED_FILE') : ok({ ...env, ...tempEnv(temp, system) });
}

// ---- the version probe ----

/** Runs `<executable> --version` for the trusted executable of the project and returns what it printed. */
export type VersionRunner = (p: ProjectRef) => Result<string>;

export interface VersionDeps {
  readonly archive: Pick<ArchivePort, 'projectFolders' | 'readAnchorSibling'>;
  /** Only the variables of the base environment are read from it. */
  readonly env: () => EnvMap;
  /** The default is the row of Claude Code. */
  readonly runner?: Runner;
  /** The default is `validateExecutable`. */
  readonly trusted?: TrustedCheck;
}

/**
 * Run `--version` in the folder of the checked program. Limit the time and the size of the reply.
 * At a limit, only the program itself stops, not a child of it. This is the same on all systems.
 */
export function probeVersion(path: string, env: NodeJS.ProcessEnv): Result<string> {
  try {
    const stdout = execFileSync(path, ['--version'], {
      cwd: dirname(path), env, ...startOptions, timeout: SYSTEMS[SYSTEM].probeMs,
      killSignal: 'SIGKILL', maxBuffer: PROBE_MAX_OUTPUT, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8',
    });
    return ok(stdout);
  } catch {
    return err('IO_ERROR');
  }
}

/**
 * Check the record and the child environment before the probe. Refuse a search path with no safe folder.
 * Start the recorded file directly outside the project, with the recursion guard set.
 */
export function createVersionRunner(deps: VersionDeps): VersionRunner {
  const runner = deps.runner ?? CLAUDE_CODE;
  const check = deps.trusted ?? ((p: ProjectRef) => validateExecutable(p, deps));
  return p => {
    const trusted = check(p);
    if (!trusted.ok) return trusted;
    const { path } = trusted.value;
    const env = programEnv(p, deps.archive, deps.env(), runner.env.configDirVariable);
    if (!env.ok) return env;
    return probeVersion(path, env.value);
  };
}

// ---- the sign-in check ----

/**
 * Ask the program by its status command whether it is signed in. The command has the limits of the version probe and
 * no input, and it starts by argv with no shell. A program with no such command passes: its answer says it.
 * At a limit, only the program itself stops, not a child of it. This is the same on all systems.
 */
function askSignIn(check: SignInCheck, path: string, env: Readonly<Record<string, string>>): ShellResult<void> {
  if (check.by === 'answer') return ok(undefined);
  const done = spawnSync(path, [...check.args], {
    cwd: dirname(path), env, ...startOptions, timeout: SYSTEMS[SYSTEM].probeMs, killSignal: 'SIGKILL', maxBuffer: PROBE_MAX_OUTPUT,
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
  });
  if (done.error !== undefined || done.status === null) return err('IO_ERROR');
  if (done.status === 0) return ok(undefined);
  return check.signedOut(done.status, done.stdout, done.stderr) ? curationErr('CURATION_SIGNED_OUT') : err('IO_ERROR');
}

export interface SignInDeps extends VersionDeps {
  /** A status command to ask in place of the check of the row. */
  readonly status?: StatusCommand;
}

/** The sign-in check alone, for the trusted executable of the project, with the environment of a model call. */
export function createSignInCheck(deps: SignInDeps): (p: ProjectRef) => ShellResult<void> {
  const runner = deps.runner ?? CLAUDE_CODE;
  const check: SignInCheck = deps.status === undefined ? runner.signIn : { by: 'status', ...deps.status };
  const trustedCheck = deps.trusted ?? ((p: ProjectRef) => validateExecutable(p, deps));
  return p => {
    const trusted = trustedCheck(p);
    if (!trusted.ok) return trusted;
    const env = programEnv(p, deps.archive, deps.env(), runner.env.configDirVariable);
    if (!env.ok) return env;
    return askSignIn(check, trusted.value.path, { ...env.value, ...runner.env.switches });
  };
}

// ---- the model call ----

/** The part of a child process that this module uses. A test replaces it with a fake. */
export type ChildLike = Pick<ChildProcess, 'stdin' | 'stdout' | 'kill' | 'on'> &
  Partial<Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode'>>;
export type SpawnChild = (file: string, args: readonly string[], options: SpawnOptions) => ChildLike;
/** Return true only if the stop of the tree is confirmed. */
export type StopTree = (pid: number) => boolean;

/** `set` starts a timer and returns the function that cancels it. */
export interface Timers {
  readonly set: (fn: () => void, ms: number) => () => void;
}

export interface CuratorLimits {
  /** The run time after which the child gets the termination signal. */
  readonly runMs: number;
  /** The time between the termination signal and the forced stop, and between the forced stop and giving up. */
  readonly killMs: number;
}

export interface CuratorDeps {
  readonly archive: Pick<ArchivePort, 'projectFolders' | 'readAnchorSibling' | 'scanSecrets' | 'guardPath'>;
  /** The environment of the call. The default is `process.env`. Use `TMPDIR` on POSIX or `TEMP`, then `TMP`, on Windows. */
  readonly env?: () => EnvMap;
  /** The program of the call. The default is the row of Claude Code. */
  readonly runner?: Runner;
  /** The check of the trusted record of that program. The default is `validateExecutable`. */
  readonly trusted?: TrustedCheck;
  /** The provider of the model, for a program that asks for one. */
  readonly provider?: string;
  readonly version?: VersionRunner;
  readonly spawn?: SpawnChild;
  readonly stopTree?: StopTree;
  readonly timers?: Timers;
  readonly limits?: CuratorLimits;
  /** The name part of the working folder. The default is 8 random bytes in hex. */
  readonly nameSuffix?: () => string;
}

/** The batch that the packer made: the stdin text, and what the reply is bound to. */
export interface CuratorRequest {
  readonly p: ProjectRef;
  /** Admit the call before spawn. A worker gives the same timestamp to the slot and the call log. */
  readonly checkLaunch: () => ShellResult<string | void>;
  /** Check the grant again just before the call log write. */
  readonly canRecord?: () => boolean;
  /** Report an unpaid try after the call log write. Its slot counts only if `freeSlot` is false. */
  readonly refund?: (freeSlot?: boolean) => void;
  readonly batch: Pick<PackedBatch, 'mode' | 'stdin' | 'batch' | 'sentItemIds'>;
}

/** One model call in flight. The caller waits on `result` or stops the child through `stop`. */
export interface CuratorRun {
  /** Settles after the child has exited and its working folder is removed. A stopped call is `CURATION_STALE`. */
  readonly result: Promise<Reply>;
  /**
   * Request a stop. Force a stop after the grace time if the program still runs.
   * Report an error if the program does not close in time or all Windows tree stop attempts fail.
   */
  readonly stop: () => Promise<ShellResult<void>>;
}

interface Resolved {
  readonly archive: CuratorDeps['archive'];
  readonly env: () => EnvMap;
  readonly runner: Runner;
  readonly trusted: TrustedCheck;
  readonly provider: string | undefined;
  readonly version: VersionRunner;
  readonly spawn: SpawnChild;
  readonly stopTree: StopTree;
  readonly timers: Timers;
  readonly limits: CuratorLimits;
  readonly nameSuffix: () => string;
}

export const realTimers: Timers = {
  set: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    return () => clearTimeout(handle);
  },
};

const realSpawn: SpawnChild = (file, args, options) => spawn(file, [...args], options);

/** Start the checked program directly with pipes for the request and answer. On Windows, hide the console. */
export function startProgram(
  path: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, start: SpawnChild = realSpawn,
): ChildLike {
  return start(path, args, { cwd, env, ...startOptions, stdio: ['pipe', 'pipe', 'ignore'] });
}

type SpawnTreeStop = (file: string, args: readonly string[], options: SpawnSyncOptions) =>
  Pick<SpawnSyncReturns<unknown>, 'status' | 'error'>;

function loadedLibraries(): readonly unknown[] {
  const report: NodeJS.ProcessReport & { excludeNetwork?: boolean } = process.report;
  const { excludeEnv, excludeNetwork } = report;
  try {
    report.excludeEnv = true;
    if (excludeNetwork !== undefined) report.excludeNetwork = true;
    const data = report.getReport();
    if ('sharedObjects' in data && Array.isArray(data.sharedObjects)) return data.sharedObjects;
    return [];
  } catch {
    return [];
  } finally {
    report.excludeEnv = excludeEnv;
    if (excludeNetwork !== undefined) report.excludeNetwork = excludeNetwork;
  }
}

function windowsSystemFolder(libraries: readonly unknown[]): string | undefined {
  for (const path of libraries) {
    if (!isPhysicalPath(path, 'windows') || win32.basename(path).toLowerCase() !== 'ntdll.dll') continue;
    const folder = win32.dirname(path);
    if (win32.basename(folder).toLowerCase() === 'system32') return folder;
  }
  return undefined;
}

/** Use the system program to stop the tree. Wait only up to the limit. */
export function stopWindowsTree(libraries = loadedLibraries, start: SpawnTreeStop = spawnSync): StopTree {
  return pid => {
    const folder = windowsSystemFolder(libraries());
    if (folder === undefined) return false;
    const result = start(win32.join(folder, 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
      shell: false, windowsHide: true, stdio: 'ignore', timeout: WINDOWS_TREE_STOP_MS, killSignal: 'SIGKILL',
      cwd: folder, env: { SystemRoot: win32.dirname(folder) },
    });
    return result.error === undefined && result.status === 0;
  };
}

export function defaultCuratorLimits(system: SystemName = SYSTEM): CuratorLimits {
  return { runMs: CHILD_TIMEOUT_MS, killMs: system === 'windows' ? WINDOWS_STOP_GRACE_MS : CHILD_KILL_GRACE_MS };
}

function withDefaults(deps: CuratorDeps): Resolved {
  const env = deps.env ?? (() => process.env);
  const runner = deps.runner ?? CLAUDE_CODE;
  const trusted = deps.trusted ?? ((p: ProjectRef) => validateExecutable(p, deps));
  return {
    archive: deps.archive,
    env,
    runner,
    trusted,
    provider: deps.provider,
    version: deps.version ?? createVersionRunner({ archive: deps.archive, env, runner, trusted }),
    spawn: deps.spawn ?? realSpawn,
    stopTree: deps.stopTree ?? stopWindowsTree(),
    timers: deps.timers ?? realTimers,
    limits: deps.limits ?? defaultCuratorLimits(),
    nameSuffix: deps.nameSuffix ?? randomSuffix,
  };
}

interface Folder {
  readonly path: string;
  readonly identity: FileIdentity;
  /** The physical temp root that the child gets in the temp variables for its system. */
  readonly root: string;
}

/** A new private folder under the temp root. The root must be safe and lie outside the project. */
function openFolder(p: ProjectRef, source: EnvMap, deps: Resolved): ShellResult<Folder> {
  const root = inspectTempRoot(tempRoot(source, SYSTEM));
  if (!root.ok) return root;
  const outside = checkOutside(p, deps.archive, root.value);
  if (!outside.ok) return outside;
  const suffix = deps.nameSuffix();
  if (!SUFFIX.test(suffix)) return err('BAD_INPUT');
  const path = join(root.value, `${FOLDER_PREFIX}${suffix}`);
  const made = createWorkFolder(path);
  return made.ok ? ok({ path, identity: made.value, root: root.value }) : made;
}

/** The model and the provider that the call asked for. */
type Asked = Pick<RunnerCall, 'model' | 'provider'>;

interface Started {
  readonly child: ChildLike;
  readonly folder: Folder;
  readonly dispatchAt: string | void;
}

function launch(
  path: string, folder: Folder, base: Readonly<Record<string, string>>, call: Omit<RunnerCall, 'schemaFile'>,
  deps: Resolved, check: () => ReturnType<CuratorRequest['checkLaunch']>,
): ShellResult<Started> {
  const { runner } = deps;
  const env = { ...base, ...tempEnv(folder.root, SYSTEM), ...runner.env.switches };
  const schemaFile = join(folder.path, SCHEMA_FILE);
  const args = runner.args({ ...call, schemaFile });
  if (!args.ok) return args;
  if (runner.answerSchema !== null) {
    // The file goes away with the working folder, on every path.
    const written = createWorkFile(folder.path, SCHEMA_FILE, Buffer.from(runner.answerSchema(call.mode)));
    if (!written.ok) return written;
  }
  const signedIn = askSignIn(runner.signIn, path, env);
  if (!signedIn.ok) return signedIn;
  try {
    const allowed = check();
    if (!allowed.ok) return allowed;
    const child = startProgram(path, args.value, folder.path, env, deps.spawn);
    return ok({ child, folder, dispatchAt: allowed.value });
  } catch {
    return err('IO_ERROR');
  }
}

/**
 * Everything that must hold before the child starts. The version probe checks the trusted record first, and the
 * record is checked again right before the launch. A search path with no safe folder refuses before the working
 * folder exists. The folder and the child start under umask 077.
 */
function start(request: CuratorRequest, deps: Resolved): ShellResult<Started & { readonly asked: Asked }> {
  const { runMs, killMs } = deps.limits;
  if (!Number.isFinite(runMs) || runMs <= 0 || !Number.isFinite(killMs) || killMs <= 0) return err('BAD_INPUT');
  if (request.batch.stdin.length > MAX_INPUT_CHARS) return curationErr('CURATION_LIMIT');
  const { runner } = deps;
  const probed = deps.version(request.p);
  if (!probed.ok) return probed;
  const version = runner.versionOf(probed.value);
  if (version === undefined || !versionAtLeast(version, runner.minVersion)) return curationErr('CURATION_VERSION');
  const trusted = deps.trusted(request.p);
  if (!trusted.ok) return trusted;
  const model = readCuratorModel(request.p, { archive: realArchive, stages: noStages, busyMs: DEFAULT_BUSY_MS }, runner.agent);
  if (!model.ok) return model;
  const source = deps.env();
  const base = programEnv(request.p, deps.archive, source, runner.env.configDirVariable);
  if (!base.ok) return base;
  const asked = { model: model.value ?? runner.defaultModel ?? undefined, provider: deps.provider };
  return withUmask(PRIVATE_UMASK, () => {
    const folder = openFolder(request.p, source, deps);
    if (!folder.ok) return folder;
    const started = launch(trusted.value.path, folder.value, base.value, { ...asked, mode: request.batch.mode }, deps, request.checkLaunch);
    if (!started.ok) {
      removeWorkFolder(folder.value.path, folder.value.identity);
      return started;
    }
    return ok({ ...started.value, asked });
  });
}

type StopReason = 'timeout' | 'oversize' | 'stopped' | 'tool';
type Exit = { readonly kind: 'closed'; readonly code: number | null } | { readonly kind: 'unconfirmed' };

interface Watched {
  readonly exit: Promise<Exit>;
  readonly stop: () => Promise<ShellResult<void>>;
  /** What the child printed. Valid after `exit` settles. */
  readonly output: () => { readonly stdout: Buffer; readonly reason: StopReason | undefined };
}

const LINE_END = 0x0a;

/**
 * Give each complete line of a stream to `visit` as it comes. A line, and a character in it, can come in parts, so the
 * parts are joined before they are read. The caller bounds the bytes that it gives.
 */
function lineSplitter(visit: (line: string) => void): (chunk: Buffer) => void {
  let parts: Buffer[] = [];
  return chunk => {
    let start = 0;
    for (let end = chunk.indexOf(LINE_END); end !== -1; end = chunk.indexOf(LINE_END, start)) {
      visit(Buffer.concat([...parts, chunk.subarray(start, end)]).toString('utf8'));
      parts = [];
      start = end + 1;
    }
    parts.push(chunk.subarray(start));
  };
}

type WatchDeps = Pick<Resolved, 'limits' | 'runner' | 'stopTree' | 'timers'> & { readonly system?: SystemName };

function validPid(pid: ChildLike['pid']): pid is number {
  return pid !== undefined && Number.isSafeInteger(pid) && pid > 0;
}

/**
 * Windows reserves the process ID while Node holds the handle open: both exitCode and signalCode are null.
 * Never use the ID after that, even if a pipe still waits for close.
 */
function signalProgram(child: ChildLike, deps: WatchDeps, force: boolean): boolean | undefined {
  if ((deps.system ?? SYSTEM) !== 'windows') {
    child.kill(force ? 'SIGKILL' : 'SIGTERM');
    return;
  }
  const { pid } = child;
  if (child.exitCode !== null || child.signalCode !== null || !validPid(pid)) return;
  const stopped = deps.stopTree(pid);
  if (force && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  return stopped;
}

/** Stop on a tool line or the first byte over the limit. Discard an oversize reply. */
function collectOutput(child: ChildLike, runner: Runner, terminate: (why: StopReason) => void): () => Buffer {
  const chunks: Buffer[] = [];
  let size = 0;
  const lines = lineSplitter(line => {
    if (runner.output.isToolLine(line)) terminate('tool');
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    if (size > MAX_STDOUT_BYTES) return;
    lines(chunk);
    size += chunk.length;
    if (size > MAX_STDOUT_BYTES) {
      chunks.length = 0;
      terminate('oversize');
      return;
    }
    chunks.push(chunk);
  });
  return () => Buffer.concat(chunks);
}

/** Send the request and watch the reply. Bound the run and each wait for exit, even if the stop fails. */
export function watch(child: ChildLike, input: string, deps: WatchDeps): Watched {
  let reason: StopReason | undefined;
  let signalled = false;
  let treeStopped: boolean | undefined;
  let closed = false;
  let settle: (exit: Exit) => void = () => undefined;
  const exit = new Promise<Exit>(resolveExit => { settle = resolveExit; });
  const cancels: (() => void)[] = [];
  const later = (fn: () => void, ms: number): void => { cancels.push(deps.timers.set(fn, ms)); };
  const signal = (force: boolean): void => {
    const stopped = signalProgram(child, deps, force);
    if (stopped !== undefined) treeStopped = treeStopped === true || stopped;
  };

  const terminate = (why: StopReason): void => {
    if (closed) return;
    reason ??= why;
    if (signalled) return;
    signalled = true;
    if ((deps.system ?? SYSTEM) === 'windows' && validPid(child.pid)) treeStopped = false;
    signal(false);
    later(() => {
      signal(true);
      later(() => settle({ kind: 'unconfirmed' }), deps.limits.killMs);
    }, deps.limits.killMs);
  };

  // Wait for close after a failed start or signal.
  child.on('error', () => undefined);
  child.on('close', code => {
    closed = true;
    for (const cancel of cancels.splice(0)) cancel();
    settle(treeStopped === false ? { kind: 'unconfirmed' } : { kind: 'closed', code });
  });
  const stdout = collectOutput(child, deps.runner, terminate);
  // The child can end before it reads its input. Its exit code and stdout decide the result.
  child.stdin?.on('error', () => undefined);
  child.stdin?.end(input);
  later(() => terminate('timeout'), deps.limits.runMs);

  return {
    exit,
    stop: async () => {
      terminate('stopped');
      return (await exit).kind === 'closed' ? ok(undefined) : err('IO_ERROR');
    },
    output: () => ({ stdout: stdout(), reason }),
  };
}

function decode(stdout: Buffer): ShellResult<string> {
  try {
    return ok(new TextDecoder('utf-8', { fatal: true }).decode(stdout));
  } catch {
    return refused('CURATION_SCHEMA', 'answer-encoding');
  }
}

type Reply = ShellResult<readonly CuratorDelta[] | CheckReply>;

interface Answer {
  readonly reply: Reply;
  readonly usage: TokenUsage;
  /** The notes that a good answer left out. A refused answer names its checks in the error of the reply. */
  readonly refusals?: Refusals;
}

function stoppedReply(reason: StopReason | undefined): Reply | undefined {
  switch (reason) {
    case 'stopped': return curationErr('CURATION_STALE');
    case 'timeout': return curationErr('CURATION_TIMEOUT');
    case 'oversize': return refused('CURATION_LIMIT', 'answer-size');
    case 'tool': return refused('CURATION_SCHEMA', 'answer-tool');
    case undefined: return undefined;
    default: return reason satisfies never;
  }
}

function replyOf(done: Exit, watched: Watched, request: CuratorRequest, deps: Resolved, asked: Asked): Answer {
  if (done.kind === 'unconfirmed') return { reply: err('IO_ERROR'), usage: UNKNOWN_USAGE };
  const { stdout, reason } = watched.output();
  const stopped = stoppedReply(reason);
  const text = decode(stdout);
  if (!text.ok) return { reply: stopped ?? text, usage: UNKNOWN_USAGE };
  const { result, usage } = deps.runner.output.read(text.value, done.code, asked, request.batch.mode);
  if (stopped !== undefined) return { reply: stopped, usage };
  if (!result.ok) return { reply: result, usage };
  const { mode, batch, sentItemIds } = request.batch;
  const scanSecrets = deps.archive.scanSecrets;
  if (mode === 'check') return { reply: parseCheckOutput(result.value, { sentItemIds, scanSecrets }), usage };
  const parsed = parseCuratorOutput(result.value, { mode, batch, sentItemIds, scanSecrets });
  return parsed.ok ? { reply: ok(parsed.value.deltas), usage, refusals: parsed.value.refusals } : { reply: parsed, usage };
}

/**
 * One model call. The version probe and the launch each pass the trusted-record check first, and the child starts
 * from the path of the validated record only. An unsafe temp root, an unsupported version, a missing record or an
 * untrusted executable refuse before any child starts. The call never throws: each failure is one safe code, and the
 * working folder is removed on every path. A reply is parsed only after the child exited and stdout stayed within
 * its cap.
 */
export function runCurator(request: CuratorRequest, deps: CuratorDeps): CuratorRun {
  const resolved = withDefaults(deps);
  const started = start(request, resolved);
  if (!started.ok) {
    request.refund?.();
    return { result: Promise.resolve(started), stop: () => Promise.resolve(ok(undefined)) };
  }
  const { child, folder, dispatchAt, asked } = started.value;
  let at: string | undefined;
  child.on('spawn', () => { at = dispatchAt ?? new Date().toISOString(); });
  const watched = watch(child, request.batch.stdin, resolved);
  const result = watched.exit.then(done => {
    const { reply, usage, refusals = refusalsIn(reply) } = replyOf(done, watched, request, resolved, asked);
    const removed = removeWorkFolder(folder.path, folder.identity);
    if (at !== undefined && request.canRecord?.() !== false) {
      logCuratorCall(request.p, { at, ...usage, code: reply.ok ? 'ok' : reply.error.code, ...refusals }, resolved.archive);
    }
    if (at === undefined) request.refund?.();
    else if (!reply.ok && costsNothing(reply.error.code, usage)) request.refund?.(costsNoSlot(reply.error.code, usage));
    return reply.ok && !removed.ok ? removed : reply;
  });
  return { result, stop: watched.stop };
}
