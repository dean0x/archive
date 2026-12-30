import { isManagedProject } from '@internal/archive';
import { isAbsolute, normalize, relative } from 'node:path';
import { performance } from 'node:perf_hooks';
import { NAMES, err, ok } from '@internal/contract';
import type { HookEvent, HookHandler, HookPayload, ProjectRef, Result } from '@internal/contract';
import { toContractResult } from '../core/errors.js';
import { HINT_WINDOW_MS, MARKER_WINDOW_MS } from '../core/hook-files.js';
import { INSTALL_RECORD_NAME } from '../core/install.js';
import { RUNNER_RECORD_NAME } from '../core/runner-record.js';
import { decideTrigger, within } from '../core/schedule.js';
import { curationFolderExists } from './guarded-file.js';
import { isLoadSource, loadIndexText, loadSessionContext } from './loader.js';
import type { ArchivePort } from './ports.js';
import { claimStart, forgetPending, readHint } from './spawn-hint.js';

// The curation hook handler (amendment R-3). It reads small guarded files and starts the detached worker through an
// injected launcher. It never opens the store, so this module and everything it imports load no SQLite and no worker
// thread. Nothing here writes a file, writes a log or starts a process for a project with no install record.
// The project is the ProjectRef of the cli: the hook parent checked `project.json` with the guard and the trust anchor
// against `project_id` (contract 2.4). The handler runs no project check of its own and reads nothing under `.claude/`.
// The detached worker runs all four checks of 2.4.

/** The worker start of one hook has one deadline of at most this many milliseconds. The clock starts with the handler. */
export const CURATION_HOOK_BUDGET_MS = 60;

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
/** What the worker gets from the environment of a hook: no key, no token and no address. */
const COPIED_ENV: readonly string[] = [
  'PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', NAMES.claudeConfigDirEnv, NAMES.codexHomeEnv,
];
/** The events that curation serves: it loads the index at a session start and may start the worker at these four. */
const SERVED: ReadonlySet<HookEvent> = new Set<HookEvent>(['SessionStart', 'Stop', 'PostCompact', 'SessionEnd']);
/** These events need the published cursor. A session start and a session end start without a new capture. */
const NEEDS_CURSOR: ReadonlySet<HookEvent> = new Set<HookEvent>(['Stop', 'PostCompact']);

/** The archive calls of the hook path. The caller binds them to functions that load no SQLite. */
export type HookArchive = Pick<ArchivePort, 'countSkippedStart' | 'currentCursor' | 'guardPath' | 'readAnchorSibling'>;

export type HookEnv = Readonly<Record<string, string | undefined>>;

/** What the launcher needs to start the detached worker: a folder outside the project, and the whole environment. */
export interface LaunchRequest {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

/** Starts the detached curation worker with no shell and no output. It is the only place that starts a process. */
export type Launcher = (request: LaunchRequest) => Result<void>;

export interface HookDeps {
  readonly archive: HookArchive;
  readonly launch: Launcher;
  /** The entry file of this install, for the notes command. */
  readonly entry?: string | undefined;
  /** Folders to try as the working directory of the worker, in order. The first one outside the project folder wins. */
  readonly outside: readonly string[];
  /** The environment of the hook. The default is `process.env`. */
  readonly env?: () => HookEnv;
  /** The wall clock (milliseconds) of the hint file. The default is `Date.now`. */
  readonly now?: () => number;
  /** The monotonic clock (milliseconds) of the deadline. The default is `performance.now`. */
  readonly clock?: () => number;
  /** The hex text in the name of a temporary file. The default is 8 random bytes. */
  readonly nameSuffix?: () => string;
}

type Outcome = Result<{ additionalContext?: string }>;

const nothing = (): Outcome => ok({});

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel));
}

function outsideFolder(root: string, candidates: readonly string[]): string | undefined {
  return candidates.find(path => isAbsolute(path) && !CONTROL.test(path) && !isInside(root, path));
}

/**
 * The env of the worker: the allow list, the recursion guard, the project root that the worker must find again, and
 * the checkout folder that the worker starts its work from.
 */
