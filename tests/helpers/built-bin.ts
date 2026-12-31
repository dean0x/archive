import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES } from '@internal/contract';
import type { HookEvent } from '@internal/contract';
import { transcriptPath } from './claude-payload.js';
import { spawnWithStdin } from './spawn.js';

/** The built bin that a hook and the recall command run: run `npm run build` first. */
export const builtBin = fileURLToPath(new URL('../../packages/cli/dist/bin.js', import.meta.url));

export const reportSync = new URL('./report-sync.mjs', import.meta.url).href;

const WAIT_STEP_MS = 50;
/** The time that the started workers need to end, and that a cleanup waits for. */
const WORKERS_END_LIMIT_MS = 10_000;

/** One record for each test file, in its test home. */
const workerRecord = (): string => join(homedir(), 'started-workers');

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

/**
 * Wait until each worker of a recorded process has ended. A test deletes a project only after this: an absent
 * `worker.pid` says nothing of a worker that has not written it yet. A worker that does not end fails the test.
 */
export async function workersEnded(): Promise<void> {
  const started = (): readonly number[] => {
    const record = workerRecord();
    return existsSync(record) ? readFileSync(record, 'utf8').split('\n').filter(line => line !== '').map(Number) : [];
  };
  const ended = await waitFor(() => {
    const pids = started();
    // A worker records the one that it starts before it ends, so a record that grew holds one that still runs.
    return !pids.some(running) && started().length === pids.length;
  }, WORKERS_END_LIMIT_MS);
  if (!ended) throw new Error('A worker did not end.');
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
