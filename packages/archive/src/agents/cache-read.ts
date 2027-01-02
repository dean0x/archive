import { isUtf8 } from 'node:buffer';
import { DECISION_LIST_MAX, err, isAddedAgent, ok, parseAgentKey, parseJson, parseSessionId } from '@internal/contract';
import type { ProjectRef, Result, SessionId } from '@internal/contract';
import { readPrivate } from '../fsx.js';
import { guardPath, storePath } from '../guards.js';
import { AGENTS_CACHE_PATH, AGENTS_MARKS_PATH } from '../store/paths.js';
import { isHomePath } from './table.js';

/**
 * The read of `agents-cache.json`, with the one form that the file can have. It takes no lock and writes nothing, so
 * the package index can reach it. `cache.ts` writes the file.
 */

export const MAX_CACHE_BYTES = 32 * 1024 * 1024;
export const MAX_CACHE_SESSIONS = 40_000;
export const MAX_CACHE_FOLDERS = 1_000;
export const MAX_SHARED_DATABASES = 200;
const MAX_PATH_CHARS = 4_096;
const MAX_TEXT_CHARS = 200;
const MAX_NAME_CHARS = 255;
const MAX_FROM = 8;
/** The last second that a date can hold. */
const MAX_SECOND = 8_640_000_000_000;
const DIGEST_CHARS = 32;
const DIGEST = new RegExp(`^[0-9a-f]{${DIGEST_CHARS}}$`, 'u');
const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u;
const FILE_NAME = /^[^/\u0000-\u001f\u007f-\u009f]+$/u;

/** `done` is the only state of a session that was stored as far as it goes. */
const STATES = ['todo', 'done', 'waiting', 'held', 'next-wake', 'over-limit', 'failed', 'tombstoned'] as const;
export type SessionState = (typeof STATES)[number];

export type CacheEntry =
  | { readonly kind: 'other' }
  /** The first folder is not there and is no folder of the project. `folders` is the length of the list then. */
  | { readonly kind: 'gone'; readonly day: string; readonly folders: number }
  /**
   * Git gave no answer, or a read gave a code that passes.
   * `pass` names the last try, or `known-only` for a look. A change of the files in `beside` starts the tries again.
   */
  | { readonly kind: 'open'; readonly tries: number; readonly pass: string; readonly beside?: string }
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
    /** The stamp of the pass of the last read, or `known-only` for a look. */
    readonly pass: string;
    /** The added agent of a held session of `add`. No reader has such a session. */
    readonly agent?: string;
    /** The rows of the stored session that its reader did not know at the last read. None is 0. */
    readonly unknownRows?: number;
  };

/** What `add` stored in one UTC day: the new sessions and the bytes of the inputs. */
export interface AddCount {
  readonly day: string;
  readonly sessions: number;
  readonly bytes: number;
}

/** A database that another project used too, by keyed digests of its path and of its file. */
export interface SharedDatabase {
  readonly path: string;
  readonly file: string;
  /**
   * The second since 1970 in which a scan first saw it with this project only. Of its sessions, those that start in a
   * later second are read. Without it, none is read.
   */
  readonly since?: number;
}

/** What the last scan counted for one agent. It holds no name of a file. */
export interface KeptCounts {
  /** The entry of the agent in the decision file at that scan, as text. */
  readonly cover: string;
  readonly stored: number;
  readonly waiting: number;
  readonly folderGone: number;
  readonly noAnswer: number;
  readonly held: number;
  readonly overLimit: number;
  readonly tooLarge: number;
  readonly unknownRows: number;
}

export interface AgentMarks {
  readonly shared: readonly SharedDatabase[];
  readonly startedElsewhere: Readonly<Record<string, number>>;
}

// Allow two digests, a time and JSON fields per database, and a name and count per agent. Double for white space.
export const MAX_MARKS_BYTES = 2 * (128 + MAX_SHARED_DATABASES * (2 * DIGEST_CHARS + 64) + DECISION_LIST_MAX * 64);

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
  /** The counts of each agent that the last scan covered, by its key. */
  readonly counts?: Readonly<Record<string, KeptCounts>>;
}

export const emptyCache = (): AgentsCache => ({ sessions: new Map(), folders: [], stamp: null });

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
/** A work folder that the cache can hold. */
export const isCacheFolder: Check = value =>
  typeof value === 'string' && value.length <= MAX_PATH_CHARS && isHomePath(value);

