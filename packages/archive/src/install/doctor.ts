import { accessSync, constants, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HOOK_EVENTS, NAMES, ok, parseIndexName } from '@internal/contract';
import type { ErrorCode, HookEvent, ProjectRef, Result, SessionId } from '@internal/contract';
import { readCache } from '../agents/cache.js';
import type { AgentTable } from '../agents/table.js';
import { acceptedSourceFolders } from '../capture/backfill.js';
import { CATCHUP_SESSIONS, knownSessions } from '../capture/catchup.js';
import { workerPidState } from '../capture/pid.js';
import { isYoungerThan, listQueue, readQueueItem } from '../capture/queue.js';
import { CWD_WAIT_MAX_MS, findSession, locateSession } from '../capture/session-source.js';
import { sourceRoot } from '../capture/source-root.js';
import type { RootCache } from '../capture/source-root.js';
import { CAPTURE_HOLD_MS } from '../deadline.js';
import { readErrorEntries, readErrorLog } from '../errlog.js';
import type { ErrorLogEntries, ErrorLogReport } from '../errlog.js';
import { listPrivateDir, listSourceDir, statPath } from '../fsx.js';
import { archivePath, guardPath, readProjectRecord, storePath } from '../guards.js';
import type { ProjectLocation } from '../guards.js';
import { readHookMisses } from '../hook-misses.js';
import { lockState } from '../lock.js';
import { isManagedOnDisk, recheckProject, unusedLegacyStoreNote } from '../project.js';
import { dueSessions } from '../redact/due.js';
import { RULESET_VERSION } from '../redact/rules.js';
import { scanAllHeaders, scanHeaders, sharedNumbers } from '../store/headers.js';
import { readState } from '../store/state.js';
import { readSource } from '../store/sources.js';
import { readTombstones } from '../store/tombstones.js';
import { entryReport, offNotes } from './agent-entries.js';
import { otherAgents } from './other-agents.js';
import type { OtherAgentsField } from './other-agents.js';
import { probeFts5 } from './fts5.js';
import { hookCommand, insideRoot, isNearMatch, resolveHookParts, storedHookParts } from './hook-command.js';
import { ownedHooks } from './install.js';
import { mcpState } from './mcp-register.js';
import type { McpState } from './mcp-register.js';
import { checkRemovalFolders } from './purge.js';
import { listHookCommands, readSettings, readSettingsFile } from './settings-file.js';
import { listTempFolders } from './temp-folders.js';

const MAX_ENTRIES = 100_000;
const DEFAULT_CLEANUP_DAYS = 30;
const LOW_CLEANUP_DAYS = 7;
/** With more items than this, the queue is a backlog and not a few idle sessions. */
const MAX_WAITING_STARTS = 50;
const LEGACY_STORE_NOTE = 'This store is in the project folder. To get the new place: archive uninstall --purge, then archive init. This deletes the stored sessions.';

export interface DoctorOptions {
  /** The environment to inspect, and the one that finds `claude`. It defaults to the environment of this process. */
  readonly env?: NodeJS.ProcessEnv;
  /** The node binary of the hooks, and the cli entry that runs. They default to this process. */
  readonly node?: string;
  readonly entry?: string | undefined;
  /** A test seam for the FTS5 probe, injected only. */
  readonly probe?: (node: string) => Result<void>;
  /** A test seam, injected only: the most entries that the size walk visits and the most sessions that the scan reads. */
  readonly limits?: { readonly entries?: number; readonly sessions?: number };
  /** A test seam, injected only: the agents of this run. */
  readonly table?: AgentTable;
}

/** The hook events that had no session path, so they were not stored. */
function hookMissNote(p: ProjectRef): string | undefined {
  const misses = readHookMisses(p);
  if (!misses.ok) return 'Hooks: the count of the events with no session path can not be read.';
  if (misses.value === undefined) return undefined;
  const { count, last } = misses.value;
  const [events, were, them] = count === 1 ? ['event had', 'was', 'it'] : ['events had', 'were', 'them'];
  return `At least ${count} hook ${events} no session path and ${were} not stored, the last one at ${last}. ` +
    `Claude Code or another program sent ${them}.`;
}

