import { performance } from 'node:perf_hooks';
import { ok } from '@internal/contract';
import { curationErr } from '../core/errors.js';
import { pauseMs } from './fsguard.js';
import { sameOwner } from './purge.js';
import type { ChildControl } from './purge.js';

/**
 * The real child control of a forget. It sends no signal and no process id leaves this module: the worker that
 * holds the claim sees the pending purge in the store, stops its model child, confirms the exit and releases the
 * claim. This control only reads the claim, in short steps, until the owner is gone.
 */

/** The longest wait: more than the stop of a child (termination, then forced stop) and the poll of the worker. */
export const RELEASE_WAIT_MS = 15_000;
/** The pause between two reads of the claim. `pauseMs` allows at most 50 ms. */
export const RELEASE_POLL_MS = 50;

export interface ReleaseWaitOptions {
  readonly waitMs?: number;
  /** The monotonic clock (milliseconds). The default is `performance.now`. */
  readonly clock?: () => number;
  /** A short wait with no timer. The default blocks the thread, which a command line process can afford. */
  readonly pause?: (ms: number) => void;
}

export function createReleaseWait(options: ReleaseWaitOptions = {}): ChildControl {
  const waitMs = options.waitMs ?? RELEASE_WAIT_MS;
  const clock = options.clock ?? (() => performance.now());
  const pause = options.pause ?? pauseMs;
  // The read count is fixed, so a clock that does not move cannot keep the loop alive.
  const reads = Math.ceil(waitMs / RELEASE_POLL_MS) + 1;
  return Object.freeze<ChildControl>({
    stopOwned: (owner, current) => {
      const end = clock() + waitMs;
      for (let read = 0; read < reads; read += 1) {
        const claim = current();
        if (!claim.ok) return claim;
        if (claim.value === null || !sameOwner(claim.value, owner)) return ok(undefined);
        if (clock() >= end) break;
        pause(RELEASE_POLL_MS);
      }
      return curationErr('CURATION_CLAIM_HELD');
    },
  });
}
