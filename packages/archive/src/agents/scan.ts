import { realpathSync } from 'node:fs';
import { basename, dirname, sep } from 'node:path';
import { err, ok } from '@internal/contract';
import type { DecisionFile, ErrorCode, ProjectRef, Result, SessionId } from '@internal/contract';
import { BACKFILL_LIMITS } from '../capture/backfill.js';
import { isWithin, sessionFolderOwner } from '../capture/source-root.js';
import type { RootCache, SessionFolderOwner } from '../capture/source-root.js';
import { logError } from '../errlog.js';
import { statPath } from '../fsx.js';
import { gitTracked, gitWorktrees } from '../git.js';
import { createIndexer } from '../index/writer.js';
import { isInstalled } from '../install/install.js';
import { normalizeTime } from '../parser/map.js';
import { recheckProject } from '../project.js';
import type { FormSourceLocator } from '../redact/rerun.js';
import type { RedactionRunner } from '../redact/runner.js';
import { findHeader } from '../store/headers.js';
import { readHeld } from '../store/held.js';
import { sideOf } from '../store/side-file.js';
import { readState } from '../store/state.js';
import { readTombstones } from '../store/tombstones.js';
import { MAX_GROUP_BYTES, MAX_GROUP_EVENTS, MAX_GROUP_SESSIONS, isFatal, writeGroup } from '../store/writer.js';
import type { BatchResult, CaptureOptions } from '../store/writer.js';
import { MAX_CACHE_FOLDERS, readCache, writeCache } from './cache.js';
import type { CacheEntry, KeptCounts, SharedDatabase } from './cache.js';
import { coverText } from './decision-read.js';
import { coveredAgent, decide, readDecision } from './decision.js';
import type { FormSource } from './form.js';
import { cacheDigest, sessionIdFor } from './identity.js';
import { ingestSession, ingestToShare } from './ingest.js';
import type { HeldSession, IngestOptions, IngestResult } from './ingest.js';
import { AGENT_READERS, LIST_LIMITS } from './readers.js';
import type { AgentReader, ListLimits, ListedSession, SessionHead } from './readers.js';
import { MAX_FORGET_DEPTH } from './subagents.js';
import { AGENT_TABLE, sessionPlaces } from './table.js';
import type { AgentTable } from './table.js';

/**
 * One round of the scan for the sessions of other agents: list them, check the project of each new one, decide which
 * ones join, and read those that changed, in order and within the limits of a round. Nothing of a session of another
 * project is kept but a keyed digest. A managed project is not scanned, and neither is one with no install record:
 * `uninstall` removes the record and keeps the store.
 */

export interface ScanLimits {
  /** The most source files that one round reads. The first session is always read. */
  readonly files: number;
  /** The most plain bytes that one round reads. The first session is always read. */
  readonly bytes: number;
  /** The most sessions of which one round reads the start. */
  readonly checks: number;
  readonly list: ListLimits;
}

export const SCAN_LIMITS: ScanLimits = Object.freeze({ ...BACKFILL_LIMITS, checks: 1_000, list: LIST_LIMITS });
export const MAX_GIT_TRIES = 20;
/** Of the sessions that started before the moment of their agent, this many of the newest ones reach the notes. */
const NEWEST_WITH_NOTES = 10;
const MAX_NAMES = 100;
/** A round ends at this many sessions with a fault of their own, so that a fault of the whole store still ends it. */
const MAX_FAULTY_SESSIONS = 3;
/** A read that failed with one of these is tried again in the next pass, also with no change of its files. */
const PASSING: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['LOCK_BUSY', 'IO_ERROR', 'CONCURRENT_CHANGE']);
/** Raise the number when a repair lets sessions be read that failed before. */
const FAILED_MARK = 'failed 1';

export interface ScanOptions extends CaptureOptions {
  readonly env: NodeJS.ProcessEnv;
  /** The runner for the next session, or none, which ends the round. The caller owns it and closes it. */
  readonly runner: () => RedactionRunner | undefined;
  /** False ends the round, as for a capture. */
  readonly consent?: () => boolean;
  readonly table?: AgentTable;
  readonly readers?: readonly AgentReader[];
  readonly limits?: Partial<ScanLimits>;
  /** The most stored keys of a session. A test passes less. */
  readonly maxKeys?: number;
  readonly roots?: RootCache;
  /** The `git worktree list` call. A test passes a fake. */
  readonly worktrees?: (root: string) => Result<readonly string[]>;
  /** The wall clock, in milliseconds since the epoch. */
  readonly now?: () => number;
  /** Read only the known sessions whose files changed. No new session is checked, and the stamp stays. */
  readonly knownOnly?: boolean;
  /** Asked between two sessions. True ends the round early, and `more` is true. */
  readonly interrupted?: () => boolean;
}

export interface AgentCounts {
  readonly stored: number;
  readonly waiting: number;
  readonly folderGone: number;
  readonly noAnswer: number;
  readonly held: number;
  readonly overLimit: number;
  /** `names` are the files of sessions of this project only. */
  readonly tooLarge: { readonly count: number; readonly names: readonly string[] };
  /** The sessions that began in another folder and are now in this project. They are not stored. None is 0. */
  readonly startedElsewhere?: number;
}

export type ScanLimit = 'listing' | 'folders' | 'checks' | 'round' | 'cache' | 'names';

export interface ScanReport {
  readonly outcome: 'ran' | 'managed' | 'no-decision' | 'no-agent';
  readonly agents: Readonly<Record<string, AgentCounts>>;
  /** The new events. */
  readonly added: number;
  /** True if the next round has more to do. */
  readonly more: boolean;
  /** The end of the last full pass. */
  readonly stamp: string | null;
  /** True if this round kept a new fact about a session. With none, a next round would do the same. */
  readonly progress: boolean;
  /** Each limit that was reached. */
  readonly limits: readonly ScanLimit[];
  /** For each agent, the files of this project that its reader refuses. An agent with none is left out. */
  readonly refused?: Readonly<Record<string, number>>;
}

interface Agent {
  readonly reader: AgentReader;
  readonly places: readonly string[];
  /** The entry of the agent in the decision file, as text. A waiting session is decided again when it changes. */
  readonly cover: string;
  /** The moment of that entry, in milliseconds. */
  readonly since: number;
}

interface Found {
  readonly agent: Agent;
  readonly session: ListedSession;
  /** The digest that names the session in the cache. */
  readonly key: string;
  /** The digest of the version of its reader, of `partial` and of the names, sizes and times of its files. */
  readonly sig: string;
  /**
   * True if a database that can hold the session is not in this round. No read of it is whole then, so no stored event
   * is marked as gone. The session is read again when the database is back.
   */
  readonly partial: boolean;
}

type Ours = Extract<CacheEntry, { kind: 'ours' }>;

interface Round {
  readonly p: ProjectRef;
  readonly options: ScanOptions;
  readonly hmac: Buffer;
  readonly decision: DecisionFile;
  readonly folders: readonly string[];
  readonly roots: RootCache;
  /** The stamp of the last full pass. A read or a try that carries it was in this pass. */
  readonly pass: string;
  readonly day: string;
  readonly listed: Map<string, Found>;
  readonly entries: Map<string, CacheEntry>;
  readonly changed: Map<string, CacheEntry>;
  /** The origins that this round looked at, so that a long line is read once. */
  readonly origins: Map<string, Origin>;
  /** For each database that this round tested: the answer. Its sessions share one file, so it is tested one time. */
  readonly access: Map<string, Access>;
  /** The databases that were busy in this round. No further session of them is tried in it. */
  readonly busy: Set<string>;
}

/** What the list of the sessions and the checks of one of them read. A rerun has this much of a round. */
type View = Pick<Round, 'p' | 'hmac' | 'folders' | 'roots' | 'listed' | 'access'>
  & { readonly options: Pick<ScanOptions, 'now'> };