const ENTRIES: Readonly<Record<CacheEntry['kind'], Readonly<Record<string, Check>>>> = {
  other: {},
  gone: { day: matching(DAY), folders: count },
  open: { tries: count, pass: text(MAX_TEXT_CHARS), 'beside?': digest },
  bad: { sig: digest },
  large: { sig: digest, 'name?': matching(FILE_NAME, MAX_NAME_CHARS) },
  ours: {
    id: sessionId, start: text(MAX_TEXT_CHARS), from: listOf(digest, MAX_FROM),
    state: value => STATES.some(state => state === value), sig: optionalDigest, cover: text(MAX_TEXT_CHARS),
    pass: text(MAX_TEXT_CHARS), 'agent?': isAddedAgent, 'unknownRows?': count,
  },
};

const isAddCount: Check = value => exact(value, { day: matching(DAY), sessions: count, bytes: count });
/** A second since 1970 that is a time. */
const isSecond: Check = value => count(value) && Number(value) <= MAX_SECOND;
const isShared: Check = value => exact(value, { path: digest, file: digest, 'since?': isSecond });

const KEPT_COUNTS: Readonly<Record<keyof KeptCounts, Check>> = {
  cover: text(MAX_TEXT_CHARS), stored: count, waiting: count, folderGone: count, noAnswer: count, held: count,
  overLimit: count, tooLarge: count, unknownRows: count,
};

function agentCounts(value: unknown, check: Check): boolean {
  const fields = fieldsOf(value);
  if (fields === undefined) return false;
  const entries = Object.entries(fields);
  return entries.length <= DECISION_LIST_MAX && entries.every(([agent, counts]) => parseAgentKey(agent).ok && check(counts));
}

export function readMarks(p: ProjectRef): Result<AgentMarks> {
  const safe = guardPath(p, AGENTS_MARKS_PATH, 'read');
  if (!safe.ok) return safe;
  const bytes = readPrivate(storePath(p, AGENTS_MARKS_PATH), MAX_MARKS_BYTES);
  if (!bytes.ok) return bytes.error.code === 'NOT_FOUND' ? ok({ shared: [], startedElsewhere: {} }) : bytes;
  if (!isUtf8(bytes.value)) return err('BAD_INPUT');
  const json = parseJson(bytes.value.toString('utf8'));
  if (!json.ok || !exact(json.value, {
    v: value => value === 1,
    shared: listOf(isShared, MAX_SHARED_DATABASES),
    startedElsewhere: value => agentCounts(value, count),
  })) return err('BAD_INPUT');
  return ok({
    shared: json.value['shared'] as AgentMarks['shared'],
    startedElsewhere: json.value['startedElsewhere'] as AgentMarks['startedElsewhere'],
  });
}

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
    folders: listOf(isCacheFolder, MAX_CACHE_FOLDERS),
    sessions: isSessions,
    held: listOf(sessionId, MAX_CACHE_SESSIONS),
    'unread?': count,
    'add?': isAddCount,
    'tried?': count,
    'counts?': value => agentCounts(value, counts => exact(counts, KEPT_COUNTS)),
  })) return undefined;
  const file = json.value;
  const unread = file['unread'] as number | undefined;
  const add = file['add'] as AddCount | undefined;
  const tried = file['tried'] as number | undefined;
  const counts = file['counts'] as AgentsCache['counts'];
  return {
    sessions: new Map(Object.entries(file['sessions'] as Readonly<Record<string, CacheEntry>>)),
    folders: file['folders'] as readonly string[],
    stamp: file['stamp'] as string | null,
    ...(unread === undefined ? {} : { unread }),
    ...(add === undefined ? {} : { add }),
    ...(tried === undefined ? {} : { tried }),
    ...(counts === undefined ? {} : { counts }),
  };
}

export function readCache(p: ProjectRef): Result<AgentsCache> {
  const safe = guardPath(p, AGENTS_CACHE_PATH, 'read');
  if (!safe.ok) return safe;
  const bytes = readPrivate(storePath(p, AGENTS_CACHE_PATH), MAX_CACHE_BYTES);
  if (!bytes.ok) {
    return bytes.error.code === 'NOT_FOUND' || bytes.error.code === 'INPUT_TOO_LARGE' ? ok(emptyCache()) : bytes;
  }
  return ok(decode(bytes.value) ?? emptyCache());
}
