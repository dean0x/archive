import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { dirname, join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { MAX_INPUT_CHARS, MAX_STDOUT_BYTES, SYSTEM_PROMPT, parseCuratorOutput } from '../core/curator-io.js';
import type { PackedBatch } from '../core/curator-io.js';
import { UNKNOWN_USAGE, readEnvelope } from '../core/envelope.js';
import type { TokenUsage } from '../core/envelope.js';
import { logCuratorCall } from './errlog.js';
import { curationErr, refusalsIn, refused } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { MIN_CLAUDE_VERSION, answerFormOf, isInside, parseVersion, versionAtLeast } from '../core/install.js';
import type { AnswerForm } from '../core/install.js';
import type { Refusals } from '../core/refusal.js';
import { REPLY_SCHEMA } from '../core/reply-schema.js';
import type { CuratorDelta } from '../core/schema.js';
import { createWorkFolder, inspectTempRoot, removeWorkFolder, withUmask } from './fsguard.js';
import type { FileIdentity } from './fsguard.js';
import { randomSuffix } from './guarded-file.js';
import { safeConfigDirectory, safeSearchPath } from './executable.js';
import { validateExecutable } from './install.js';
import type { EnvMap } from './install.js';
import { readCuratorModel } from './model-config.js';
import { archive as realArchive, noStages } from './ports.js';
import { DEFAULT_BUSY_MS } from './purge.js';
import type { ArchivePort } from './ports.js';

// The one place that starts the `claude` command: the version probe and the model call. Every start passes the
// trusted-record check first, uses only the path of the validated record, and gets an environment of named
// variables. The model child runs with no tool, no hook and no project setting, in a new private folder outside the
// project. The call log holds only the start time, token counts, result code and the fixed names of failed checks.

/** The model call stops after this long: a termination signal first, then a forced stop after the grace time. */
export const CHILD_TIMEOUT_MS = 180_000;
export const CHILD_KILL_GRACE_MS = 5_000;

const PROBE_TIMEOUT_MS = 2_000;
const PROBE_MAX_OUTPUT = 4_096;
const PRIVATE_UMASK = 0o077;
const FOLDER_PREFIX = 'curation-';
/** The temp root when `TMPDIR` is unset or empty, as on many Linux systems. */
const DEFAULT_TEMP_ROOT = '/tmp';
const SUFFIX = /^[A-Za-z0-9]{1,64}$/u;
/**
 * The variables that any `claude` child may see, copied as they are. It never gets a credential, a token or an
 * endpoint. `PATH` and the config folder are checked first and are added by `baseEnv`.
 */
const BASE_ENV_KEYS = ['HOME', 'USER', 'LANG', 'TMPDIR'] as const;
/** The two switches that keep instruction files and automatic memory out of the model call. */
const CONTEXT_OFF: Readonly<Record<string, string>> = Object.freeze({
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
});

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
 * The arguments of the model call on the `text` way. The fixed instructions are the system prompt; the events of the
 * archive reach the model only as JSON on stdin. No tool, a strict empty MCP config, one turn, no hook, user settings
 * only, every permission prompt denied, no slash command and no stored session. `--bare` is not used.
 */
export const CURATOR_ARGV: readonly string[] = Object.freeze(argvOf('1'));

/**
 * The arguments of each way. The `structured` way adds the form of the answer and allows three turns, so that `claude`
 * can ask the model to correct a refused form. There is no tool, so another turn can only be such a correction. A good
 * answer uses two turns. With a limit of two, one refused form fails the call, and the next call costs the same again.
 */
const ARGV: Readonly<Record<AnswerForm, readonly string[]>> = Object.freeze({
  text: CURATOR_ARGV,
  structured: Object.freeze([...argvOf('3'), '--json-schema', JSON.stringify(REPLY_SCHEMA)]),
});

/**
 * The environment of a `claude` child. `PATH` keeps only the safe folders of the source (absolute, resolved, outside
 * the project), and the call is refused when none is left, so no child searches its working folder. The config folder
 * passes as its physical path when it is safe, and stays out when it is not.
 */
function baseEnv(p: ProjectRef, source: EnvMap): Result<Record<string, string>> {
  const searchPath = safeSearchPath(p, source.PATH);
  if (!searchPath.ok) return searchPath;
  const env: Record<string, string> = { PATH: searchPath.value };
  for (const key of BASE_ENV_KEYS) {
    const value = source[key];
    if (typeof value === 'string' && value !== '' && !value.includes('\0')) env[key] = value;
  }
  const config = safeConfigDirectory(p, source[NAMES.claudeConfigDirEnv]);
  if (config !== undefined) env[NAMES.claudeConfigDirEnv] = config;
  env[NAMES.internalEnv] = '1';
  return ok(env);
}

// ---- the version probe ----

/** Runs `<executable> --version` for the trusted executable of the project and returns what it printed. */
export type VersionRunner = (p: ProjectRef) => Result<string>;

export interface VersionDeps {
  readonly archive: Pick<ArchivePort, 'readAnchorSibling'>;
  /** Only the variables of the base environment are read from it. */
  readonly env: () => EnvMap;
}

/**
 * The default version runner. It runs the trusted-record check first, then starts the recorded file by argv with no
 * shell, in the folder of the file (outside the project), with a short timeout, a small output cap and the base
 * environment plus the recursion guard. A search path with no safe folder refuses the probe before any start.
 */
export function createVersionRunner(deps: VersionDeps): VersionRunner {
  return p => {
    const trusted = validateExecutable(p, deps);
    if (!trusted.ok) return trusted;
    const { path } = trusted.value;
    const env = baseEnv(p, deps.env());
    if (!env.ok) return env;
    try {
      const stdout = execFileSync(path, ['--version'], {
        cwd: dirname(path), env: env.value, shell: false, timeout: PROBE_TIMEOUT_MS,
        killSignal: 'SIGKILL', maxBuffer: PROBE_MAX_OUTPUT, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8',
      });
      return ok(stdout);
    } catch {
      return err('IO_ERROR');
    }
  };
}

// ---- the model call ----

/** The part of a child process that this module uses. A test replaces it with a fake. */
export type ChildLike = Pick<ChildProcess, 'stdin' | 'stdout' | 'kill' | 'on'>;
export type SpawnChild = (file: string, args: readonly string[], options: SpawnOptions) => ChildLike;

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
  readonly archive: Pick<ArchivePort, 'readAnchorSibling' | 'scanSecrets' | 'guardPath'>;
  /** The environment of the call. The default is `process.env`. `TMPDIR` is the temp root of the working folder, `/tmp` when unset. */
  readonly env?: () => EnvMap;
  readonly version?: VersionRunner;
  readonly spawn?: SpawnChild;
  readonly timers?: Timers;
  readonly limits?: CuratorLimits;
  /** The name part of the working folder. The default is 8 random bytes in hex. */
  readonly nameSuffix?: () => string;
}