/**
 * A byte count that says how far it can be trusted. `at-least` means that a scan limit or a read that failed cut the
 * count, so the real total is the same or larger. `unknown` means that no count was possible.
 */
export type ByteCount =
  | { readonly kind: 'exact'; readonly bytes: number }
  | { readonly kind: 'at-least'; readonly bytes: number }
  | { readonly kind: 'unknown' };

const UNKNOWN: ByteCount = Object.freeze({ kind: 'unknown' });

const counted = (bytes: number, complete: boolean): ByteCount => ({ kind: complete ? 'exact' : 'at-least', bytes });

/** Fixed fields only: counts, flags, codes and names under the data folder. No text of a session, no absolute path. */
export interface DoctorReport {
  readonly setup: 'ok' | ErrorCode | 'HOOK_MISSING' | 'HOOK_NODE_INVALID' | 'HOOK_ENTRY_INVALID';
  readonly fts5: 'ok' | 'FTS5_MISSING';
  /** The lock as `held` or `free` and nothing more. Null when it cannot be probed. */
  readonly lock: 'held' | 'free' | null;
  /** The install lock file of a non-git project, by name, when it exists. */
  readonly installLockFile: string | null;
  /** Names under `archive/` in the store that fail the guards. */
  readonly untrusted: readonly string[];
  readonly storeNote?: typeof LEGACY_STORE_NOTE | NonNullable<ReturnType<typeof unusedLegacyStoreNote>>;
  /** One line when no file can be made in the store: reads still work, but nothing new is kept. */
  readonly storeWriteNote?: string;
  /** One line when two sessions or more share a number of the store. */
  readonly sharedNumberNote?: string;
  /** One line when a rerun of the redaction has sessions to do. */
  readonly olderRulesNote?: string;
  /** One line when a session still waits after several busy writes. */
  readonly waitingNote?: string;
  /**
   * One line for each finding about other agents: the counts of the sessions that are not stored because their folder
   * is gone or because they began in another one, each entry of theirs that a person has to know about, and what waits
   * for the person.
   */
  readonly otherAgentsNotes?: readonly string[];
  /** What was found for each other agent. A managed project has none. */
  readonly otherAgents?: OtherAgentsField;
  /** One line when hook events came with no session path, or when their count can not be read. */
  readonly hookNote?: string;
  /** The index file that the user must remove, when one fails the guards. */
  readonly indexToRemove: string | null;
  readonly settings: {
    readonly cleanupPeriodDays: { readonly value: number; readonly known: boolean; readonly low: boolean };
    readonly envProblems: readonly string[];
    readonly disableAllHooks: boolean;
  };
  readonly hooks: {
    readonly missing: readonly HookEvent[];
    /** Events whose settings hold a near match of the module command. A near match is foreign. */
    readonly foreign: readonly HookEvent[];
    readonly unresolvable: boolean;
  };
  /**
   * The recall registration (contract 9.6). `mcp` is the state of the entry in the local scope of Claude Code. The CLI
   * is always present, and the MCP server only when the entry is ours, so `cliOnly` is true in every other state.
   */
  readonly recall: { readonly mcp: McpState; readonly cliOnly: boolean };
  readonly queue: { readonly backlog: number; readonly overflow: boolean };
  readonly errorLog: ErrorLogReport;
  readonly cleanup: {
    /** Folders next to the store with the temp name of this tool. `init` removes the ones that pass its checks. */
    readonly tempFolders: number;
    /** The project folder or the git folder is writable by other users (o+w), with no sticky bit. Purge and the `init` cleanup refuse. */
    readonly removalRefused: boolean;
  };
  readonly capture: { readonly lastAt: string | null; readonly stale: boolean; readonly uncapturedBytes: ByteCount };
  readonly sizes: { readonly archiveBytes: ByteCount; readonly indexBytes: ByteCount };
}

