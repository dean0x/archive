import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { CAPTURE_HOLD_MS, LOCK_WAIT_MS } from '../deadline.js';
import { atomicWrite } from '../fsx.js';
import { guardPath, storePath } from '../guards.js';
import { withLock } from '../lock.js';
import { AGENTS_CACHE_PATH } from '../store/paths.js';
import {
  MAX_CACHE_BYTES, MAX_CACHE_FOLDERS, MAX_CACHE_SESSIONS, MAX_SHARED_DATABASES, isCacheFolder, readCache,
} from './cache-read.js';
import type { AgentsCache, CacheEntry, SharedDatabase } from './cache-read.js';

export { MAX_CACHE_BYTES, MAX_CACHE_FOLDERS, MAX_CACHE_SESSIONS, readCache };
export type { AddCount, AgentsCache, CacheEntry, KeptCounts, SessionState, SharedDatabase } from './cache-read.js';

/**
 * `agents-cache.json`: what the scan already knows, so that it does not read a file two times. It can be deleted. It
 * is private to this version: a file that does not parse, also one of another version, counts as empty. A session is
 * named by a keyed digest. An entry of a session of another project holds nothing else. `cache-read.ts` reads it.
 */

export interface CacheChange extends AgentsCache {
  /** The digests of the sessions that have files now. They stay when the cache is full. */
  readonly listed: ReadonlySet<string>;
}

export interface CacheWriteOptions {
  readonly waitMs?: number;
  readonly clock?: () => number;
}

const isHeldEntry = (entry: CacheEntry | undefined): boolean => entry?.kind === 'ours' && entry.state === 'held';

/** The held list is the sessions of this project that wait for `add --held`. */
function encode({ sessions, folders, stamp, unread, add, tried, counts, shared }: AgentsCache): string {
  const held = [...sessions.values()].flatMap(entry => entry.kind === 'ours' && entry.state === 'held' ? [entry.id] : []);
  const file = { v: 1, stamp, folders, sessions: Object.fromEntries(sessions), held, unread, add, tried, counts, shared };
  return `${JSON.stringify(file)}\n`;
}

/** The present shared databases and the new ones of a change. With too many, the oldest go first. */
const sharedOf = (present: readonly SharedDatabase[], change: readonly SharedDatabase[]): readonly SharedDatabase[] =>
  [...present, ...change.filter(made => !present.some(old => old.path === made.path && old.file === made.file))]
    .slice(-MAX_SHARED_DATABASES);

/** The present cache and the change. `limited` is true if a folder or a session was left out. */
function merge(present: AgentsCache, change: CacheChange): { readonly cache: AgentsCache; readonly limited: boolean } {
  const folders = [...new Set([...present.folders, ...change.folders.filter(isCacheFolder)])];
  const sessions = new Map([...present.sessions, ...change.sessions]);
  let over = sessions.size - MAX_CACHE_SESSIONS;
  const limited = over > 0 || folders.length > MAX_CACHE_FOLDERS;
  // Sessions with no file go first, then the last ones. A held session has no other place, so it goes last.
  const keys = [...sessions.keys()];
  const free = (key: string): boolean => !isHeldEntry(sessions.get(key));
  const order = [
    ...keys.filter(key => !change.listed.has(key) && free(key)), ...keys.toReversed().filter(free), ...keys.toReversed(),
  ];
  for (const key of order) {
    if (over <= 0) break;
    if (sessions.delete(key)) over -= 1;
  }
  const unread = change.unread ?? present.unread;
  const counts = change.counts ?? present.counts;
  const shared = sharedOf(present.shared ?? [], change.shared ?? []);
  return {
    cache: {
      sessions, folders: folders.slice(0, MAX_CACHE_FOLDERS), stamp: change.stamp ?? present.stamp,
      // Only a scan gives the count of the sessions that wait, and the counts of the agents.
      ...(unread === undefined ? {} : { unread }),
      ...(counts === undefined ? {} : { counts }),
      ...(shared.length === 0 ? {} : { shared }),
      // Only `add` changes its count, and only the worker the time of a try for an entry.
      ...(present.add === undefined ? {} : { add: present.add }),
      ...(present.tried === undefined ? {} : { tried: present.tried }),
    },
    limited,
  };
}

/**
 * Under the main lock: read the cache again and write what `change` makes of it, so one hold holds a test and its
 * write. With no `cache` in the answer nothing is written.
 */
export function updateCache<T>(
  p: ProjectRef, change: (present: AgentsCache) => { readonly cache?: AgentsCache; readonly value: T },
  options: CacheWriteOptions = {},
): Result<T> {
  const { waitMs = LOCK_WAIT_MS, clock } = options;
  return withLock(p, waitMs, CAPTURE_HOLD_MS, () => {
    const present = readCache(p);
    if (!present.ok) return present;
    const { cache, value } = change(present.value);
    if (cache === undefined) return ok(value);
    const bytes = encode(cache);
    if (Buffer.byteLength(bytes) > MAX_CACHE_BYTES) return err('INPUT_TOO_LARGE');
    const safe = guardPath(p, AGENTS_CACHE_PATH, 'write');
    if (!safe.ok) return safe;
    const saved = atomicWrite(storePath(p, AGENTS_CACHE_PATH), bytes);
    return saved.ok ? ok(value) : saved;
  }, clock === undefined ? undefined : { clock });
}

/** Under the main lock: read the cache again, add the change and write it. */
export function writeCache(
  p: ProjectRef, change: CacheChange, options: CacheWriteOptions = {},
): Result<{ readonly limited: boolean }> {
  return updateCache(p, present => {
    const { cache, limited } = merge(present, change);
    return { cache, value: { limited } };
  }, options);
}