/** A look at an origin that failed for a short time, so that there is no answer in this pass. */
interface Retry {
  readonly retry: ErrorCode;
}

/** A session that another one comes from. A stored one has joined already. */
type Origin = 'stored' | 'unknown' | Retry | SessionHead;

const nothing = (outcome: ScanReport['outcome']): Result<ScanReport> =>
  ok({ outcome, agents: {}, added: 0, more: false, stamp: null, progress: false, limits: [] });

function set(round: Round, key: string, entry: CacheEntry): void {
  round.entries.set(key, entry);
  round.changed.set(key, entry);
}

function log(round: View, code: ErrorCode, sessionId?: SessionId): void {
  // Only a session of this project is named. A failed log never stops the scan.
  logError(round.p, sessionId === undefined ? { code } : { code, sessionId });
}

type AgentChoice = Pick<ScanOptions, 'env' | 'table' | 'readers'>;

/** True if a scan could read a session: an installed stand-alone project with a decision that covers an agent. */
export function canScan(p: ProjectRef, options: AgentChoice): boolean {
  if (!isInstalled(p)) return false;
  const decision = readDecision(p);
  return decision.state === 'valid' && readableAgents(options, decision.decision).length > 0;
}

/** The active agents that the decision file names and does not turn off, with a reader and a known place. */
function readableAgents(options: AgentChoice, decision: DecisionFile): readonly Agent[] {
  const table = options.table ?? AGENT_TABLE;
  return (options.readers ?? AGENT_READERS).flatMap(reader => {
    const row = table.find(found => found.key === reader.agent);
    const covered = row === undefined ? undefined : coveredAgent(decision, row);
    if (row === undefined || covered === undefined) return [];
    const places = sessionPlaces(row, options.env);
    // A reader with places of the project needs no place of the table.
    const given = !places.ok ? undefined : places.value ?? (reader.projectPlaces === undefined ? undefined : []);
    if (given === undefined) return [];
    return [{ reader, places: given, cover: coverText(covered), since: Date.parse(covered.since) }];
  });
}

/** The work folders of the cache and those that Git names now. A list with no answer stays as it was. */
function workFolders(
  p: ProjectRef, known: readonly string[], options: Pick<ScanOptions, 'worktrees'>,
): Result<{ readonly folders: readonly string[]; readonly limited: boolean }> {
  const location = recheckProject(p);
  if (!location.ok) return location;
  // With no Git there is no list of work folders. The project folder is the one.
  if (location.value.commonDir === null) return ok({ folders: [...new Set([...known, p.root])], limited: false });
  const listed = (options.worktrees ?? gitWorktrees)(p.root);
  if (!listed.ok) return ok({ folders: known, limited: listed.error.code === 'INPUT_TOO_LARGE' });
  const all = [...new Set([...known, ...listed.value])];
  return ok({ folders: all.slice(0, MAX_CACHE_FOLDERS), limited: all.length > MAX_CACHE_FOLDERS });
}

/** `unknown` is a file of which there is no answer now. */
type Access = 'yes' | 'tracked' | 'unknown';

/**
 * Whether one file of a session may be read. A file inside the project folder, or inside a work folder, is read only if
 * Git says that it is not tracked, so that no file of the project stands for a session. Git is asked in the folder of
 * the file, so the nearest repository answers.
 */
function accessOf(round: View, path: string): Access {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return 'unknown';
  }
  if (![round.p.root, ...round.folders].some(folder => real.startsWith(`${folder}${sep}`))) return 'yes';
  const tracked = gitTracked(dirname(real), basename(real));
  if (!tracked.ok) return 'unknown';
  return tracked.value ? 'tracked' : 'yes';
}

/** Whether the files of the session may be read. */
function mayRead(round: View, session: ListedSession): Access {
  for (const { path, signal } of session.files) {
    const access = (signal === undefined ? undefined : round.access.get(path)) ?? accessOf(round, path);
    if (signal !== undefined) round.access.set(path, access);
    if (access !== 'yes') return access;
  }
  return 'yes';
}

/**
 * The file of a session with a `signal`, which other sessions share: its database, or a history file of Aider. What this
 * module says of a session of a database holds for each of them, but such a history file has no log, is never busy and
 * stays in its folder.
 */
const databaseOf = (session: ListedSession): string | undefined =>
  session.files.find(file => file.signal !== undefined)?.path;

function isBusy(round: Round, session: ListedSession): boolean {
  const database = databaseOf(session);
  return database !== undefined && round.busy.has(database);
}

/** Keep a database that was busy. `code` is the fault that its reader gave for this session, not one of the store. */
function noteBusy(round: Round, session: ListedSession, code: ErrorCode | undefined): void {
  const database = databaseOf(session);
  if (code === 'LOCK_BUSY' && database !== undefined) round.busy.add(database);
}

const digestOf = (round: View, agent: Agent, nativeId: string): string =>
  cacheDigest(round.hmac, [agent.reader.agent, nativeId]);

/** An origin from the store, or else from its own first row. */
function originOf(round: Round, agent: Agent, nativeId: string): Result<Origin> {
  const key = digestOf(round, agent, nativeId);
  const known = round.origins.get(key);
  if (known !== undefined) return ok(known);
  const keep = (origin: Origin): Result<Origin> => {
    round.origins.set(key, origin);
    return ok(origin);
  };
  const id = sessionIdFor('reader', agent.reader.agent, nativeId);
  if (id.ok) {
    const header = findHeader(round.p, id.value);
    if (header.ok) return keep('stored');
    // The id of the origin names the stored file that the person has to repair.
    if (header.error.code === 'UNTRUSTED_FILE') log(round, header.error.code, id.value);
    if (isFatal(header.error.code)) return header;
  }
  const listed = round.listed.get(key);
  if (listed === undefined || mayRead(round, listed.session) !== 'yes') return keep('unknown');
  if (isBusy(round, listed.session)) return keep({ retry: 'LOCK_BUSY' });
  const head = agent.reader.head(listed.session, round.hmac);
  if (!head.ok && PASSING.has(head.error.code)) {
    noteBusy(round, listed.session, head.error.code);
    return keep({ retry: head.error.code });
  }
  return keep(head.ok && head.value.nativeId === nativeId ? head.value : 'unknown');
}

/**
 * A session joins only if its whole line of origins joins. The line is followed level by level, at most
 * `MAX_FORGET_DEPTH` levels. A longer line waits, and so does a circle, as it has no end. A look that failed for a
 * short time gives no verdict.
 */
function verdict(round: Round, agent: Agent, head: SessionHead): Result<'todo' | 'waiting' | Retry> {
  const joins = (start: string, parent: 'none' | 'unknown'): boolean =>
    decide(round.decision, { agent: agent.reader.agent, start, estimated: false, parent }) === 'join';
  // A session that joins with an unknown origin needs no look at its origins.
  if (joins(head.startedAt, 'unknown')) return ok('todo');
  // Without `init` a session joins only if it is new and it gives the id of each parent that it names.
  const mayJoin = (of: SessionHead): boolean => joins(of.startedAt, 'none') && of.unnamedParent !== true;
  if (!mayJoin(head)) return ok('waiting');
  let level = head.parents;
  for (let depth = 0; depth < MAX_FORGET_DEPTH && level.length > 0; depth += 1) {
    const next = new Set<string>();
    for (const nativeId of level) {
      const origin = originOf(round, agent, nativeId);
      if (!origin.ok) return origin;
      if (origin.value === 'stored') continue;
      if (origin.value === 'unknown') return ok('waiting');
      if ('retry' in origin.value) return ok(origin.value);
      if (!mayJoin(origin.value)) return ok('waiting');
      for (const from of origin.value.parents) next.add(from);
    }
    level = [...next];
  }
  return ok(level.length === 0 ? 'todo' : 'waiting');
}

