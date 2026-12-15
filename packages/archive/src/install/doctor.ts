import { join } from 'node:path';
import { HOOK_EVENTS, NAMES, ok, parseIndexName } from '@internal/contract';
import type { HookEvent, ProjectRef, Result } from '@internal/contract';
import { acceptedSourceFolders } from '../capture/backfill.js';
import { CATCHUP_SESSIONS, knownSessions } from '../capture/catchup.js';
import { workerPidState } from '../capture/pid.js';
import { listQueue } from '../capture/queue.js';
import { locateSession } from '../capture/session-source.js';
import { sourceRoot } from '../capture/source-root.js';
import type { RootCache } from '../capture/source-root.js';
import { listPrivateDir, listSourceDir, statPath } from '../fsx.js';
import { archivePath, guardPath } from '../guards.js';
import type { ProjectLocation } from '../guards.js';
import { lockState } from '../lock.js';
import { recheckProject } from '../project.js';
import { readState } from '../store/state.js';
import { readSource } from '../store/sources.js';
import { probeFts5 } from './fts5.js';
import { hookCommand, isNearMatch, resolveHookParts } from './hook-command.js';
import { checkRemovalFolders } from './purge.js';
import { listHookCommands, readSettingsFile } from './settings-file.js';
import { listTempFolders } from './temp-folders.js';

const MAX_ENTRIES = 100_000;
const OWNED_KEYS = ['autoMemoryEnabled', 'autoDreamEnabled'] as const;
const DEFAULT_CLEANUP_DAYS = 30;
const LOW_CLEANUP_DAYS = 7;
const AUTO_MEMORY_ENV = 'CLAUDE_CODE_DISABLE_AUTO_MEMORY';

export interface DoctorOptions {
  /** The environment to inspect. It defaults to the environment of this process. */
  readonly env?: NodeJS.ProcessEnv;
  /** The node binary of the hooks, and the cli entry that runs. They default to this process. */
  readonly node?: string;
  readonly entry?: string | undefined;
  /** A test seam for the FTS5 probe, injected only. */
  readonly probe?: (node: string) => Result<void>;
}

