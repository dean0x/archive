import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES } from '@internal/contract';
import type { HookEvent } from '@internal/contract';
import { transcriptPath } from './claude-payload.js';
import { spawnWithStdin } from './spawn.js';
import type { WorkerMeter } from './worker-meter.js';

/** The built bin that a hook and the recall command run: run `npm run build` first. */
export const builtBin = fileURLToPath(new URL('../../packages/cli/dist/bin.js', import.meta.url));

export const reportSync = new URL('./report-sync.mjs', import.meta.url).href;

const WAIT_STEP_MS = 50;
/** The time that the started workers need to end, and that a cleanup waits for. */
const WORKERS_END_LIMIT_MS = 10_000;

/** One record for each test file, in its test home. */
const workerRecord = (): string => join(homedir(), 'started-workers');
const errorRecord = (): string => join(homedir(), 'logged-errors');

/**
 * The URL to load with `--import` in a process that can start a worker, so that `workersEnded` waits for that worker.
 * With `lateMs`, the worker begins that much later.
 */
export function recordWorkersUrl(lateMs = 0): string {
  const url = new URL('./record-workers.mjs', import.meta.url);
  url.searchParams.set('to', workerRecord());
  url.searchParams.set('wait', String(lateMs));
  return url.href;
}

/** As `recordWorkersUrl`. `loggedErrors` then gives each line that these processes add to an error log. */
export function recordErrorsUrl(): string {
  const url = new URL(recordWorkersUrl());
  url.searchParams.set('errors', errorRecord());
  return url.href;
}

/** A line that a process added to the error log at the path `log`. `bin` is the path of its program. */
export interface LoggedError {
  readonly bin: string;
  readonly log: string;
  readonly code: string;
}

/** The lines of each process of this test file that ran with `recordErrorsUrl`. */
export function loggedErrors(): readonly LoggedError[] {
  const record = errorRecord();
  return existsSync(record)
    ? readFileSync(record, 'utf8').split('\n').filter(line => line !== '').map(line => JSON.parse(line) as LoggedError) : [];
}

/** The URL to load with `--import` in a worker or a server, so that `readMeters` gives what it and its workers used. */
export const meterUrl = new URL('./worker-meter.ts', import.meta.url).href;

/** What each metered process of a run wrote into the folder, which holds nothing else. A killed process wrote nothing. */
export function readMeters(folder: string): readonly WorkerMeter[] {
  return readdirSync(folder).map(name => JSON.parse(readFileSync(join(folder, name), 'utf8')) as WorkerMeter);
}

/**
 * Wait until each worker of a recorded process has ended. A test deletes a project only after this: an absent
 * `worker.pid` says nothing of a worker that has not written it yet. A worker that does not end fails the test.
 * It has no parameter, so that a test can pass it as a hook.
 */
export async function workersEnded(): Promise<void> {
  if (!await allEnded(WORKERS_END_LIMIT_MS)) throw new Error('A worker did not end.');
}

/** As `workersEnded`, for workers with much work. One that does not end in `limitMs` gets SIGKILL and fails the test. */
export async function workersEndedWithin(limitMs: number): Promise<void> {
  if (await allEnded(limitMs)) return;
  for (const pid of startedWorkers().filter(running)) process.kill(pid, 'SIGKILL');
  throw new Error('A worker did not end.');
}

/** The process ids of the workers that the recorded processes of this test file have started. */
export function startedWorkers(): readonly number[] {
  const record = workerRecord();
  return existsSync(record) ? readFileSync(record, 'utf8').split('\n').filter(line => line !== '').map(Number) : [];
}

async function allEnded(limitMs: number): Promise<boolean> {
  return waitFor(() => {
    const pids = startedWorkers();
    // A worker records the one that it starts before it ends, so a record that grew holds one that still runs.
    return !pids.some(running) && startedWorkers().length === pids.length;
  }, limitMs);
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Run one hook the way Claude Code does, with SQLite off: the hook path must never need it. */
export function runBuiltHook(root: string, event: HookEvent, sessionId: string, nodeArgs: readonly string[] = [], lateMs = 0) {
  const flags = ['--no-experimental-sqlite', '--import', recordWorkersUrl(lateMs), ...nodeArgs];
  const run = spawnWithStdin(process.execPath, [...flags, builtBin, 'hook', event], {
    input: JSON.stringify({
      hook_event_name: event, session_id: sessionId, agent_id: null, transcript_path: transcriptPath(sessionId),
    }),
    env: { ...process.env, [NAMES.claudeProjectDirEnv]: root },
  });
  if (run.kind === 'harness-error') throw run.error;
  return run;
}

/** Run a command of the built bin in a folder, with no stdin and no flag that hides Node warnings. */
export function runBuiltCommand(cwd: string, ...args: string[]) {
  const run = spawnWithStdin(process.execPath, [builtBin, ...args], { input: '', cwd });
  if (run.kind === 'harness-error') throw run.error;
  return run;
}

/**
 * Check a condition, then wait one step, until it holds or `limitMs` has passed. The check may take time itself, so the
 * limit is a clock time. The step count bounds the loop as well. Returns the last answer.
 */
export async function waitFor(done: () => boolean, limitMs: number): Promise<boolean> {
  const deadline = performance.now() + limitMs;
  for (let step = 0; step <= Math.ceil(limitMs / WAIT_STEP_MS); step += 1) {
    if (done()) return true;
    if (performance.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, WAIT_STEP_MS));
  }
  return false;
}
