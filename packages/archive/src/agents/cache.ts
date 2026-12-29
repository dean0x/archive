import { isUtf8 } from 'node:buffer';
import { err, isAddedAgent, ok, parseJson, parseSessionId } from '@internal/contract';
import type { ProjectRef, Result, SessionId } from '@internal/contract';
import { CAPTURE_HOLD_MS } from '../deadline.js';
import { atomicWrite, readPrivate } from '../fsx.js';
import { guardPath, storePath } from '../guards.js';
import { withLock } from '../lock.js';
import { AGENTS_CACHE_PATH } from '../store/paths.js';
import { LOCK_WAIT_MS } from '../store/writer.js';
import { isHomePath } from './table.js';

/**
 * `agents-cache.json`: what the scan already knows, so that it does not read a file two times. It can be deleted. It
 * is private to this version: a file that does not parse, also one of another version, counts as empty. A session is
 * named by a keyed digest. An entry of a session of another project holds nothing else.
 */

export const MAX_CACHE_BYTES = 32 * 1024 * 1024;
export const MAX_CACHE_SESSIONS = 40_000;
export const MAX_CACHE_FOLDERS = 1_000;
const MAX_PATH_CHARS = 4_096;
const MAX_TEXT_CHARS = 200;
const MAX_NAME_CHARS = 255;
const MAX_FROM = 8;
const DIGEST = /^[0-9a-f]{32}$/u;
const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u;
const FILE_NAME = /^[^/\u0000-\u001f\u007f-\u009f]+$/u;

/** `done` is the only state of a session that was stored as far as it goes. */
const STATES = ['todo', 'done', 'waiting', 'held', 'next-wake', 'over-limit', 'failed', 'tombstoned'] as const;
export type SessionState = (typeof STATES)[number];

export type CacheEntry =
  | { readonly kind: 'other' }
  /** The first folder is not there and is no folder of the project. `folders` is the length of the list then. */
  | { readonly kind: 'gone'; readonly day: string; readonly folders: number }
  /** Git gave no answer. `pass` is the stamp of the pass of the last try. */
  | { readonly kind: 'open'; readonly tries: number; readonly pass: string }
  /** The start of the session could not be read. `sig` says when a file changed. */
  | { readonly kind: 'bad'; readonly sig: string }
  /** A compressed file over the limit. The name is kept only for a session of this project. */
  | { readonly kind: 'large'; readonly sig: string; readonly name?: string }
  | {
    readonly kind: 'ours';
    readonly id: SessionId;
    /** The start time, or `''` for a time that is no time. */
    readonly start: string;
    /** The digests of the sessions that it comes from. */
    readonly from: readonly string[];
    readonly state: SessionState;
    /** The digest of the files at the last read, else `''`. */
    readonly sig: string;
    /** For a waiting session, the entry of its agent in the decision file, else `''`. */
    readonly cover: string;
    /** The stamp of the pass of the last read. */
    readonly pass: string;
    /** The added agent of a held session of `add`. No reader has such a session. */
    readonly agent?: string;
  };

/** What `add` stored in one UTC day: the new sessions and the bytes of the inputs. */
export interface AddCount {
  readonly day: string;
  readonly sessions: number;
  readonly bytes: number;
}

export interface AgentsCache {
  readonly sessions: ReadonlyMap<string, CacheEntry>;
  /** The work folders of the project that Git named. The list only grows. */
  readonly folders: readonly string[];
  /** The end of the last full pass. */
  readonly stamp: string | null;
  /** The sessions of this project that the last scan knew and that wait to be read. None is 0. */
  readonly unread?: number;
  /** The count of `add` for its last day. */
  readonly add?: AddCount;
  /** The time of the last try to add an entry in the settings of an agent, in milliseconds since the epoch. */
  readonly tried?: number;
}

export interface CacheChange extends AgentsCache {
  /** The digests of the sessions that have files now. They stay when the cache is full. */
  readonly listed: ReadonlySet<string>;
}

export interface CacheWriteOptions {
  readonly waitMs?: number;
  readonly clock?: () => number;
}

const empty = (): AgentsCache => ({ sessions: new Map(), folders: [], stamp: null });

type Fields = Readonly<Record<string, unknown>>;
type Check = (value: unknown) => boolean;

const fieldsOf = (value: unknown): Fields | undefined =>
  (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : undefined);

/** An object with each field of `checks` and no other one. A field name that ends with `?` can be left out. */
function exact(value: unknown, checks: Readonly<Record<string, Check>>): value is Fields {
  const fields = fieldsOf(value);
  if (fields === undefined) return false;
  const names = new Set(Object.keys(checks).map(name => name.replace('?', '')));
  return Object.keys(fields).every(name => names.has(name)) && Object.entries(checks).every(([name, check]) => {
    const plain = name.replace('?', '');
    return Object.hasOwn(fields, plain) ? check(fields[plain]) : name.endsWith('?');
  });
}