/** The mark of a session that could not be read, as the cache holds it. */
const isMarked = (entry: CacheEntry | undefined): boolean =>
  entry?.kind === 'bad' || entry?.kind === 'large' || (entry?.kind === 'ours' && entry.state === 'failed');

/**
 * The entry of a session that could not be read. A file name is kept only for a session of this project. A session of a
 * database is tried again after each change of the database, so its mark is logged one time only. `tried` is the
 * `trySig` from before this try.
 */
function unread(round: Round, found: Found, code: ErrorCode, tried: string, known?: Ours): CacheEntry {
  const { agent, session, key } = found;
  const before = round.entries.get(key);
  if (databaseOf(session) === undefined || !isMarked(before)) log(round, code, known?.id);
  const sig = markOf(round, found, tried);
  const name = code === 'INPUT_TOO_LARGE' ? agent.reader.tooLarge(session, round.hmac) : undefined;
  if (name === undefined) return { kind: 'bad', sig };
  const ours = known !== undefined || before?.kind === 'ours' || (before?.kind === 'large' && before.name !== undefined);
  return ours ? { kind: 'large', sig, name } : { kind: 'large', sig };
}

/**
 * The digest of what a try of a session depends on: its own files, the files beside it that its start is read from, and
 * for a session of a database the database and its log. It holds their size and times, so a new mode of a file counts as
 * a change too. No content is read.
 */
function trySig(round: Round, { agent, session, sig }: Found): string {
  const own = session.files.flatMap(file => (file.signal === undefined ? [file.path] : [file.path, `${file.path}-wal`]));
  const paths = [...own, ...(agent.reader.besideFiles?.(session) ?? [])];
  return cacheDigest(round.hmac, ['try', sig, ...paths.map(path => {
    const stat = statPath(path);
    return stat.ok && stat.value !== undefined ? `${stat.value.size}:${stat.value.mtimeNs}:${stat.value.ctimeNs}` : '';
  })]);
}

/**
 * What the mark of a fault holds, to see a change. A fault of a database can pass with no change of the session, so for
 * such a session it is `trySig`: the one from before the try, or the present one. A session file has its own digest.
 */
function markOf(round: Round, found: Found, tried?: string): string {
  if (databaseOf(found.session) === undefined) return found.sig;
  return tried ?? trySig(round, found);
}

/**
 * The mark of a session with the state `failed`. A new value of `FAILED_MARK` changes the mark of each one, so a session
 * that failed before the update is tried one more time with no change of its files.
 */
const failedMarkOf = (round: Round, found: Found, tried?: string): string =>
  cacheDigest(round.hmac, [FAILED_MARK, markOf(round, found, tried)]);

/**
 * The entry of a session whose folder is not one of the project, or has no answer. `tried` is the `trySig` from before
 * this try: a change of it starts the count of the tries again.
 */
function notOurs(round: Round, key: string, owner: Result<SessionFolderOwner>, tried: string): CacheEntry {
  if (owner.ok) return owner.value === 'other' ? { kind: 'other' } : { kind: 'gone', day: round.day, folders: round.folders.length };
  const before = round.entries.get(key);
  const counted = before?.kind === 'open' && (before.beside === undefined || before.beside === tried) ? before.tries : 0;
  return { kind: 'open', tries: counted + 1, pass: round.pass, beside: tried };
}

const ownerOf = (round: View, folder: string): Result<SessionFolderOwner> =>
  sessionFolderOwner(round.p, folder, round.folders, round.roots);

// The first folder of a session file does not change. A session of a database can move to another folder. The two rules
// for that follow: what a stored session does, and what one that is not stored counts as.

/**
 * True if the new rows of a stored session still belong here, though its folder is not one of the project: the folder was
 * in this project when the session was stored. It holds for a folder that is gone, and for a session of a database also
 * for a folder of another project. So a stored session of a database never becomes one of another project, and a fault of
 * the store is no answer for it.
 */
function staysHere(
  round: View, session: ListedSession, owner: Result<SessionFolderOwner>, id: SessionId,
): Result<boolean> {
  const moves = databaseOf(session) !== undefined;
  if (!owner.ok || owner.value === 'this-project' || (owner.value === 'other' && !moves)) return ok(false);
  const header = findHeader(round.p, id);
  if (header.ok) return ok(true);
  return header.error.code === 'NOT_FOUND' || !moves ? ok(false) : header;
}

/**
 * True if the listed folder of a session is in this project now. Git is asked only about a work folder of the project
 * and the folders below one.
 */
function isHereNow(round: Round, { folder }: ListedSession): boolean {
  if (folder === undefined || ![round.p.root, ...round.folders].some(work => isWithin(folder, work))) return false;
  const owner = ownerOf(round, folder);
  return owner.ok && owner.value === 'this-project';
}

/**
 * True for a session that a scan saw first in another folder and whose folder is now in this project. It stays out, so it
 * is only counted. A session that names its moves does not stay out: its check comes again.
 */
function beganElsewhere(round: Round, { agent, session, key }: Found, tombstoned: ReadonlySet<string>): boolean {
  if (session.moves === true || round.entries.get(key)?.kind !== 'other' || !isHereNow(round, session)) return false;
  // A forgotten session is not one of them.
  const id = sessionIdFor('reader', agent.reader.agent, session.id);
  return id.ok && !tombstoned.has(id.value);
}

/**
 * The entry of a session whose start gives a code that passes. A later pass checks it again, at most `MAX_GIT_TRIES`
 * times, and again that often after a change of its own files or of a file beside it. A mark as bad would stay after
 * the repair of a file beside it, as the signature of the session does not hold that file.
 */
function later(round: Round, found: Found, code: ErrorCode, tried: string, id?: SessionId): CacheEntry {
  log(round, code, id);
  return notOurs(round, found.key, err(code), tried);
}

/** Read the start of a session, check its project and decide. Nothing else of the file is read. */
function checkSession(round: Round, found: Found): Result<void> {
  const { agent, session, key } = found;
  // Taken before the read, so a repair during the read counts as a change.
  const tried = trySig(round, found);
  const access = mayRead(round, session);
  if (access !== 'yes') {
    // The mark keeps such a session from the front of the next rounds.
    set(round, key, access === 'tracked'
      ? { kind: 'bad', sig: markOf(round, found, tried) } : notOurs(round, key, err('GIT_FAILED'), tried));
    return ok(undefined);
  }
  const head = agent.reader.head(session, round.hmac);
  if (!head.ok) {
    const { code } = head.error;
    noteBusy(round, session, code);
    set(round, key, PASSING.has(code) ? later(round, found, code, tried) : unread(round, found, code, tried));
    return ok(undefined);
  }
  const { nativeId, folder, startedAt, parents } = head.value;
  const owner = ownerOf(round, folder);
  const id = sessionIdFor('reader', agent.reader.agent, nativeId);
  // A new cache knows nothing of a stored session of a database that moved, so the store is asked here too.
  const stays = id.ok && databaseOf(session) !== undefined ? staysHere(round, session, owner, id.value) : ok(false);
  if (!stays.ok) {
    set(round, key, later(round, found, stays.error.code, tried));
    return ok(undefined);
  }
  if (!stays.value && (!owner.ok || owner.value !== 'this-project')) {
    set(round, key, notOurs(round, key, owner, tried));
    return ok(undefined);
  }
  if (!id.ok) {
    set(round, key, unread(round, found, id.error.code, tried));
    return ok(undefined);
  }
  const before = round.entries.get(key);
  const unknownRows = before?.kind === 'ours' ? before.unknownRows : undefined;
  const state = verdict(round, agent, head.value);
  if (!state.ok) {
    if (state.error.code === 'UNTRUSTED_FILE') {
      log(round, state.error.code, id.value);
      // Checked again in each later pass, with no count of tries, until the stored file is repaired.
      set(round, key, { kind: 'open', tries: 1, pass: round.pass });
    }
    return state;
  }
  if (typeof state.value !== 'string') {
    set(round, key, later(round, found, state.value.retry, tried, id.value));
    return ok(undefined);
  }
  set(round, key, {
    kind: 'ours', id: id.value, start: normalizeTime(startedAt) ?? '',
    from: parents.map(parent => digestOf(round, agent, parent)), state: state.value, sig: '', cover: agent.cover, pass: '',
    // A check of the start reads no row, so the count of the last read stays.
    ...(unknownRows === undefined ? {} : { unknownRows }),
  });
  return ok(undefined);
}