/** The batch that the packer made: the stdin text, and what the reply is bound to. */
export interface CuratorRequest {
  readonly p: ProjectRef;
  /** Admit the call before spawn. A worker gives the same timestamp to the slot and the call log. */
  readonly checkLaunch: (form: AnswerForm) => ShellResult<string | void>;
  /** Check the grant again just before the call log write. */
  readonly canRecord?: () => boolean;
  readonly batch: Pick<PackedBatch, 'mode' | 'stdin' | 'batch' | 'sentItemIds'>;
}

/** One model call in flight. The caller waits on `result` or stops the child through `stop`. */
export interface CuratorRun {
  /** Settles after the child has exited and its working folder is removed. A stopped call is `CURATION_STALE`. */
  readonly result: Promise<ShellResult<readonly CuratorDelta[]>>;
  /**
   * Send the termination signal, then the forced stop after the grace time, and resolve when the exit is confirmed.
   * It fails when the exit is not confirmed within the grace time after the forced stop. A call that ended is ok.
   */
  readonly stop: () => Promise<ShellResult<void>>;
}

interface Resolved {
  readonly archive: CuratorDeps['archive'];
  readonly env: () => EnvMap;
  readonly version: VersionRunner;
  readonly spawn: SpawnChild;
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

function withDefaults(deps: CuratorDeps): Resolved {
  const env = deps.env ?? (() => process.env);
  return {
    archive: deps.archive,
    env,
    version: deps.version ?? createVersionRunner({ archive: deps.archive, env }),
    spawn: deps.spawn ?? realSpawn,
    timers: deps.timers ?? realTimers,
    limits: deps.limits ?? { runMs: CHILD_TIMEOUT_MS, killMs: CHILD_KILL_GRACE_MS },
    nameSuffix: deps.nameSuffix ?? randomSuffix,
  };
}

interface Folder {
  readonly path: string;
  readonly identity: FileIdentity;
  /** The physical path of the temp root that was checked. The child gets this value as `TMPDIR`. */
  readonly root: string;
}

/** A new private folder under the temp root. The root must be safe and lie outside the project. */
function openFolder(p: ProjectRef, source: EnvMap, deps: Resolved): ShellResult<Folder> {
  const configured = source.TMPDIR;
  const root = inspectTempRoot(typeof configured === 'string' && configured !== '' ? configured : DEFAULT_TEMP_ROOT);
  if (!root.ok) return root;
  if (isInside(p.root, root.value)) return err('UNTRUSTED_FILE');
  const suffix = deps.nameSuffix();
  if (!SUFFIX.test(suffix)) return err('BAD_INPUT');
  const path = join(root.value, `${FOLDER_PREFIX}${suffix}`);
  const made = createWorkFolder(path);
  return made.ok ? ok({ path, identity: made.value, root: root.value }) : made;
}

interface Started {
  readonly child: ChildLike;
  readonly folder: Folder;
  readonly dispatchAt: string | void;
}

function launch(
  path: string, args: readonly string[], folder: Folder, base: Readonly<Record<string, string>>, deps: Resolved,
  check: () => ReturnType<CuratorRequest['checkLaunch']>,
): ShellResult<Started> {
  try {
    const env = { ...base, TMPDIR: folder.root, ...CONTEXT_OFF };
    const allowed = check();
    if (!allowed.ok) return allowed;
    const child = deps.spawn(path, args, { cwd: folder.path, env, shell: false, stdio: ['pipe', 'pipe', 'ignore'] });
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
function start(request: CuratorRequest, deps: Resolved): ShellResult<Started> {
  const { runMs, killMs } = deps.limits;
  if (!Number.isFinite(runMs) || runMs <= 0 || !Number.isFinite(killMs) || killMs <= 0) return err('BAD_INPUT');
  if (request.batch.stdin.length > MAX_INPUT_CHARS) return curationErr('CURATION_LIMIT');
  const probed = deps.version(request.p);
  if (!probed.ok) return probed;
  const version = parseVersion(probed.value);
  if (version === undefined || !versionAtLeast(version, MIN_CLAUDE_VERSION)) return curationErr('CURATION_VERSION');
  const trusted = validateExecutable(request.p, deps);
  if (!trusted.ok) return trusted;
  const model = readCuratorModel(request.p, { archive: realArchive, stages: noStages, busyMs: DEFAULT_BUSY_MS });
  if (!model.ok) return model;
  const source = deps.env();
  const base = baseEnv(request.p, source);
  if (!base.ok) return base;
  const form = answerFormOf(version);
  const argv = ARGV[form];
  const args = model.value === undefined ? argv : [...argv, '--model', model.value];
  return withUmask(PRIVATE_UMASK, () => {
    const folder = openFolder(request.p, source, deps);
    if (!folder.ok) return folder;
    const started = launch(trusted.value.path, args, folder.value, base.value, deps, () => request.checkLaunch(form));
    if (!started.ok) removeWorkFolder(folder.value.path, folder.value.identity);
    return started;
  });
}

type StopReason = 'timeout' | 'oversize' | 'stopped';
type Exit = { readonly kind: 'closed'; readonly code: number | null } | { readonly kind: 'unconfirmed' };

interface Watched {
  readonly exit: Promise<Exit>;
  readonly stop: () => Promise<ShellResult<void>>;
  /** What the child printed. Valid after `exit` settles. */
  readonly output: () => { readonly stdout: Buffer; readonly reason: StopReason | undefined };
}

/**
 * Feed the child its stdin and watch it. Stdout stops at the cap: the first byte over it stops the child and the
 * collected bytes are dropped. The run time and each wait after a signal are bounded, so `exit` always settles.
 */
function watch(child: ChildLike, input: string, deps: Resolved): Watched {
  const chunks: Buffer[] = [];
  let size = 0;
  let over = false;
  let reason: StopReason | undefined;
  let signalled = false;
  let closed = false;
  let settle: (exit: Exit) => void = () => undefined;
  const exit = new Promise<Exit>(resolveExit => { settle = resolveExit; });
  const cancels: (() => void)[] = [];
  const later = (fn: () => void, ms: number): void => { cancels.push(deps.timers.set(fn, ms)); };

  const terminate = (why: StopReason): void => {
    if (closed) return;
    reason ??= why;
    if (signalled) return;
    signalled = true;
    child.kill('SIGTERM');
    later(() => {
      child.kill('SIGKILL');
      later(() => settle({ kind: 'unconfirmed' }), deps.limits.killMs);
    }, deps.limits.killMs);
  };

  // An error event follows a failed start or a failed signal. The close event and the exit code decide the result.
  child.on('error', () => undefined);
  child.on('close', code => {
    closed = true;
    for (const cancel of cancels.splice(0)) cancel();
    settle({ kind: 'closed', code });
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    if (over) return;
    size += chunk.length;
    if (size > MAX_STDOUT_BYTES) {
      over = true;
      chunks.length = 0;
      terminate('oversize');
      return;
    }
    chunks.push(chunk);
  });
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
    output: () => ({ stdout: Buffer.concat(chunks), reason }),
  };
}

function decode(stdout: Buffer): ShellResult<string> {
  try {
    return ok(new TextDecoder('utf-8', { fatal: true }).decode(stdout));
  } catch {
    return refused('CURATION_SCHEMA', 'answer-encoding');
  }
}

type Reply = ShellResult<readonly CuratorDelta[]>;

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
    case undefined: return undefined;
    default: return reason satisfies never;
  }
}