const text = (max: number): Check => value => typeof value === 'string' && value.length <= max;
const matching = (form: RegExp, max = MAX_TEXT_CHARS): Check =>
  value => typeof value === 'string' && value.length <= max && form.test(value);
const count: Check = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const listOf = (check: Check, max: number): Check =>
  value => Array.isArray(value) && value.length <= max && value.every(check);
const digest = matching(DIGEST);
const optionalDigest: Check = value => value === '' || digest(value);
const sessionId: Check = value => parseSessionId(value).ok;
const folder: Check = value => typeof value === 'string' && value.length <= MAX_PATH_CHARS && isHomePath(value);

const ENTRIES: Readonly<Record<CacheEntry['kind'], Readonly<Record<string, Check>>>> = {
  other: {},
  gone: { day: matching(DAY), folders: count },
  open: { tries: count, pass: text(MAX_TEXT_CHARS) },
  bad: { sig: digest },
  large: { sig: digest, 'name?': matching(FILE_NAME, MAX_NAME_CHARS) },
  ours: {
    id: sessionId, start: text(MAX_TEXT_CHARS), from: listOf(digest, MAX_FROM),
    state: value => STATES.some(state => state === value), sig: optionalDigest, cover: text(MAX_TEXT_CHARS),
    pass: text(MAX_TEXT_CHARS), 'agent?': isAddedAgent,
  },
};

const isAddCount: Check = value => exact(value, { day: matching(DAY), sessions: count, bytes: count });

function isEntry(value: unknown): value is CacheEntry {
  const kind = fieldsOf(value)?.['kind'];
  if (typeof kind !== 'string' || !Object.hasOwn(ENTRIES, kind)) return false;
  return exact(value, { kind: () => true, ...ENTRIES[kind as CacheEntry['kind']] });
}

function isSessions(value: unknown): boolean {
  const entries = Object.entries(fieldsOf(value) ?? {});
  return fieldsOf(value) !== undefined && entries.length <= MAX_CACHE_SESSIONS &&
    entries.every(([key, entry]) => digest(key) && isEntry(entry));
}

function decode(bytes: Buffer): AgentsCache | undefined {
  if (!isUtf8(bytes)) return undefined;
  const json = parseJson(bytes.toString('utf8'));
  if (!json.ok || !exact(json.value, {
    v: value => value === 1,
    stamp: value => value === null || text(MAX_TEXT_CHARS)(value),
    folders: listOf(folder, MAX_CACHE_FOLDERS),
    sessions: isSessions,
    held: listOf(sessionId, MAX_CACHE_SESSIONS),
    'unread?': count,
    'add?': isAddCount,
    'tried?': count,
  })) return undefined;
  const file = json.value;
  const unread = file['unread'] as number | undefined;
  const add = file['add'] as AddCount | undefined;
  const tried = file['tried'] as number | undefined;
  return {
    sessions: new Map(Object.entries(file['sessions'] as Readonly<Record<string, CacheEntry>>)),
    folders: file['folders'] as readonly string[],
    stamp: file['stamp'] as string | null,
    ...(unread === undefined ? {} : { unread }),
    ...(add === undefined ? {} : { add }),
    ...(tried === undefined ? {} : { tried }),
  };
}

const isHeldEntry = (entry: CacheEntry | undefined): boolean => entry?.kind === 'ours' && entry.state === 'held';

/** The held list is the sessions of this project that wait for `add --held`. */
function encode({ sessions, folders, stamp, unread, add, tried }: AgentsCache): string {
  const held = [...sessions.values()].flatMap(entry => entry.kind === 'ours' && entry.state === 'held' ? [entry.id] : []);
  return `${JSON.stringify({ v: 1, stamp, folders, sessions: Object.fromEntries(sessions), held, unread, add, tried })}\n`;
}

export function readCache(p: ProjectRef): Result<AgentsCache> {
  const safe = guardPath(p, AGENTS_CACHE_PATH, 'read');
  if (!safe.ok) return safe;
  const bytes = readPrivate(storePath(p, AGENTS_CACHE_PATH), MAX_CACHE_BYTES);
  if (!bytes.ok) {
    return bytes.error.code === 'NOT_FOUND' || bytes.error.code === 'INPUT_TOO_LARGE' ? ok(empty()) : bytes;
  }
  return ok(decode(bytes.value) ?? empty());
}

/** The present cache and the change. `limited` is true if a folder or a session was left out. */
function merge(present: AgentsCache, change: CacheChange): { readonly cache: AgentsCache; readonly limited: boolean } {
  const folders = [...new Set([...present.folders, ...change.folders.filter(folder)])];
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
  return {
    cache: {
      sessions, folders: folders.slice(0, MAX_CACHE_FOLDERS), stamp: change.stamp ?? present.stamp,
      // Only a scan gives the count of the sessions that wait.
      ...(unread === undefined ? {} : { unread }),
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