function needsCheck(round: Round, found: Found): boolean {
  const { agent, key } = found;
  const entry = round.entries.get(key);
  if (entry === undefined) return true;
  switch (entry.kind) {
    // A session that names its moves can have rows of this project after it moved here.
    case 'other': return found.session.moves === true && isHereNow(round, found.session);
    case 'gone': return round.folders.length > entry.folders || round.day !== entry.day;
    case 'open': return entry.pass !== round.pass &&
      // An entry with no digest has no change to see, so its limit stays.
      (entry.tries < MAX_GIT_TRIES || (entry.beside !== undefined && entry.beside !== trySig(round, found)));
    case 'bad': case 'large': return entry.sig !== markOf(round, found);
    case 'ours': return (entry.state === 'todo' || entry.state === 'waiting') && entry.cover !== agent.cover;
  }
}

/** True if the session is not as the entry of its last read holds it. */
const isChanged = (round: Round, entry: Ours, found: Found): boolean =>
  entry.sig !== (entry.state === 'failed' ? failedMarkOf(round, found) : found.sig);

function needsRead(round: Round, entry: Ours, found: Found, letIn: ReadonlySet<string>): boolean {
  switch (entry.state) {
    case 'todo': return true;
    case 'done': case 'over-limit': case 'failed': return isChanged(round, entry, found);
    case 'held': return letIn.has(entry.id);
    case 'next-wake': return entry.pass !== round.pass || isChanged(round, entry, found);
    case 'waiting': case 'tombstoned': return false;
  }
}

interface Candidate {
  readonly found: Found;
  readonly entry: Ours;
}

const moment = (start: string): number => Date.parse(start) || 0;

/** Newest start first. The digest makes the order of two equal times the same in each round. */
const newestFirst = (a: Candidate, b: Candidate): number =>
  moment(b.entry.start) - moment(a.entry.start) || (a.found.key < b.found.key ? -1 : Number(a.found.key > b.found.key));

/** Gemini CLI first, as it deletes its sessions early. Each session comes after the ones that it comes from. */
function inOrder(candidates: readonly Candidate[]): readonly Candidate[] {
  const early = ({ found }: Candidate): number => (found.agent.reader.agent === 'gemini-cli' ? 0 : 1);
  const byKey = new Map(candidates.map(candidate => [candidate.found.key, candidate]));
  const seen = new Set<string>();
  const ordered: Candidate[] = [];
  const take = (candidate: Candidate, depth: number): void => {
    if (seen.has(candidate.found.key)) return;
    seen.add(candidate.found.key);
    for (const from of depth < MAX_FORGET_DEPTH ? candidate.entry.from : []) {
      const parent = byKey.get(from);
      if (parent !== undefined) take(parent, depth + 1);
    }
    ordered.push(candidate);
  };
  for (const candidate of candidates.toSorted((a, b) => early(a) - early(b) || newestFirst(a, b))) take(candidate, 0);
  return ordered;
}

/**
 * The count of the sessions of `open` that are not settled. A session behind a held one waits for a person, so it does
 * not count. `open` holds each session after the ones that it comes from.
 */
function waitingCount(round: Round, open: readonly Candidate[], settled: ReadonlySet<string>): number {
  // A session that was let in is still marked as held until its read.
  const unsettled = new Set(open.map(({ found }) => found.key).filter(key => !settled.has(key)));
  const behind = new Set<string>();
  const stops = (key: string): boolean => {
    const entry = round.entries.get(key);
    return behind.has(key) || (entry?.kind === 'ours' && entry.state === 'held' && !unsettled.has(key));
  };
  let count = 0;
  for (const { found, entry } of open) {
    if (settled.has(found.key)) continue;
    if (entry.from.some(stops)) behind.add(found.key);
    else count += 1;
  }
  return count;
}

/** The sessions that reach the notes. The rule looks at start times only, so each round gives the same answer. */
function withNotes(agents: readonly Agent[], mine: readonly Candidate[]): ReadonlySet<string> {
  return new Set(agents.flatMap(agent => {
    const own = mine.filter(candidate => candidate.found.agent === agent);
    const isNew = (candidate: Candidate): boolean => moment(candidate.entry.start) > agent.since;
    const older = own.filter(candidate => !isNew(candidate)).toSorted(newestFirst).slice(0, NEWEST_WITH_NOTES);
    return [...own.filter(isNew), ...older].map(candidate => candidate.found.key);
  }));
}

/**
 * The source with no origin in another project: the store would hold an id of that session. Such a session is never in
 * this store, so there is nothing to link to.
 */
function withoutOtherProjects(round: Round, agent: Agent, source: FormSource): FormSource {
  const other = (nativeId: string): boolean => round.entries.get(digestOf(round, agent, nativeId))?.kind === 'other';
  const { parent, copyOf } = source.session;
  return {
    ...source,
    session: {
      ...source.session,
      parent: parent === null || other(parent) ? null : parent,
      copyOf: copyOf === null || other(copyOf.nativeId) ? null : copyOf,
    },
  };
}

/**
 * True for a copy whose original is on the disk, not stored and read again later: a copy that is stored before its
 * original stores all its rows a second time. Of two sessions of the store's list, only the one that began earlier is
 * waited for, so that two copies never wait for each other. The checks of a start have an end.
 */
function awaitsOriginal(round: Round, agent: Agent, entry: Ours, { session: { copyOf } }: FormSource): boolean {
  if (copyOf === null || copyOf.agent !== agent.reader.agent) return false;
  const key = digestOf(round, agent, copyOf.nativeId);
  const original = round.listed.has(key) ? round.entries.get(key) : undefined;
  if (original?.kind === 'open') return original.tries < MAX_GIT_TRIES;
  if (original?.kind !== 'ours' || (original.state !== 'todo' && original.state !== 'next-wake')) return false;
  if (moment(original.start) >= moment(entry.start)) return false;
  const header = findHeader(round.p, original.id);
  return !header.ok && header.error.code === 'NOT_FOUND';
}

/** The source, with no read that is whole: a stored event that it does not give is not marked as gone. */
function neverWhole(source: FormSource): FormSource {
  return {
    ...source,
    open(offsets) {
      const read = source.open(offsets);
      if (!read.ok) return read;
      const { fromStart, next } = read.value;
      return ok({
        fromStart,
        next: () => {
          const chunk = next();
          return chunk.ok ? ok({ ...chunk.value, whole: false }) : chunk;
        },
      });
    },
  };
}

