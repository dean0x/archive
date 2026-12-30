import { fileURLToPath } from 'node:url';
import { NAMES } from '@internal/contract';
import type { HookEvent } from '@internal/contract';
import { transcriptPath } from './claude-payload.js';
import { spawnWithStdin } from './spawn.js';

/** The built bin that a hook and the recall command run: run `npm run build` first. */
export const builtBin = fileURLToPath(new URL('../../packages/cli/dist/bin.js', import.meta.url));

export const reportSync = new URL('./report-sync.mjs', import.meta.url).href;

const WAIT_STEP_MS = 50;

/** Run one hook the way Claude Code does, with SQLite off: the hook path must never need it. */
export function runBuiltHook(root: string, event: HookEvent, sessionId: string, nodeArgs: readonly string[] = []) {
  const run = spawnWithStdin(process.execPath, ['--no-experimental-sqlite', ...nodeArgs, builtBin, 'hook', event], {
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