function workerEnv(source: HookEnv, root: string): Readonly<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const key of COPIED_ENV) {
    const value = source[key];
    if (typeof value === 'string' && value !== '' && !value.includes('\0')) env[key] = value;
  }
  const checkout = source[NAMES.claudeProjectDirEnv];
  const plain = typeof checkout === 'string' && isAbsolute(checkout) && normalize(checkout) === checkout && !CONTROL.test(checkout);
  env[NAMES.claudeProjectDirEnv] = plain ? checkout : root;
  const consentPath = source[NAMES.consentFileEnv];
  if (consentPath !== undefined) env[NAMES.consentFileEnv] = consentPath.includes('\0') ? '' : consentPath;
  env[NAMES.internalEnv] = '1';
  env[NAMES.projectRootEnv] = root;
  return Object.freeze(env);
}

/** The time that is left of the one deadline. Every step of a worker start asks before it starts, and no step waits. */
type Remaining = () => number;

function deadlineOf(budgetMs: number, clock: () => number): Remaining | undefined {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) return undefined;
  const end = clock() + Math.min(CURATION_HOOK_BUDGET_MS, budgetMs);
  return () => end - clock();
}

interface Trusted {
  readonly p: ProjectRef;
  readonly archive: HookArchive;
}

/**
 * The index text for a session start with a loading source, or undefined. A source that does not load, such as a
 * resumed session, reads nothing.
 */
function load(event: HookEvent, payload: HookPayload, trusted: Trusted, entry: string | undefined): Result<string | undefined> {
  return event === 'SessionStart' && isLoadSource(payload) ? loadSessionContext(trusted.p, trusted.archive, entry) : ok(undefined);
}

/**
 * Count a start of the worker that the deadline dropped, for `doctor`. It runs only after the time is over. No fault of
 * the count reaches the hook: it gives the same answer as with a good count.
 */
function countSkipped({ p, archive }: Trusted): Result<void> {
  try {
    archive.countSkippedStart(p);
  } catch {
    // A count is not worth a failed hook.
  }
  return ok(undefined);
}

/**
 * Start the worker when the event and the hint allow it. The hint file limits starts to one per window. A forget
 * marker shortens that window to `MARKER_WINDOW_MS`, so a pending forget starts the worker soon. The window stays a
 * fixed floor under the start rate, also when the forget cannot finish and the marker stays. The claim lets one of
 * several hooks that run together start the worker. Nothing here is authority: the worker checks every rule again
 * in its own claim, so a wrong hint costs one worker that finds nothing to do.
 */
function trigger(event: HookEvent, trusted: Trusted, deps: HookDeps, env: HookEnv, remaining: Remaining): Result<void> {
  const { p, archive } = trusted;
  const seen = readHint(p, archive);
  if (!seen.ok) return seen;
  const marker = forgetPending(p, archive);
  const pendingPurge = marker.ok && marker.value;
  const hint = seen.value.hint;
  const nowMs = (deps.now ?? Date.now)();
  const windowMs = pendingPurge ? MARKER_WINDOW_MS : HINT_WINDOW_MS;
  if (hint !== undefined && within(nowMs, hint.startedMs, windowMs)) return ok(undefined);
  if (remaining() <= 0) return countSkipped(trusted);
  const cursor = archive.currentCursor(p);
  if (!cursor.ok && NEEDS_CURSOR.has(event)) return cursor;
  const published = cursor.ok ? cursor.value : (hint?.cursor ?? 0);
  // The spawn window of the worker is not the rule of a hook: the hint window above is, so the stamp is zero here.
  const decided = decideTrigger({ event, published, triggerCursor: hint?.cursor ?? 0, spawnStampMs: 0, nowMs, pendingPurge });
  if (!decided.ok) return toContractResult(decided);
  if (decided.value !== 'start') return ok(undefined);
  if (remaining() <= 0) return countSkipped(trusted);
  const cwd = outsideFolder(p.root, deps.outside);
  if (cwd === undefined) return err('IO_ERROR');
  const claimed = claimStart(p, seen.value, { startedMs: nowMs, cursor: published }, {
    archive, ...(deps.nameSuffix === undefined ? {} : { nameSuffix: deps.nameSuffix }),
  });
  if (!claimed.ok) return claimed;
  if (claimed.value === 'lost') return ok(undefined);
  return deps.launch({ cwd, env: workerEnv(env, p.root) });
}

const envOf = (deps: Pick<HookDeps, 'env'>): HookEnv => (deps.env ?? (() => process.env))();

interface Entered {
  readonly trusted: Trusted;
  readonly remaining: Remaining;
}