/** The source, with a count of the plain bytes that are read and the last error that the source itself gave. */
function counted(source: FormSource) {
  let bytes = 0;
  let failure: ErrorCode | undefined;
  const seen = <T>(result: Result<T>): Result<T> => {
    if (!result.ok) failure = result.error.code;
    return result;
  };
  const wrapped: FormSource = {
    session: source.session,
    reader: source.reader,
    open(offsets) {
      const read = seen(source.open(offsets));
      if (!read.ok) return read;
      const { fromStart, next } = read.value;
      const at = new Map(Object.entries(fromStart ? {} : offsets?.files ?? {}).map(([name, file]) => [name, file.offset]));
      return ok({
        fromStart,
        next: () => {
          const chunk = seen(next());
          for (const [name, file] of Object.entries(chunk.ok ? chunk.value.files : {})) {
            bytes += Math.max(0, file.offset - (at.get(name) ?? 0));
            at.set(name, file.offset);
          }
          return chunk;
        },
      });
    },
  };
  return { source: wrapped, bytes: () => bytes, failure: () => failure };
}

/**
 * `checkSession`, where `faulty` marks a session with a fault of its own: a stored file that can not be trusted, or a
 * throw. Its entry is kept, and the scan goes on.
 */
function checkOne(round: Round, found: Found): Result<{ readonly faulty: boolean }> {
  try {
    const checked = checkSession(round, found);
    if (checked.ok) return ok({ faulty: false });
    return checked.error.code === 'UNTRUSTED_FILE' ? ok({ faulty: true }) : checked;
  } catch {
    const before = round.entries.get(found.key);
    set(round, found.key,
      unread(round, found, 'INTERNAL', trySig(round, found), before?.kind === 'ours' ? before : undefined));
    return ok({ faulty: true });
  }
}

/**
 * The install record and the decision are read again before each session and each write of it. A write asks under the
 * main lock, so no row is stored after `uninstall` returned. `yes` means that the file is valid, `off` does not name
 * the agent, and the entry of the agent is the one of the start of the round. `ended` ends the worker.
 */
function coverNow(p: ProjectRef, { reader, cover }: Agent): 'yes' | 'no' | 'ended' {
  if (!isInstalled(p)) return 'ended';
  const now = readDecision(p);
  if (now.state !== 'valid') return now.state === 'managed' ? 'ended' : 'no';
  const { off, agents } = now.decision;
  const entry = Object.hasOwn(agents, reader.agent) ? agents[reader.agent] : undefined;
  return !off.includes(reader.agent) && coverText(entry) === cover ? 'yes' : 'no';
}

interface Read {
  /** None for a session whose agent the decision no longer covers. Its present entry stays, to be read later. */
  readonly entry?: CacheEntry;
  readonly added: number;
  readonly bytes: number;
  readonly faulty?: boolean;
}

/** A read whose write waits for a group write of the round. */
interface Waiting {
  readonly found: Found;
  readonly entry: Ours;
  readonly notes: 'yes' | 'skip';
  readonly held: HeldSession;
  /** The plain bytes that the read took from its source. */
  readonly bytes: number;
  /** The bytes of the text of the events that wait. */
  readonly textBytes: number;
  /** What the read gives after its write, or `undefined` where the session is read again. */
  readonly settle: (written: Result<BatchResult>) => Result<Read | undefined>;
}

/** How one read is made. With `share`, it can leave its write to a group write. */
type How = Pick<IngestOptions, 'conflicts' | 'beforeTests' | 'beforeWrite'> & { readonly share: boolean };

/** True if one group write can take all of them. */
function fitsOneWrite(reads: readonly Waiting[]): boolean {
  const total = (size: (read: Waiting) => number): number => reads.reduce((sum, read) => sum + size(read), 0);
  return reads.length <= MAX_GROUP_SESSIONS && total(read => read.held.member.batch.events.length) <= MAX_GROUP_EVENTS
    && total(read => read.textBytes) <= MAX_GROUP_BYTES;
}

/** The options of the writes of a round. */
function writeOptions({ options }: Round): CaptureOptions {
  const { waitMs, clock, indexer, onStep, pause } = options;
  return {
    ...(waitMs === undefined ? {} : { waitMs }), ...(clock === undefined ? {} : { clock }),
    ...(indexer === undefined ? {} : { indexer }), ...(onStep === undefined ? {} : { onStep }),
    ...(pause === undefined ? {} : { pause }),
  };
}

/**
 * The entry of a session of this project after a read that failed. With `again`, a later pass reads it with no change.
 * `tried` is the `trySig` from before the read.
 */
function failed(
  round: Round, found: Found, entry: Ours, code: ErrorCode, tried: string, again: boolean = PASSING.has(code),
): CacheEntry {
  if (again) {
    log(round, code, entry.id);
    return { ...entry, state: 'next-wake', sig: found.sig, pass: round.pass };
  }
  const without = unread(round, found, code, tried, entry);
  return without.kind === 'large' ? without
    : { ...entry, state: 'failed', sig: failedMarkOf(round, found, tried), pass: round.pass };
}

/** What a read gives, from the outcome of its ingest, after a write of its own or after a group write. */
function readOf(
  round: Round, found: Found, entry: Ours, result: Result<IngestResult>,
  { bytes, uncovered, failure, tried }: {
    readonly bytes: number; readonly uncovered: boolean; readonly tried: string; readonly failure?: ErrorCode | undefined;
  },
): Result<Read> {
  if (!result.ok) {
    const { code } = result.error;
    if (code === 'NOT_ACTIVE') return result;
    // From the source, this code is a bad file of the agent, which a change of it can repair. From the store, it is a
    // stored file of this session, which the person repairs.
    const stored = code === 'UNTRUSTED_FILE' && failure !== code;
    const again = stored || PASSING.has(code);
    return ok({ entry: failed(round, found, entry, code, tried, again), added: 0, bytes, faulty: stored });
  }
  const { outcome, added } = result.value;
  // A change of the decision ends the sessions of that agent only. Each other refusal ends the worker.
  if (outcome === 'refused') return uncovered ? ok({ added, bytes }) : err('NOT_ACTIVE');
  // Only a send of `add` gives these two, so a reader never does.
  const state = outcome === 'unsafe' || outcome === 'not-admitted' ? 'failed' : outcome;
  const { unknownRows: kept, ...rest } = entry;
  // With no side file to read, such as for a held session, the count of the last read stays.
  const unknown = unknownRowsOf(round.p, entry.id) ?? kept ?? 0;
  const sig = state === 'failed' ? failedMarkOf(round, found, tried) : found.sig;
  return ok({
    entry: { ...rest, state, sig, pass: round.pass, ...(unknown > 0 ? { unknownRows: unknown } : {}) },
    added, bytes,
  });
}

