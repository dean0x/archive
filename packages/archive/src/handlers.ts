import { NAMES, err } from '@internal/contract';
import type { Checkout, Doctor, HookHandler, Install, ProjectRef, Result, Uninstall } from '@internal/contract';
import { deriveCheckout, enqueue } from './capture/queue.js';
import { workerPidState } from './capture/pid.js';
import { spawnWorker } from './capture/spawn.js';

/**
 * The seams of the capture handler. The hook parent must not load the lock, SQLite, the index or the redaction
 * worker, so this module reaches only the queue, the pid hint and the spawn.
 */
export interface CaptureDependencies {
  readonly env: NodeJS.ProcessEnv;
  /** The absolute path of the bin that runs the hook. The worker is the same file with an internal command. */
  readonly entry: string | undefined;
  readonly enqueue?: typeof enqueue;
  readonly pidState?: typeof workerPidState;
  readonly spawn?: typeof spawnWorker;
  readonly checkout?: (start: string | undefined) => Checkout;
}

/**
 * The capture handler for all six events (contract 9.1b): write one work item with ids only, then start the detached
 * worker when no live worker holds the pid hint. The handler takes no lock, reads no source and returns no context.
 * An untrusted queue gives its error and starts nothing.
 */
export function createCaptureHandler(deps: CaptureDependencies): HookHandler {
  const put = deps.enqueue ?? enqueue;
  const pidState = deps.pidState ?? workerPidState;
  const spawn = deps.spawn ?? spawnWorker;
  const checkoutOf = deps.checkout ?? deriveCheckout;
  return (event, payload, p: ProjectRef): Result<{ additionalContext?: string }> => {
    // The checkout comes from the project folder the hook runs in, never from the payload cwd.
    const queued = put(p, {
      event, sessionId: payload.session_id, agentId: payload.agent_id,
      checkout: checkoutOf(deps.env[NAMES.claudeProjectDirEnv] ?? p.root),
    });
    if (!queued.ok) return queued;
    const state = pidState(p);
    if (!state.ok) return state;
    if (state.value === 'alive') return { ok: true, value: {} };
    if (deps.entry === undefined) return err('IO_ERROR');
    const started = spawn(p, { entry: deps.entry, env: deps.env });
    return started.ok ? { ok: true, value: {} } : started;
  };
}

export const handlers: readonly HookHandler[] = Object.freeze([
  createCaptureHandler({ env: process.env, entry: process.argv[1] }),
]);

// The CLI does not expose these actions until the lifecycle commands exist.
export const install: Install = () => err('INTERNAL');
export const uninstall: Uninstall = () => err('INTERNAL');
export const doctor: Doctor = () => err('INTERNAL');