function replyOf(done: Exit, watched: Watched, request: CuratorRequest, deps: Resolved): Answer {
  if (done.kind === 'unconfirmed') return { reply: err('IO_ERROR'), usage: UNKNOWN_USAGE };
  const { stdout, reason } = watched.output();
  const stopped = stoppedReply(reason);
  const text = decode(stdout);
  if (!text.ok) return { reply: stopped ?? text, usage: UNKNOWN_USAGE };
  const { result, usage } = readEnvelope(text.value, done.code);
  if (stopped !== undefined) return { reply: stopped, usage };
  if (!result.ok) return { reply: result, usage };
  const { mode, batch, sentItemIds } = request.batch;
  const parsed = parseCuratorOutput(result.value, { mode, batch, sentItemIds, scanSecrets: deps.archive.scanSecrets });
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
  if (!started.ok) return { result: Promise.resolve(started), stop: () => Promise.resolve(ok(undefined)) };
  const { child, folder, dispatchAt } = started.value;
  let at: string | undefined;
  child.on('spawn', () => { at = dispatchAt ?? new Date().toISOString(); });
  const watched = watch(child, request.batch.stdin, resolved);
  const result = watched.exit.then(done => {
    const { reply, usage, refusals = refusalsIn(reply) } = replyOf(done, watched, request, resolved);
    const removed = removeWorkFolder(folder.path, folder.identity);
    if (at !== undefined && request.canRecord?.() !== false) {
      logCuratorCall(request.p, { at, ...usage, code: reply.ok ? 'ok' : reply.error.code, ...refusals }, resolved.archive);
    }
    return reply.ok && !removed.ok ? removed : reply;
  });
  return { result, stop: watched.stop };
}