async function readSession(
  round: Round, found: Found, entry: Ours, notes: 'yes' | 'skip', runner: RedactionRunner, { share, ...hooks }: How,
): Promise<Result<Read | Waiting>> {
  const { p, options } = round;
  const tried = trySig(round, found);
  const source = found.agent.reader.source(found.session, round.hmac, folder => ownerOf(round, folder));
  if (!source.ok) {
    const { code } = source.error;
    noteBusy(round, found.session, code);
    // With a file beside the session, the next tries are checks of its start, which have an end.
    const { besideFiles, inPlace } = found.agent.reader;
    const recheck = besideFiles !== undefined && PASSING.has(code) && !(inPlace && findHeader(p, entry.id).ok);
    const after = recheck ? later(round, found, code, tried, entry.id) : failed(round, found, entry, code, tried);
    return ok({ entry: after, added: 0, bytes: 0 });
  }
  // The files were checked by their start. The folder is checked again directly before the read of their rows.
  const owner = ownerOf(round, source.value.session.folder);
  const stays = staysHere(round, found.session, owner, entry.id);
  if (!stays.ok) {
    return ok({ entry: failed(round, found, entry, stays.error.code, tried, true), added: 0, bytes: 0 });
  }
  if (!stays.value && (!owner.ok || owner.value !== 'this-project')) {
    return ok({ entry: notOurs(round, found.key, owner, tried), added: 0, bytes: 0 });
  }
  const linked = withoutOtherProjects(round, found.agent, source.value);
  if (awaitsOriginal(round, found.agent, entry, linked)) {
    return ok({ entry: failed(round, found, entry, 'CONCURRENT_CHANGE', tried), added: 0, bytes: 0 });
  }
  const read = counted(found.partial ? neverWhole(linked) : linked);
  const { maxKeys } = options;
  let uncovered = false;
  const consent = (): boolean => {
    if (options.consent?.() === false) return false;
    const covered = coverNow(p, found.agent);
    uncovered ||= covered === 'no';
    return covered === 'yes';
  };
  const given: IngestOptions = {
    ...writeOptions(round), ...hooks, runner, notes, consent, ...(maxKeys === undefined ? {} : { maxKeys }),
  };
  const result = share ? await ingestToShare(p, read.source, given) : await ingestSession(p, read.source, given);
  noteBusy(round, found.session, read.failure());
  // A reader of a shared file gives no offsets, so the measure of its session stands for the bytes that were read.
  const bytes = read.bytes() +
    found.session.files.reduce((sum, file) => sum + (file.signal === undefined ? 0 : file.size), 0);
  if (!result.ok || !('member' in result.value)) {
    const done = result.ok ? ok(result.value as IngestResult) : result;
    return readOf(round, found, entry, done, { bytes, uncovered, tried, failure: read.failure() });
  }
  // What waits keeps no source and no reader, so `settle` uses neither.
  const held = result.value;
  return ok({
    found, entry, notes, held, bytes,
    textBytes: held.member.batch.events.reduce((sum, event) => sum + Buffer.byteLength(event.text), 0),
    settle: written => {
      const settled = held.settle(written);
      if (!settled.ok) return readOf(round, found, entry, settled, { bytes, uncovered, tried });
      return settled.value === undefined ? ok(undefined)
        : readOf(round, found, entry, ok(settled.value), { bytes, uncovered, tried });
    },
  });
}

/** The rows of a stored session that its reader did not know, from its side file, or `undefined` with none to read. */
function unknownRowsOf(p: ProjectRef, id: SessionId): number | undefined {
  const header = findHeader(p, id);
  if (!header.ok) return undefined;
  const side = sideOf(p, header.value);
  return side?.unknown.reduce((sum, rows) => sum + rows.count, 0);
}

/** `readSession`, where a throw is a fault of that session. */
async function readOne(
  round: Round, found: Found, entry: Ours, notes: 'yes' | 'skip', runner: RedactionRunner, how: How,
): Promise<Result<Read | Waiting>> {
  try {
    return await readSession(round, found, entry, notes, runner, how);
  } catch {
    return ok({ entry: failed(round, found, entry, 'INTERNAL', trySig(round, found)), added: 0, bytes: 0, faulty: true });
  }
}

function isStored(round: Round, agent: Agent, { state, id }: Ours): boolean {
  if (state === 'done') return true;
  // A document that is written in place can be cut or change now. What was stored from it is still there.
  return agent.reader.inPlace === true && (state === 'failed' || state === 'next-wake') && findHeader(round.p, id).ok;
}

function countsOf(
  round: Round, agent: Agent, blocked: ReadonlySet<string>, tombstoned: ReadonlySet<string>,
): { readonly counts: AgentCounts; readonly unknownRows: number; readonly limited: boolean } {
  const counts = { stored: 0, waiting: 0, folderGone: 0, noAnswer: 0, held: 0, overLimit: 0 };
  const names: string[] = [];
  let large = 0;
  let unknownRows = 0;
  let elsewhere = 0;
  for (const found of round.listed.values()) {
    const entry = found.agent === agent ? round.entries.get(found.key) : undefined;
    if (entry === undefined) continue;
    if (beganElsewhere(round, found, tombstoned)) elsewhere += 1;
    if (entry.kind === 'gone') counts.folderGone += 1;
    else if (entry.kind === 'open') counts.noAnswer += 1;
    else if (entry.kind === 'large') {
      large += 1;
      if (entry.name !== undefined) names.push(entry.name);
    } else if (entry.kind === 'ours') {
      if (!tombstoned.has(entry.id)) unknownRows += entry.unknownRows ?? 0;
      if (blocked.has(found.key) || entry.state === 'held') counts.held += 1;
      else if (entry.state === 'waiting') counts.waiting += 1;
      else if (entry.state === 'over-limit') counts.overLimit += 1;
      else if (!tombstoned.has(entry.id) && isStored(round, agent, entry)) counts.stored += 1;
    }
  }
  return {
    counts: {
      ...counts, tooLarge: { count: large, names: names.slice(0, MAX_NAMES) },
      ...(elsewhere > 0 ? { startedElsewhere: elsewhere } : {}),
    },
    unknownRows, limited: names.length > MAX_NAMES,
  };
}

/** The counts of one agent as the cache holds them: with no name of a file. */
const keptCounts = (agent: Agent, { counts, unknownRows }: ReturnType<typeof countsOf>): KeptCounts =>
  ({ ...counts, cover: agent.cover, tooLarge: counts.tooLarge.count, unknownRows });

/**
 * List the sessions of each agent into the round. A file that changes during the round is read in the next one. `failed`
 * are the agents with no list or only a part of one: not each of their sessions is known in this round. `refused`
 * counts, for each agent, the files of this project that its reader does not take.
 */
function list(round: View, agents: readonly Agent[], limits: ListLimits): {
  readonly limited: boolean; readonly failed: ReadonlySet<Agent>; readonly refused: Readonly<Record<string, number>>;
  readonly shared: readonly SharedDatabase[];
} {
  let limited = false;
  const failed = new Set<Agent>();
  const refused: Record<string, number> = {};
  const shared: SharedDatabase[] = [];
  const fail = (agent: Agent, code: ErrorCode): void => {
    log(round, code);
    limited = true;
    failed.add(agent);
  };
  for (const agent of agents) {
    const own = agent.reader.projectPlaces?.(agent.places, {
      p: round.p, folders: round.folders, roots: round.roots, now: round.options.now ?? Date.now,
    });
    if (own !== undefined && !own.ok) {
      fail(agent, own.error.code);
      continue;
    }
    shared.push(...own?.value.shared ?? []);
    const since = own?.value.since;
    const listing = agent.reader.list(
      own?.value.places ?? agent.places, since === undefined ? limits : { ...limits, since }, round.hmac);
    if (own !== undefined && own.value.refused.length > 0) refused[agent.reader.agent] = own.value.refused.length;
    if (!listing.ok) {
      fail(agent, listing.error.code);
      continue;
    }
    const unread = own?.value.unread ?? listing.value.unread;
    if (unread !== undefined) fail(agent, unread);
    limited ||= listing.value.limited;
    // A place that was not looked at can hold a database of any session. A reader says by itself if its own list can.
    const partial = own?.value.unread !== undefined || listing.value.partial === true;
    for (const session of listing.value.sessions) {
      const key = digestOf(round, agent, session.id);
      const files = session.files.toSorted((a, b) => (a.name < b.name ? -1 : 1));
      const parts = files.flatMap(file =>
        [file.name, String(file.size), String(file.mtimeMs), ...(file.signal === undefined ? [] : [file.signal])]);
      const sig = cacheDigest(round.hmac, ['files', agent.reader.version, ...(partial ? ['partial'] : []), ...parts]);
      round.listed.set(key, { agent, session, key, sig, partial });
    }
  }
  return { limited, failed, refused, shared };
}