/**
 * True when the project has a record of a runner: the one of Claude Code, or else the second one, which is read only
 * then. Only that a record can be read counts here; the worker reads what it holds.
 */
const hasRunnerRecord = (p: ProjectRef, archive: HookArchive): boolean =>
  archive.readAnchorSibling(p, INSTALL_RECORD_NAME).ok || archive.readAnchorSibling(p, RUNNER_RECORD_NAME).ok;

/** The checks of a project before curation reads or starts anything for it. Undefined: curation has nothing to do. */
function enter(
  p: ProjectRef, env: HookEnv, budgetMs: number, deps: Pick<HookDeps, 'archive' | 'clock'>, readOnly: boolean,
): Result<Entered | undefined> {
  if (env[NAMES.internalEnv] !== undefined) return ok(undefined);
  if (!readOnly && env[NAMES.consentFileEnv] === undefined && isManagedProject(p)) return ok(undefined);
  const remaining = deadlineOf(budgetMs, deps.clock ?? (() => performance.now()));
  if (remaining === undefined) return ok(undefined);
  const { archive } = deps;
  // A project that never installed curation has no record: the hook ends here, before any other read.
  if (!hasRunnerRecord(p, archive)) return ok(undefined);
  // A project with no curation folder has no store, no index and nothing to start.
  const present = curationFolderExists(p, archive);
  if (!present.ok) return present;
  return ok(present.value ? { trusted: { p, archive }, remaining } : undefined);
}

/** The index text for a reader that is no hook, after the checks of a hook. It reads no store and starts nothing. */
export function lessonsText(p: ProjectRef, deps: Pick<HookDeps, 'archive' | 'env'>): Result<string | undefined> {
  const entered = enter(p, envOf(deps), CURATION_HOOK_BUDGET_MS, deps, false);
  if (!entered.ok) return entered;
  return entered.value === undefined ? ok(undefined) : loadIndexText(p, deps.archive);
}

/**
 * The start of the note job by the server of another agent, at its start and at its end: the checks and the trigger of
 * a hook of that event. It loads no note.
 */
export function startNoteJob(event: 'SessionStart' | 'SessionEnd', p: ProjectRef, deps: HookDeps): Result<void> {
  const env = envOf(deps);
  const entered = enter(p, env, CURATION_HOOK_BUDGET_MS, deps, false);
  if (!entered.ok) return entered;
  return entered.value === undefined ? ok(undefined) : trigger(event, entered.value.trusted, deps, env, entered.value.remaining);
}

function handle(event: HookEvent, payload: HookPayload, p: ProjectRef, budgetMs: number, deps: HookDeps, readOnly: boolean): Outcome {
  if (!SERVED.has(event)) return nothing();
  const env = envOf(deps);
  const entered = enter(p, env, budgetMs, deps, readOnly);
  if (!entered.ok) return entered;
  if (entered.value === undefined) return nothing();
  const { trusted, remaining } = entered.value;
  // The load is a small bounded read, so a slow step before it never costs a session its notes.
  const loaded = load(event, payload, trusted, deps.entry);
  const start = (): Result<void> =>
    (remaining() > 0 ? trigger(event, trusted, deps, env, remaining) : countSkipped(trusted));
  const started = readOnly ? ok(undefined) : start();
  if (!loaded.ok) return loaded;
  if (loaded.value !== undefined) return ok({ additionalContext: loaded.value });
  return started.ok ? nothing() : started;
}

/**
 * The curation handlers of the hook path. One handler serves every event:
 * - A hook with the recursion guard, an event that curation does not serve, or a project with no install record
 *   does nothing and writes nothing.
 * - The handler trusts the ProjectRef of the cli (contract 2.4) and guards each file that it reads.
 * - A `SessionStart` with source `startup`, `clear` or `compact` returns the index text of the guarded index file.
 * - `Stop`, `PostCompact`, `SessionStart` and `SessionEnd` may start the worker (see `trigger`).
 * An error after the checks is a code that the caller logs. A failed start does not hide the index text.
 */
export function createCurationHandlers(deps: HookDeps): readonly HookHandler[] {
  const handler: HookHandler = (event, payload, p, timeBudgetMs, policy) => handle(event, payload, p, timeBudgetMs, deps, policy === 'read-only');
  return Object.freeze([handler]);
}
