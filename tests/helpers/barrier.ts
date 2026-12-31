import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// A barrier is a folder in the test home. A child and the test meet there by files.
// Both sides give up after a fixed time: the child exits with a code that fails the test, the test throws.
const POLL_MS = 10;
const REACH_TIMEOUT_MS = 10_000;
const RELEASE_TIMEOUT_MS = 15_000;
export const BARRIER_CHILD_KILL_MS = 20_000;
export const BARRIER_TIMEOUT_EXIT = 4;

export function makeBarrier(): string {
  return mkdtempSync(join(homedir(), 'barrier-'));
}

/** Test side: wait until the child has reached a point. */
export async function waitForReach(dir: string, point: string, timeoutMs = REACH_TIMEOUT_MS): Promise<void> {
  for (let waited = 0; waited <= timeoutMs; waited += POLL_MS) {
    if (existsSync(join(dir, `${point}.reached`))) return;
    await new Promise<void>(resolve => setTimeout(resolve, POLL_MS));
  }
  throw new Error(`The child did not reach the barrier point ${point}`);
}

/** Test side: let the child go on from a point. */
export function release(dir: string, point: string): void {
  writeFileSync(join(dir, `${point}.go`), '');
}

/** Child side: say that the point is reached, then block for a fixed time, with no release from the test. */
export function pauseAt(dir: string, point: string, ms: number): void {
  writeFileSync(join(dir, `${point}.reached`), '');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Child side: say that the point is reached, then block until the test releases it. */
export function holdAt(dir: string, point: string, timeoutMs = RELEASE_TIMEOUT_MS): void {
  writeFileSync(join(dir, `${point}.reached`), '');
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let waited = 0; waited < timeoutMs; waited += POLL_MS) {
    if (existsSync(join(dir, `${point}.go`))) return;
    Atomics.wait(wait, 0, 0, POLL_MS);
  }
  process.exit(BARRIER_TIMEOUT_EXIT);
}