export async function scanAgents(p: ProjectRef, options: ScanOptions): Promise<Result<ScanReport>> {
  const current = (): boolean => options.consent?.() !== false && isInstalled(p);
  // The managed check comes first in it, so a managed project lists and opens nothing.
  const decision = readDecision(p);
  if (decision.state !== 'valid') return nothing(decision.state === 'managed' ? 'managed' : 'no-decision');
  if (!current()) return err('NOT_ACTIVE');
  const agents = readableAgents(options, decision.decision);
  if (agents.length === 0) return nothing('no-agent');
  const state = readState(p);
  if (!state.ok) return state;
  const cache = readCache(p);
  if (!cache.ok) return cache;
  const work = workFolders(p, cache.value.folders, options);
  if (!work.ok) return work;
  const tombstones = readTombstones(p);
  if (!tombstones.ok) return tombstones;
  const tombstoned = new Set<string>(tombstones.value.map(tombstone => tombstone.session_id));
  // With no held list, a held session stays held.
  const held = readHeld(p);
  const letIn = held.ok ? held.value.letIn : new Set<string>();

  const now = options.now ?? Date.now;
  const limits = { ...SCAN_LIMITS, ...options.limits };
  const round: Round = {
    p, options: { ...options, indexer: options.indexer ?? createIndexer() }, hmac: Buffer.from(state.value.hmac_key, 'hex'),
    decision: decision.decision, folders: work.value.folders, roots: options.roots ?? new Map(),
    pass: cache.value.stamp ?? '', day: new Date(now()).toISOString().slice(0, 10),
    listed: new Map(), entries: new Map(cache.value.sessions), changed: new Map(), origins: new Map(),
    access: new Map(), busy: new Set(),
  };
  const reached = new Set<ScanLimit>();
  const lists = list(round, agents, limits.list);
  // Kept at once, so that a round that reads nothing or ends early keeps them too.
  if (lists.shared.length > 0) {
    if (!current()) return err('NOT_ACTIVE');
    const marked = writeCache(p, {
      sessions: new Map(), folders: [], stamp: null, listed: new Set(), shared: lists.shared,
    }, options);
    if (!marked.ok) return marked;
  }
  if (lists.limited) reached.add('listing');
  if (work.value.limited) reached.add('folders');

  const knownOnly = options.knownOnly === true;
  /** The reads whose writes wait for a group write. */
  let waiting: Waiting[] = [];
  // Asked each time. A round that keeps nothing yet goes on, so each round has progress.
  const stopped = (): boolean => {
    const asked = options.interrupted?.() === true;
    return asked && (round.changed.size > 0 || waiting.length > 0);
  };
  let checks = 0;
  let faulty = 0;
  const tooFaulty = (): boolean => faulty >= MAX_FAULTY_SESSIONS;
  for (const found of round.listed.values()) {
    if (tooFaulty()) break;
    // A session of a busy database stays for the next round, with no try counted.
    if (knownOnly || isBusy(round, found.session) || !needsCheck(round, found)) continue;
    if (checks >= limits.checks || stopped()) {
      reached.add('checks');
      break;
    }
    if (!current()) return err('NOT_ACTIVE');
    checks += 1;
    const checked = checkOne(round, found);
    if (!checked.ok) return checked;
    if (checked.value.faulty) faulty += 1;
  }

  const mine = [...round.listed.values()].flatMap(found => {
    const entry = round.entries.get(found.key);
    return entry?.kind === 'ours' ? [{ found, entry }] : [];
  });
  const looks = ({ found, entry }: Candidate): boolean =>
    !found.agent.reader.inPlace && entry.sig !== '' && isChanged(round, entry, found);
  const wanted = mine.filter(one => (!knownOnly || looks(one)) && needsRead(round, one.entry, one.found, letIn));
  // With a session that is not checked yet, the order and the notes are not known, so the round reads none.
  const queue = reached.has('checks') || tooFaulty() ? [] : inOrder(wanted);
  const notes = withNotes(agents, mine);
  const blocked = new Set<string>();
  const isHeld = (key: string): boolean => {
    const entry = round.entries.get(key);
    return blocked.has(key) || (entry?.kind === 'ours' && entry.state === 'held');
  };
  // Every known session that waits for a read, also one that this round does not want: a look at the known sessions
  // reads only the changed ones, and a read that has to be tried again waits for the next pass.
  const open = inOrder(mine.filter(({ found, entry }) =>
    entry.state === 'next-wake' || needsRead(round, entry, found, letIn)));
  // The sessions of `open` that wait no longer.
  const settled = new Set(open.filter(({ entry }) => tombstoned.has(entry.id)).map(({ found }) => found.key));
  const keep = (stamp: string | null, unread: number, counts?: Readonly<Record<string, KeptCounts>>) => writeCache(p, {
    sessions: round.changed, folders: round.folders, stamp, unread, listed: new Set(round.listed.keys()),
    ...(counts === undefined ? {} : { counts }),
  }, options);
  // A search that waits while this round reads needs the count now. The stamp stays until the pass ends.
  const early = queue.length === 0 ? 0 : waitingCount(round, open, settled);
  if (early > 0) {
    if (!current()) return err('NOT_ACTIVE');
    const saved = keep(null, early);
    if (!saved.ok) return saved;
  }
  let files = 0;
  let bytes = 0;
  let added = 0;
  /** Set once a group write failed. The round ends then, as a header can be above `published`. */
  let broken: ErrorCode | undefined;
  /** Keep what a read gave, after its write. */
  const keepRead = (found: Found, read: Read): void => {
    const after = read.entry;
    if (after !== undefined) {
      set(round, found.key, after);
      if (after.kind !== 'ours' || (after.state !== 'todo' && after.state !== 'next-wake')) settled.add(found.key);
    }
    if (read.faulty === true) faulty += 1;
    added += read.added;
  };
  /** The session changed between its read and the group write: it is read again, alone. */
  const readAgain = async ({ found, entry, notes: noted, held }: Waiting): Promise<Result<void>> => {
    if (isBusy(round, found.session)) return ok(undefined);
    const runner = options.runner();
    // The session still waits, so the round says that more is left.
    if (runner === undefined) {
      reached.add('round');
      return ok(undefined);
    }
    const read = await readOne(round, found, entry, noted, runner, { share: false, conflicts: held.conflicts });
    if (!read.ok) return read;
    if (!('settle' in read.value)) {
      bytes += read.value.bytes;
      keepRead(found, read.value);
    }
    return ok(undefined);
  };
  /** Write what waits. A session that does not fit in the hold time of a write goes into the next one. */
  const writeWaiting = async (): Promise<Result<void>> => {
    // Each write settles at least one session.
    for (let writes = waiting.length; writes > 0 && waiting.length > 0 && broken === undefined; writes -= 1) {
      const sent = waiting;
      waiting = [];
      let written: ReturnType<typeof writeGroup>;
      try {
        written = writeGroup(round.p, sent.map(({ held }) => held.member), writeOptions(round));
      } catch {
        broken = 'INTERNAL';
        break;
      }
      if (written.ok ? written.value.failed : written.error.code === 'IO_ERROR') broken = 'IO_ERROR';
      for (const [at, one] of sent.entries()) {
        const result = written.ok ? written.value.results[at] : written;
        if (result === undefined) {
          waiting.push(one);
          continue;
        }
        const read = one.settle(result);
        if (!read.ok) return read;
        if (read.value !== undefined) keepRead(one.found, read.value);
        else {
          const again = await readAgain(one);
          if (!again.ok) return again;
        }
      }
    }
    return ok(undefined);
  };
  // What a read asks for before it tests the store or writes: what it needs is written first.
  const hooks: Omit<How, 'share'> = {
    beforeTests: async sessions =>
      waiting.some(({ held }) => sessions.includes(held.sessionId)) ? writeWaiting() : ok(undefined),
    beforeWrite: async () => {
      const written = await writeWaiting();
      return written.ok && broken !== undefined ? err(broken) : written;
    },
  };
  for (const { found, entry } of queue) {
    if (tooFaulty()) break;
    if (!current()) return err('NOT_ACTIVE');
    const covered = coverNow(round.p, found.agent);
    if (covered === 'ended') return err('NOT_ACTIVE');
    if (covered === 'no') continue;
    if (tombstoned.has(entry.id)) {
      set(round, found.key, { ...entry, state: 'tombstoned', sig: found.sig });
      continue;
    }
    // What a session comes from is written before it is decided.
    if (waiting.some(one => entry.from.includes(one.found.key))) {
      const written = await writeWaiting();
      if (!written.ok) return written;
    }
    if (broken !== undefined) break;
    // A session that comes from a held one is not read before that one is let in.
    if (entry.from.some(isHeld)) {
      blocked.add(found.key);
      continue;
    }
    if (isBusy(round, found.session)) continue;
    const size = found.session.files.reduce((sum, file) => sum + file.size, 0);
    if (files > 0 && (files >= limits.files || bytes + size > limits.bytes || stopped())) {
      reached.add('round');
      break;
    }
    if (mayRead(round, found.session) !== 'yes') continue;
    const runner = options.runner();
    if (runner === undefined) {
      reached.add('round');
      break;
    }
    // The first read of a round writes alone: its session is stored before the next one is read.
    const how = { ...hooks, share: files > 0 };
    const read = await readOne(round, found, entry, notes.has(found.key) ? 'yes' : 'skip', runner, how);
    if (!read.ok) return read;
    // The session is not written then, so it counts as not read.
    if (broken !== undefined) break;
    files += found.session.files.length;
    bytes += read.value.bytes;
    if (!('settle' in read.value)) {
      keepRead(found, read.value);
      continue;
    }
    if (!fitsOneWrite([...waiting, read.value])) {
      const written = await writeWaiting();
      if (!written.ok) return written;
    }
    waiting.push(read.value);
  }
  const rest = await writeWaiting();
  if (!rest.ok) return rest;
  if (broken !== undefined) reached.add('round');

  if (!current()) return err('NOT_ACTIVE');
  const more = reached.has('checks') || reached.has('round');
  const stamp = more || knownOnly || tooFaulty() ? null : new Date(now()).toISOString();
  const unread = waitingCount(round, open, settled);
  // An agent with no whole list gets no counts, so that no report gives 0 for sessions that the round did not see.
  const totals = agents.filter(agent => !lists.failed.has(agent))
    .map(agent => ({ agent, ...countsOf(round, agent, blocked, tombstoned) }));
  const outdated = [...lists.failed].some(({ reader }) => cache.value.counts?.[reader.agent] !== undefined);
  // A look that read nothing and counts as the cache does has nothing to keep.
  const idle = knownOnly && !outdated && round.changed.size === 0 && unread === (cache.value.unread ?? 0);
  const written = idle ? ok({ limited: false })
    : keep(stamp, unread, Object.fromEntries(totals.map(one => [one.agent.reader.agent, keptCounts(one.agent, one)])));
  if (!written.ok) return written;
  // The marks are kept first, so that the next worker goes past these sessions.
  if (tooFaulty()) return err('UNTRUSTED_FILE');
  if (broken !== undefined) return err(broken);
  if (written.value.limited) reached.add('cache');
  if (totals.some(one => one.limited)) reached.add('names');
  return ok({
    outcome: 'ran', agents: Object.fromEntries(totals.map(one => [one.agent.reader.agent, one.counts])),
    added, more, stamp: stamp ?? cache.value.stamp, limits: [...reached],
    progress: round.changed.size > 0 && !reached.has('cache'),
    ...(Object.keys(lists.refused).length === 0 ? {} : { refused: lists.refused }),
  });
}

