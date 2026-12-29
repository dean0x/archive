import { ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { sleepFor } from '../deadline.js';
import { createPrivateUnsynced, inspectPrivate, removePrivate } from '../fsx.js';
import { guardPath, storePath } from '../guards.js';
import { WAKE_PATH } from '../store/paths.js';
import { readPublished } from '../store/state.js';

/**
 * The wake flag asks the next worker to look for new text of other agents. It is an empty file. A server and a hook
 * parent raise it, so this module loads no lock, no database, no reader and no scan.
 */

/** A full scan runs at most one time in this interval. */
export const SCAN_INTERVAL_MS = 60_000;
export const SEARCH_WAIT_MS = 500;
const SEARCH_POLL_MS = 25;
const SEARCH_POLLS = SEARCH_WAIT_MS / SEARCH_POLL_MS;

/** The time until a full scan is due. A stamp that is no time, or is in the future, counts as due. */
export function scanDueIn(stamp: string | null, now: number): number {
  const age = stamp === null ? Number.NaN : now - Date.parse(stamp);
  return age >= 0 && age < SCAN_INTERVAL_MS ? SCAN_INTERVAL_MS - age : 0;
}

function flagPath(p: ProjectRef, mode: 'read' | 'write'): Result<string> {
  const safe = guardPath(p, WAKE_PATH, mode);
  return safe.ok ? ok(storePath(p, WAKE_PATH)) : safe;
}

export function wakeRaised(p: ProjectRef): Result<boolean> {
  const path = flagPath(p, 'read');
  if (!path.ok) return path;
  const stat = inspectPrivate(path.value, 'file');
  return stat.ok ? ok(stat.value !== undefined) : stat;
}

/** Many processes can raise the flag at the same time. */
export function raiseWake(p: ProjectRef): Result<void> {
  const path = flagPath(p, 'write');
  if (!path.ok) return path;
  const created = createPrivateUnsynced(path.value, '');
  if (created.ok || created.error.code !== 'CONCURRENT_CHANGE') return created;
  const raised = wakeRaised(p);
  return raised.ok && raised.value ? ok(undefined) : created;
}

export function clearWake(p: ProjectRef): Result<void> {
  const path = flagPath(p, 'write');
  return path.ok ? removePrivate(path.value) : path;
}

/** `fresh`: the last scan is new, so there was no wait. */
export type SearchWait = 'fresh' | 'published' | 'timeout';

export interface SearchWaitOptions {
  /** The stamp of the last full scan. */
  readonly lastScan: string | null;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** A project that captured nothing has no state yet. */
function publishedNow(p: ProjectRef): Result<number> {
  const published = readPublished(p);
  return !published.ok && published.error.code === 'NOT_FOUND' ? ok(0) : published;
}

/**
 * The wait of a search for new text. It waits only if the last scan is older than the interval of a scan, and it ends
 * at a new `published` value or after 500 ms.
 */
export async function waitForScan(p: ProjectRef, options: SearchWaitOptions): Promise<Result<SearchWait>> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepFor;
  const start = now();
  if (scanDueIn(options.lastScan, start) > 0) return ok('fresh');
  const before = publishedNow(p);
  if (!before.ok) return before;
  for (let poll = 0; poll < SEARCH_POLLS; poll += 1) {
    const left = start + SEARCH_WAIT_MS - now();
    if (left <= 0) break;
    await sleep(Math.min(SEARCH_POLL_MS, left));
    const published = publishedNow(p);
    if (!published.ok) return published;
    if (published.value !== before.value) return ok('published');
  }
  return ok('timeout');
}