type Settings = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is Settings {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The settings files by precedence: local, project, user. A file that cannot be read adds nothing. */
function settingsFiles(p: ProjectRef, env: NodeJS.ProcessEnv): readonly Settings[] {
  const config = env[NAMES.claudeConfigDirEnv];
  const home = env['HOME'];
  const user = config !== undefined && config !== '' ? config : home === undefined || home === '' ? undefined : join(home, NAMES.claudeDir);
  const paths = [
    join(p.root, NAMES.claudeDir, NAMES.settingsLocal), join(p.root, NAMES.claudeDir, `settings${NAMES.jsonSuffix}`),
    ...(user === undefined ? [] : [join(user, `settings${NAMES.jsonSuffix}`)]),
  ];
  const files: Settings[] = [];
  for (const path of paths) {
    const read = readSettingsFile(path);
    if (read.ok && read.value !== undefined) files.push(read.value);
  }
  return files;
}

function reportSettings(files: readonly Settings[], env: NodeJS.ProcessEnv): DoctorReport['settings'] {
  const effective = (key: string): unknown => files.find(file => Object.hasOwn(file, key))?.[key];
  const days = effective('cleanupPeriodDays');
  const known = typeof days === 'number' && Number.isFinite(days) && days >= 0;
  const value = known ? days : DEFAULT_CLEANUP_DAYS;
  const envProblems: string[] = [];
  for (const file of files) {
    const section = file['env'];
    if (!isObject(section)) continue;
    if (Object.hasOwn(section, NAMES.internalEnv)) envProblems.push(`${NAMES.internalEnv} in settings`);
  }
  if (env[NAMES.internalEnv] !== undefined) envProblems.push(`${NAMES.internalEnv} in environment`);
  return {
    cleanupPeriodDays: { value, known, low: value < LOW_CLEANUP_DAYS },
    envProblems: [...new Set(envProblems)],
    disableAllHooks: files.some(file => file['disableAllHooks'] === true),
  };
}

function reportHooks(p: ProjectRef, node: string, entry: string | undefined): DoctorReport['hooks'] {
  const parts = resolveHookParts(p.root, { node, entry });
  const local = readSettingsFile(join(p.root, NAMES.claudeDir, NAMES.settingsLocal));
  const settings = local.ok && local.value !== undefined ? local.value : {};
  if (!parts.ok) return { missing: [...HOOK_EVENTS], foreign: [], unresolvable: true };
  const missing: HookEvent[] = [];
  const foreign: HookEvent[] = [];
  for (const event of HOOK_EVENTS) {
    const commands = listHookCommands(settings, event);
    if (!commands.includes(hookCommand(parts.value, event))) missing.push(event);
    if (commands.some(command => isNearMatch(command, parts.value, event))) foreign.push(event);
  }
  return { missing, foreign, unresolvable: false };
}

function usableNode(root: string, node: string): boolean {
  try {
    const path = realpathSync(node);
    const file = statPath(path);
    if (insideRoot(root, path) || !file.ok || !file.value?.isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function reportSetup(p: ProjectRef, node: string, entry: string | undefined, managed: boolean): DoctorReport['setup'] {
  const store = guardPath(p, archivePath(''), 'read');
  if (!store.ok) return store.error.code;
  const folder = statPath(storePath(p, archivePath('')));
  if (!folder.ok) return folder.error.code;
  if (folder.value === undefined) return 'NOT_FOUND';
  if (managed) {
    const record = readProjectRecord(p);
    if (!record.ok) return record.error.code;
    if (record.value.project_id !== p.projectId || record.value.managed !== true) return 'NOT_ACTIVE';
  }
  const settings = readSettings(p.root);
  if (!settings.ok) return settings.error.code;
  const owned = ownedHooks(p, { node, entry });
  if (!owned.ok) return owned.error.code;
  const installed = HOOK_EVENTS.flatMap(event => {
    const commands = listHookCommands(settings.value.settings, event);
    return owned.value.filter(hook => hook.event === event && commands.includes(hook.command));
  });
  if (HOOK_EVENTS.some(event => !installed.some(hook => hook.event === event))) return 'HOOK_MISSING';
  const expected = managed ? resolveHookParts(p.root, { node, entry }) : undefined;
  if (expected?.ok === false) return 'HOOK_ENTRY_INVALID';
  const matching = new Set<HookEvent>();
  for (const { command, event } of installed) {
    const parts = storedHookParts(command, event);
    if (parts === undefined) return 'SETTINGS_UNTRUSTED';
    if (expected !== undefined && parts.entry !== expected.value.entry) continue;
    if (!usableNode(p.root, parts.node)) return 'HOOK_NODE_INVALID';
    if (!resolveHookParts(p.root, parts).ok) return 'HOOK_ENTRY_INVALID';
    matching.add(event);
  }
  return matching.size === HOOK_EVENTS.length ? 'ok' : 'HOOK_MISSING';
}

function reportRecall(root: string, node: string, entry: string | undefined, env: NodeJS.ProcessEnv): DoctorReport['recall'] {
  const mcp = mcpState(root, { node, entry }, { env });
  return { mcp, cliOnly: mcp !== 'registered' };
}

/**
 * Walk the archive folder with lstat only. A link is counted by its own size and never followed. A walk that stops at
 * its entry limit, or that cannot stat or list an entry, gives `at-least`. A root that cannot be read gives `unknown`.
 */
function sumSizes(path: string, maxEntries: number): ByteCount {
  const pending = [path];
  let total = 0;
  let complete = true;
  for (let seen = 0; seen < maxEntries; seen += 1) {
    const next = pending.pop();
    if (next === undefined) break;
    const stat = statPath(next);
    if (!stat.ok) {
      if (next === path) return UNKNOWN;
      complete = false;
      continue;
    }
    if (stat.value === undefined) continue;
    total += Number(stat.value.size);
    if (!stat.value.isDirectory()) continue;
    const names = listSourceDir(next, MAX_ENTRIES);
    if (!names.ok) {
      complete = false;
      continue;
    }
    for (const name of names.value) pending.push(join(next, name));
  }
  return counted(total, complete && pending.length === 0);
}

type FolderScan = Pick<DoctorReport, 'untrusted' | 'indexToRemove' | 'sizes'>;

function scanArchiveFolder(p: ProjectRef, currentIndex: string | null, maxEntries: number): FolderScan {
  const folder = storePath(p, archivePath(''));
  const archiveBytes = sumSizes(storePath(p, NAMES.dataDir), maxEntries);
  const names = listPrivateDir(folder, MAX_ENTRIES);
  if (!names.ok) {
    const absent = names.error.code === 'NOT_FOUND';
    return {
      untrusted: absent ? [] : [NAMES.archiveDir], indexToRemove: null,
      sizes: { archiveBytes, indexBytes: absent ? counted(0, true) : UNKNOWN },
    };
  }
  const untrusted: string[] = [];
  let indexBytes = 0;
  let indexComplete = true;
  let indexToRemove: string | null = null;
  for (const name of names.value.toSorted()) {
    const base = [NAMES.journalSuffix, NAMES.walSuffix, NAMES.shmSuffix].reduce(
      (stem, suffix) => (stem.endsWith(suffix) ? stem.slice(0, -suffix.length) : stem), name,
    );
    const index = parseIndexName(base).ok;
    if (index && base === name) {
      const size = statPath(join(folder, name));
      if (!size.ok) indexComplete = false;
      else if (size.value !== undefined) indexBytes += Number(size.value.size);
    }
    if (guardPath(p, archivePath(name), 'read').ok) continue;
    untrusted.push(`${NAMES.archiveDir}/${name}`);
    if (index && (indexToRemove === null || base === currentIndex)) indexToRemove = name;
  }
  return { untrusted, indexToRemove, sizes: { archiveBytes, indexBytes: counted(indexBytes, indexComplete) } };
}

// A session that no folder holds, or whose source fails its checks, has no source of this project to capture.
const NO_SOURCE: readonly string[] = ['NOT_FOUND', 'UNTRUSTED_FILE', 'NOT_A_PROJECT'];

/**
 * Bytes of known sources past their stored offsets. The scan covers at most one catch-up run of sessions. It gives
 * `at-least` when it skips a session past that run or cannot read a session or a source, and `unknown` when it cannot
 * find the source folder of Claude Code. A source folder that does not exist holds nothing to capture.
 */
function uncapturedBytes(p: ProjectRef, env: NodeJS.ProcessEnv, maxSessions: number): ByteCount {
  const root = sourceRoot(env);
  if (!root.ok) return root.error.code === 'NOT_FOUND' ? counted(0, true) : UNKNOWN;
  const folders = acceptedSourceFolders(p, root.value);
  const known = knownSessions(p);
  if (!folders.ok || !known.ok) return UNKNOWN;
  const cache: RootCache = new Map();
  let total = 0;
  let complete = known.value.length <= maxSessions;
  for (const session of known.value.slice(0, maxSessions)) {
    const located = locateSession(p, root.value, folders.value, session.id, cache);
    if (!located.ok) {
      if (!NO_SOURCE.includes(located.error.code)) complete = false;
      continue;
    }
    const stored = readSource(p, session.paths);
    if (!stored.ok) {
      complete = false;
      continue;
    }
    if (stored.value === undefined) continue;
    for (const [key, previous] of Object.entries(stored.value.files)) {
      const live = key === 'main' ? located.value.main : located.value.subagents.find(source => source.key === key);
      const stat = live === undefined ? undefined : statPath(live.path);
      if (stat !== undefined && !stat.ok) complete = false;
      else if (stat?.value !== undefined && Number(stat.value.size) > previous.offset) total += Number(stat.value.size) - previous.offset;
    }
  }
  return counted(total, complete);
}

/** An untrusted or missing queue folder has no countable backlog. The untrusted list names it. */
function reportQueue(p: ProjectRef): DoctorReport['queue'] {
  const listing = listQueue(p);
  if (!listing.ok) return { backlog: 0, overflow: false };
  const { items, stray, overflow, claimed } = listing.value;
  return { backlog: items.length + stray.length, overflow: overflow || claimed };
}

/**
 * True if every item is the start of a session with no transcript or no `cwd` yet, within the time that the worker
 * keeps such an item for the next capture. The queue is then not stale.
 */
function onlyWaitingStarts(p: ProjectRef, env: NodeJS.ProcessEnv): boolean {
  const listing = listQueue(p);
  if (!listing.ok || listing.value.stray.length > 0 || listing.value.items.length > MAX_WAITING_STARTS) return false;
  const root = sourceRoot(env);
  const folders = root.ok ? acceptedSourceFolders(p, root.value) : root;
  // With no transcript folder, no session has a transcript yet.
  if (!folders.ok && folders.error.code !== 'NOT_FOUND') return false;
  const cache: RootCache = new Map();
  return listing.value.items.every(name => {
    if (!isYoungerThan(name, CWD_WAIT_MAX_MS)) return false;
    const item = readQueueItem(p, name);
    if (!item.ok || item.value.event !== 'SessionStart') return false;
    if (!root.ok || !folders.ok) return true;
    const found = findSession(p, root.value, folders.value, item.value.session_id, cache);
    return found.ok ? found.value === 'no-cwd-yet' : found.error.code === 'NOT_FOUND';
  });
}

function reportCleanup(location: ProjectLocation): DoctorReport['cleanup'] {
  const folders = listTempFolders(dirname(storePath(location, NAMES.dataDir)));
  return { tempFolders: folders.ok ? folders.value.length : 0, removalRefused: !checkRemovalFolders(location).ok };
}

/** A managed project has no line, and so has a cache that can not be read. */
function goneNote(p: ProjectRef): string | undefined {
  const managed = isManagedOnDisk(p);
  if (!managed.ok || managed.value) return undefined;
  const cache = readCache(p);
  const count = cache.ok ? [...cache.value.sessions.values()].filter(entry => entry.kind === 'gone').length : 0;
  if (count === 0) return undefined;
  const sessions = count === 1 ? 'session is' : 'sessions are';
  return `Other agents: ${count} ${sessions} not stored, because ${count === 1 ? 'its' : 'their'} folder is gone and its project is not known.`;
}

/** A session with fewer lines of a busy write may only have met a busy store. */
const WAITING_FROM = 3;
const WAITING_SHOWN = 10;

/** The sessions of the queue. A queue or an item that can not be read names none. */
function queuedSessions(p: ProjectRef): readonly SessionId[] {
  const listing = listQueue(p);
  return !listing.ok ? [] : listing.value.items.flatMap(name => {
    const item = readQueueItem(p, name);
    return item.ok ? [item.value.session_id] : [];
  });
}

/** The sessions of other agents that wait for the next wake. A managed project never opens the cache. */
function nextWakeSessions(p: ProjectRef): readonly SessionId[] {
  const managed = isManagedOnDisk(p);
  if (!managed.ok || managed.value) return [];
  const cache = readCache(p);
  return !cache.ok ? [] : [...cache.value.sessions.values()]
    .flatMap(entry => (entry.kind === 'ours' && entry.state === 'next-wake' ? [entry.id] : []));
}

/**
 * The sessions whose writes were busy several times and that still wait. A write is busy where another process holds
 * the store, and also where the write does not end in the hold time, which stays so at each try. For a session of a
 * database, the program that owns the database can also hold it.
 */
function waitingNote(p: ProjectRef, logged: ErrorLogEntries): string | undefined {
  const lines = new Map<SessionId, number>();
  for (const { code, sessionId } of logged === 'unreadable' ? [] : logged) {
    if (code === 'LOCK_BUSY' && sessionId !== undefined) lines.set(sessionId, (lines.get(sessionId) ?? 0) + 1);
  }
  const often = new Set([...lines].filter(([, count]) => count >= WAITING_FROM).map(([id]) => id));
  if (often.size === 0) return undefined;
  const waiting = [...new Set([...queuedSessions(p), ...nextWakeSessions(p)])].filter(id => often.has(id)).toSorted();
  if (waiting.length === 0) return undefined;
  const [sessions, agent, their, them] = waiting.length === 1
    ? ['session waits', 'its', 'its write needs', 'it'] : ['sessions wait', 'their', 'their writes need', 'them'];
  const others = waiting.length - WAITING_SHOWN;
  const names = waiting.slice(0, WAITING_SHOWN).map(id => id.slice(0, 8)).join(', ');
  // A session of another agent can be in a database or in a plain file.
  return `${waiting.length} ${sessions}, because the store or a file of ${agent} agent was busy, or ${their} ` +
    `more than ${CAPTURE_HOLD_MS / 1000} seconds: ` +
    `${names}${others > 0 ? `, and ${others} more` : ''}. The next capture tries ${them} again.`;
}

/**
 * The sessions that share a `capture_seq`, so the cursor list stops below them until the repair. A scan that fails
 * gives no line here, and a deleted session counts for none.
 */
function sharedNumberNote(p: ProjectRef): string | undefined {
  const headers = scanHeaders(p);
  const tombstones = readTombstones(p);
  if (!headers.ok || !tombstones.ok) return undefined;
  const deleted = new Set(tombstones.value.map(tombstone => tombstone.session_id));
  const live = headers.value.filter(header => !deleted.has(header.session_id));
  const shared = sharedNumbers(live);
  const ids = live.filter(header => shared.has(header.capture_seq)).map(header => header.session_id.slice(0, 8)).toSorted();
  return ids.length === 0 ? undefined
    : `These sessions share a number in the store: ${ids.join(', ')}. No text is lost. The next stored prompt repairs it.`;
}

/** The sessions that `redact --rerun` would do. A scan that fails gives no line, and a deleted session does not count. */
function olderRulesNote(p: ProjectRef): string | undefined {
  const headers = scanAllHeaders(p);
  const tombstones = readTombstones(p);
  if (!headers.ok || !tombstones.ok) return undefined;
  const deleted = new Set(tombstones.value.map(tombstone => tombstone.session_id));
  const due = dueSessions(p, headers.value.filter(header => !deleted.has(header.session_id)), RULESET_VERSION);
  if (!due.ok || due.value.length === 0) return undefined;
  const count = due.value.length;
  const sessions = count === 1 ? 'session was' : 'sessions were';
  return `${count} ${sessions} stored with older rules for secrets. To apply the present rules, run: archive redact --rerun`;
}

/** A disk that is read-only, or a folder mode that refuses a write. A store that is not there gives no line. */
function storeWriteNote(p: ProjectRef): string | undefined {
  try {
    accessSync(storePath(p, archivePath('')), constants.W_OK);
    return undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'The store can not be written, so no new text is stored.';
  }
}

/**
 * Report every item of contract 9.3 and the install state, for a project that passed its checks. The report holds only
 * fixed fields. A finding is a value in the report, not a failure of the call.
 */
export function doctor(p: ProjectRef, options: DoctorOptions = {}): Result<DoctorReport> {
  const active = recheckProject(p);
  if (!active.ok) return active;
  const env = options.env ?? process.env;
  const node = options.node ?? process.execPath;
  const entry = 'entry' in options ? options.entry : process.argv[1];
  const state = readState(p);
  const generation = state.ok ? state.value.index_gen : null;
  const folder = scanArchiveFolder(
    p, generation === null ? null : `${NAMES.indexPrefix}${generation}${NAMES.databaseSuffix}`, options.limits?.entries ?? MAX_ENTRIES,
  );
  const lock = lockState(p);
  const queue = reportQueue(p);
  const pid = workerPidState(p);
  const stateStat = statPath(storePath(p, archivePath(NAMES.state)));
  const installFile = active.value.commonDir === null ? statPath(join(p.root, NAMES.nonGitInstallLock)) : undefined;
  const storeNote = active.value.commonDir !== null && dirname(p.storeDir) === p.root ? LEGACY_STORE_NOTE : unusedLegacyStoreNote(p);
  const gone = goneNote(p);
  const writeNote = storeWriteNote(p);
  const sharedNote = sharedNumberNote(p);
  const rulesNote = olderRulesNote(p);
  const logged = readErrorEntries(p);
  const waiting = waitingNote(p, logged);
  const hookNote = hookMissNote(p);
  const table = options.table === undefined ? {} : { table: options.table };
  const entries = entryReport(p, { env, source: { node, entry }, ...table });
  const others = otherAgents(p, { env, words: entries.words, ...table });
  const otherAgentsNotes = [
    ...(gone === undefined ? [] : [gone]),
    ...offNotes(p, options.table),
    ...entries.notes,
    ...(others?.notes ?? []),
  ];
  return ok({
    setup: reportSetup(p, node, entry, env[NAMES.consentFileEnv] !== undefined),
    fts5: (options.probe ?? probeFts5)(node).ok ? 'ok' : 'FTS5_MISSING',
    lock: lock.ok ? lock.value : null,
    installLockFile: installFile?.ok && installFile.value !== undefined ? NAMES.nonGitInstallLock : null,
    untrusted: folder.untrusted,
    ...(storeNote === undefined ? {} : { storeNote }),
    ...(writeNote === undefined ? {} : { storeWriteNote: writeNote }),
    ...(sharedNote === undefined ? {} : { sharedNumberNote: sharedNote }),
    ...(rulesNote === undefined ? {} : { olderRulesNote: rulesNote }),
    ...(waiting === undefined ? {} : { waitingNote: waiting }),
    ...(otherAgentsNotes.length === 0 ? {} : { otherAgentsNotes }),
    ...(others === undefined ? {} : { otherAgents: others.field }),
    ...(hookNote === undefined ? {} : { hookNote }),
    indexToRemove: folder.indexToRemove,
    settings: reportSettings(settingsFiles(p, env), env),
    hooks: reportHooks(p, node, entry),
    recall: reportRecall(p.root, node, entry, env),
    queue,
    errorLog: readErrorLog(p, logged),
    cleanup: reportCleanup(active.value),
    capture: {
      lastAt: stateStat.ok && stateStat.value !== undefined ? new Date(Number(stateStat.value.mtimeMs)).toISOString() : null,
      stale: queue.backlog > 0 && !(pid.ok && pid.value === 'alive') && !onlyWaitingStarts(p, env),
      uncapturedBytes: uncapturedBytes(p, env, options.limits?.sessions ?? CATCHUP_SESSIONS),
    },
    sizes: folder.sizes,
  });
}