/** The listed sessions of the agents, by the id that the store knows each one by. */
interface Listed {
  readonly view: View;
  readonly byId: ReadonlyMap<SessionId, readonly Found[]>;
}

/**
 * List the sessions of the agents for a rerun. The note of the scan names the id of a session that it stored, also
 * where the files give another one. Nothing is written but a line in the error log for a list that failed.
 */
function listStored(p: ProjectRef, options: AgentChoice): Result<Listed> {
  // The managed check comes first in it, so a managed project lists and opens nothing.
  const decision = readDecision(p);
  if (decision.state !== 'valid' || !isInstalled(p)) return err('NOT_ACTIVE');
  const state = readState(p);
  if (!state.ok) return state;
  const cache = readCache(p);
  if (!cache.ok) return cache;
  const work = workFolders(p, cache.value.folders, {});
  if (!work.ok) return work;
  const view: View = {
    p, options: {}, hmac: Buffer.from(state.value.hmac_key, 'hex'), folders: work.value.folders, roots: new Map(),
    listed: new Map(), access: new Map(),
  };
  for (const agent of readableAgents(options, decision.decision)) {
    // One list for each agent, so that a throw of one reader leaves the others.
    try {
      list(view, [agent], SCAN_LIMITS.list);
    } catch {
      log(view, 'INTERNAL');
    }
  }
  const byId = new Map<SessionId, Found[]>();
  for (const found of view.listed.values()) {
    const entry = cache.value.sessions.get(found.key);
    const named = sessionIdFor('reader', found.agent.reader.agent, found.session.id);
    const id = entry?.kind === 'ours' ? entry.id : named.ok ? named.value : undefined;
    if (id !== undefined) byId.set(id, [...(byId.get(id) ?? []), found]);
  }
  return ok({ view, byId });
}

/** The source, read only while `covered` holds. A throw of its reader is a fault of this session only. */
function guarded(source: FormSource, covered: () => boolean): FormSource {
  const safely = <T>(read: () => Result<T>): Result<T> => {
    if (!covered()) return err('NOT_ACTIVE');
    try {
      return read();
    } catch {
      return err('INTERNAL');
    }
  };
  return {
    ...source,
    open(offsets) {
      const read = safely(() => source.open(offsets));
      if (!read.ok) return read;
      const { fromStart, next } = read.value;
      return ok({ fromStart, next: () => safely(next) });
    },
  };
}

/** The source of one listed session, after the checks that a scan makes before it reads the rows. */
function checkedSource(view: View, { agent, session }: Found, id: SessionId): Result<FormSource> {
  const covered = (): boolean => coverNow(view.p, agent) === 'yes';
  if (!covered()) return err('NOT_ACTIVE');
  const access = mayRead(view, session);
  if (access !== 'yes') return err(access === 'tracked' ? 'NOT_ACTIVE' : 'GIT_FAILED');
  const source = agent.reader.source(session, view.hmac, folder => ownerOf(view, folder));
  if (!source.ok) return source;
  const owner = ownerOf(view, source.value.session.folder);
  const stays = staysHere(view, session, owner, id);
  if (!stays.ok) return stays;
  if (!stays.value && (!owner.ok || owner.value !== 'this-project')) return err('NOT_ACTIVE');
  return ok(guarded(source.value, covered));
}

/**
 * The sources of the sessions of other agents of this project, for a rerun. A source is given only where a scan would
 * read the session, and the decision and the install record are asked again before each read of it. Nothing is listed
 * before the first session asks, and the list is made one time.
 */
export function formSourceLocator(p: ProjectRef, options: AgentChoice): FormSourceLocator {
  let listed: Result<Listed> | undefined;
  return (sessionId, canRead) => {
    if (canRead?.() === false) return err('NOT_ACTIVE');
    try {
      listed ??= listStored(p, options);
      if (!listed.ok) return listed;
      for (const found of listed.value.byId.get(sessionId) ?? []) {
        const source = checkedSource(listed.value.view, found, sessionId);
        if (source.ok) return source;
      }
      return err('NOT_FOUND');
    } catch {
      return err('INTERNAL');
    }
  };
}
