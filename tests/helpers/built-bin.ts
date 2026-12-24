import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES } from '@internal/contract';
import type { HookEvent } from '@internal/contract';
import { spawnWithStdin } from './spawn.js';

/** The built bin that a hook and the recall command run: run `npm run build` first. */
export const builtBin = fileURLToPath(new URL('../../packages/cli/dist/bin.js', import.meta.url));

/** The preload that stalls every asynchronous `fsync` of a hook. */
export const stallFsync = new URL('./stall-fsync.mjs', import.meta.url).href;

/** The preload that makes every `fsyncSync` of a hook slow, such as the one of an error log line. */
export const slowFsyncSync = new URL('./slow-fsync-sync.mjs', import.meta.url).href;

const WAIT_STEP_MS = 50;

/** Run one hook the way Claude Code does, with SQLite off: the hook path must never need it. */
export function runBuiltHook(root: string, event: HookEvent, sessionId: string, nodeArgs: readonly string[] = []) {
  const run = spawnWithStdin(process.execPath, ['--no-experimental-sqlite', ...nodeArgs, builtBin, 'hook', event], {
    input: JSON.stringify({ hook_event_name: event, session_id: sessionId, agent_id: null }),
    env: { ...process.env, [NAMES.claudeProjectDirEnv]: root },
  });
  if (run.kind === 'harness-error') throw run.error;
  return run;
}

/** The error log of the archive in a project. */
export const archiveErrorLog = (root: string): string => join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.errorLog);

/** The lines of an error log with the code `INTERNAL`. The cli logs one when a handler spends its time budget. */
export function internalLinesIn(log: string): number {
  if (!existsSync(log)) return 0;
  return readFileSync(log, 'utf8').split('\n').filter(line => line.includes('"code":"INTERNAL"')).length;
}

/** The `INTERNAL` lines of the archive error log in a project. */
export const internalLines = (root: string): number => internalLinesIn(archiveErrorLog(root));

/** The hooks that `runBuiltHookKept` runs after the first one. */
export const MAX_HOOK_REPEATS = 3;

/**
 * Run one hook, then run it again while its handler spends the time budget, at most `MAX_HOOK_REPEATS` times. A hook
 * past its budget (for example a slow write on a shared CI runner) gets `INTERNAL` and exits, maybe before it
 * spawns the worker, and its turn waits for the next hook (contract 9.1a, 9.1b). The repeat is that next hook.
 * Limit: the log has one code, `INTERNAL`, for a spent budget, a throw and a bad result of a handler. A worker can
 * also log `INTERNAL` while the hook runs. Each of these gives one more hook that finds no new turn. A queue item that
 * no worker drains still fails the caller's next wait. Gives the last run, the count of repeats, and `overran` true
 * if the last run also logged `INTERNAL`.
 */
export function runBuiltHookKept(root: string, event: HookEvent, sessionId: string) {
  let before = internalLines(root);
  let run = runBuiltHook(root, event, sessionId);
  let repeats = 0;
  while (repeats < MAX_HOOK_REPEATS && internalLines(root) > before) {
    repeats += 1;
    before = internalLines(root);
    run = runBuiltHook(root, event, sessionId);
  }
  return { run, repeats, overran: internalLines(root) > before };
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