/** Fixed fields only: counts, flags, codes and names under the data folder. No text of a session, no absolute path. */
export interface DoctorReport {
  readonly fts5: 'ok' | 'FTS5_MISSING';
  /** The lock as `held` or `free` and nothing more. Null when it cannot be probed. */
  readonly lock: 'held' | 'free' | null;
  /** The install lock file of a non-git project, by name, when it exists. */
  readonly installLockFile: string | null;
  /** Names under `.archive/archive/` (or `archive`) that fail the guards. */
  readonly untrusted: readonly string[];
  /** The index file that the user must remove, when one fails the guards. */
  readonly indexToRemove: string | null;
  readonly settings: {
    readonly keysNotOff: readonly string[];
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
  readonly queue: { readonly backlog: number; readonly overflow: boolean };
  readonly cleanup: {
    /** Folders under the project root with the temp name of this tool. `init` removes the ones that pass its checks. */
    readonly tempFolders: number;
    /** Other users can write the project folder or the git folder, with no sticky bit. Purge and the `init` cleanup refuse. */
    readonly removalRefused: boolean;
  };
  readonly capture: { readonly lastAt: string | null; readonly stale: boolean; readonly uncapturedBytes: number };
  readonly sizes: { readonly archiveBytes: number; readonly indexBytes: number };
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
    if (section[AUTO_MEMORY_ENV] === '0') envProblems.push(`${AUTO_MEMORY_ENV}=0 in settings`);
    if (Object.hasOwn(section, NAMES.internalEnv)) envProblems.push(`${NAMES.internalEnv} in settings`);
  }
  if (env[AUTO_MEMORY_ENV] === '0') envProblems.push(`${AUTO_MEMORY_ENV}=0 in environment`);
  if (env[NAMES.internalEnv] !== undefined) envProblems.push(`${NAMES.internalEnv} in environment`);
  return {
    keysNotOff: OWNED_KEYS.filter(key => effective(key) !== false),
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

/** Walk the archive folder with lstat only. A link is counted by its own size and never followed. */
function sumSizes(path: string): number {
  const pending = [path];
  let total = 0;
  for (let seen = 0; seen < MAX_ENTRIES; seen += 1) {
    const next = pending.pop();
    if (next === undefined) break;
    const stat = statPath(next);
    if (!stat.ok || stat.value === undefined) continue;
    total += Number(stat.value.size);
    if (!stat.value.isDirectory()) continue;
    const names = listSourceDir(next, MAX_ENTRIES);
    if (names.ok) for (const name of names.value) pending.push(join(next, name));
  }
  return total;
}

function scanArchiveFolder(p: ProjectRef, currentIndex: string | null): Pick<DoctorReport, 'untrusted' | 'indexToRemove' | 'sizes'> {
  const folder = join(p.root, archivePath(''));
  const names = listPrivateDir(folder, MAX_ENTRIES);
  if (!names.ok) {
    return { untrusted: names.error.code === 'NOT_FOUND' ? [] : [NAMES.archiveDir], indexToRemove: null, sizes: { archiveBytes: 0, indexBytes: 0 } };
  }
  const untrusted: string[] = [];
  let indexBytes = 0;
  let indexToRemove: string | null = null;
  for (const name of names.value.toSorted()) {
    const base = [NAMES.journalSuffix, NAMES.walSuffix, NAMES.shmSuffix].reduce(
      (stem, suffix) => (stem.endsWith(suffix) ? stem.slice(0, -suffix.length) : stem), name,
    );
    const index = parseIndexName(base).ok;
    const size = statPath(join(folder, name));
    if (index && size.ok && size.value !== undefined && base === name) indexBytes += Number(size.value.size);
    if (guardPath(p, archivePath(name), 'read').ok) continue;
    untrusted.push(`${NAMES.archiveDir}/${name}`);
    if (index && (indexToRemove === null || base === currentIndex)) indexToRemove = name;
  }
  return { untrusted, indexToRemove, sizes: { archiveBytes: sumSizes(join(p.root, NAMES.dataDir)), indexBytes } };
}

/** Bytes of known sources past their stored offsets. The scan covers at most one catch-up run of sessions. */
function uncapturedBytes(p: ProjectRef, env: NodeJS.ProcessEnv): number {
  const root = sourceRoot(env);
  if (!root.ok) return 0;
  const folders = acceptedSourceFolders(p, root.value);
  const known = knownSessions(p);
  if (!folders.ok || !known.ok) return 0;
  const cache: RootCache = new Map();
  let total = 0;
  for (const session of known.value.slice(0, CATCHUP_SESSIONS)) {
    const located = locateSession(p, root.value, folders.value, session.id, cache);
    const stored = readSource(p, session.paths);
    if (!located.ok || !stored.ok || stored.value === undefined) continue;
    for (const [key, previous] of Object.entries(stored.value.files)) {
      const live = key === 'main' ? located.value.main : located.value.subagents.find(source => source.key === key);
      const stat = live === undefined ? undefined : statPath(live.path);
      if (stat?.ok && stat.value !== undefined && Number(stat.value.size) > previous.offset) {
        total += Number(stat.value.size) - previous.offset;
      }
    }
  }
  return total;
}

/** An untrusted or missing queue folder has no countable backlog. The untrusted list names it. */
function reportQueue(p: ProjectRef): DoctorReport['queue'] {
  const listing = listQueue(p);
  if (!listing.ok) return { backlog: 0, overflow: false };
  const { items, stray, overflow, claimed } = listing.value;
  return { backlog: items.length + stray.length, overflow: overflow || claimed };
}

function reportCleanup(location: ProjectLocation): DoctorReport['cleanup'] {
  const folders = listTempFolders(location.root);
  return { tempFolders: folders.ok ? folders.value.length : 0, removalRefused: !checkRemovalFolders(location).ok };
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
  const state = readState(p);
  const generation = state.ok ? state.value.index_gen : null;
  const folder = scanArchiveFolder(p, generation === null ? null : `${NAMES.indexPrefix}${generation}${NAMES.databaseSuffix}`);
  const lock = lockState(p);
  const queue = reportQueue(p);
  const pid = workerPidState(p);
  const stateStat = statPath(join(p.root, archivePath(NAMES.state)));
  const installFile = active.value.commonDir === null ? statPath(join(p.root, NAMES.nonGitInstallLock)) : undefined;
  return ok({
    fts5: (options.probe ?? probeFts5)(node).ok ? 'ok' : 'FTS5_MISSING',
    lock: lock.ok ? lock.value : null,
    installLockFile: installFile?.ok && installFile.value !== undefined ? NAMES.nonGitInstallLock : null,
    untrusted: folder.untrusted,
    indexToRemove: folder.indexToRemove,
    settings: reportSettings(settingsFiles(p, env), env),
    hooks: reportHooks(p, node, 'entry' in options ? options.entry : process.argv[1]),
    queue,
    cleanup: reportCleanup(active.value),
    capture: {
      lastAt: stateStat.ok && stateStat.value !== undefined ? new Date(Number(stateStat.value.mtimeMs)).toISOString() : null,
      stale: queue.backlog > 0 && !(pid.ok && pid.value === 'alive'),
      uncapturedBytes: uncapturedBytes(p, env),
    },
    sizes: folder.sizes,
  });
}
