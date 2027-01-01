import { join } from 'node:path';
import { NAMES, err, ok, parseIndexName, parseSessionId, parseStagingName } from '@internal/contract';
import type { ErrorCode, ProjectRef, Result, SessionHeader, SessionId } from '@internal/contract';
import { CAPTURE_HOLD_MS } from '../deadline.js';
import type { Deadline } from '../deadline.js';
import { listPrivateDir, removePrivate } from '../fsx.js';
import { archivePath, guardPath, storePath } from '../guards.js';
import { withLock, withMaintLock } from '../lock.js';
import { listSessionFiles, scanAllHeaders, writeHeader } from './headers.js';
import type { SessionFile } from './headers.js';
import { readTail } from './jsonl.js';
import { pathsForHeader, sessionMonthPath } from './paths.js';
import { clearUnpublished, publishCapture, raiseRecordGeneration, readState, readStateOrNew, writeState } from './state.js';
import { readTombstones } from './tombstones.js';
import { LOCK_WAIT_MS, NO_INDEXER, lockOptions, runIndexer, timeLeft } from './writer.js';
import type { CaptureOptions, Indexer } from './writer.js';

const MAX_ARCHIVE_ENTRIES = 100_000;

export interface RepairResult {
  /** Tombstoned sessions that still had files. */
  readonly purged: number;
  /** Sessions that got a header for valid lines above `event_count`. */
  readonly repaired: number;
  /** Sessions or files that repair left alone because they failed a check. `doctor` reports them. */
  readonly damaged: number;
  /** False if the hold deadline stopped repair. Call it again. */
  readonly complete: boolean;
  readonly indexError: ErrorCode | null;
  /** True if the index needs a new generation, built outside the main lock (`replaceIndex`). */
  readonly rebuild: boolean;
}

export interface StagingCleanup {
  readonly removed: number;
  /** Candidates that failed a path guard. They are never deleted. */
  readonly untrusted: number;
  /** True if another process holds `maint.db`. Nothing was deleted. */
  readonly busy: boolean;
}

type FileKind = 'events' | 'source' | 'side' | 'header';
// The first suffix that fits names the kind, so each suffix that ends in `.json` stands before `.json`.
const FILE_KINDS: readonly (readonly [string, FileKind])[] = [
  [NAMES.sourceSuffix, 'source'], [NAMES.agentSuffix, 'side'], [NAMES.jsonlSuffix, 'events'], [NAMES.jsonSuffix, 'header'],
];
// The header goes last, so a crash leaves what the next start purges.
const DELETE_ORDER: readonly FileKind[] = ['events', 'source', 'side', 'header'];

function sessionFile(name: string): { readonly id: SessionId; readonly kind: FileKind } | undefined {
  for (const [suffix, kind] of FILE_KINDS) {
    if (!name.endsWith(suffix)) continue;
    const id = parseSessionId(name.slice(0, -suffix.length));
    return id.ok ? { id: id.value, kind } : undefined;
  }
  return undefined;
}

/** The name that an atomic write started from. `undefined` if the name is not a temp name of `stagingName`. */
function tempBase(name: string): string | undefined {
  if (!parseStagingName(name).ok) return undefined;
  const stem = name.slice(0, -NAMES.stagingSuffix.length);
  const random = stem.lastIndexOf('.');
  const pid = stem.lastIndexOf('.', random - 1);
  return pid > 0 ? stem.slice(0, pid) : undefined;
}

/** A name is only a candidate. The guard and the owner check decide, and a failed check is counted, not deleted. */
function removeFile(p: ProjectRef, relPath: string): Result<'removed' | 'untrusted'> {
  const guard = guardPath(p, relPath, 'write');
  if (!guard.ok) return guard.error.code === 'UNTRUSTED_FILE' ? ok('untrusted') : guard;
  const removed = removePrivate(storePath(p, relPath));
  if (removed.ok) return ok('removed');
  return removed.error.code === 'UNTRUSTED_FILE' ? ok('untrusted') : removed;
}

function sessionFilePath(file: SessionFile): Result<string> {
  const dir = sessionMonthPath(file.year, file.month);
  return dir.ok ? ok(join(dir.value, file.name)) : dir;
}

interface Progress {
  readonly raise: () => Result<void>;
}

interface SessionDoom {
  readonly file: SessionFile;
  readonly id: SessionId;
  readonly kind: FileKind | 'temp';
}

/** A temp file of a session: the name that an atomic write started from names the session. Any kind of file counts. */
function doomOf(file: SessionFile, dead: ReadonlySet<string>, temps: boolean): SessionDoom | undefined {
  const parsed = sessionFile(file.name);
  if (parsed !== undefined) return dead.has(parsed.id) ? { file, ...parsed } : undefined;
  const base = temps ? tempBase(file.name) : undefined;
  const owner = base === undefined ? undefined : sessionFile(base);
  return owner !== undefined && dead.has(owner.id) ? { file, id: owner.id, kind: 'temp' } : undefined;
}

/** `between` is called before the files of each session after the first one. */
function purgeTombstoned(
  p: ProjectRef, files: readonly SessionFile[], dead: ReadonlySet<string>, progress: Progress, temps = false,
  between?: () => void,
): Result<{ readonly purged: number; readonly untrusted: number }> {
  // One session at a time, in the order of `dead`: a forget lists a subagent session before its parent. In a session
  // the temp files go first and the header goes last, so a crash leaves what the next start purges.
  const rank = new Map([...dead].map((id, at) => [id, at] as const));
  const order = (doom: SessionDoom): number => (doom.kind === 'temp' ? -1 : DELETE_ORDER.indexOf(doom.kind));
  const doomed = files.flatMap(file => {
    const doom = doomOf(file, dead, temps);
    return doom === undefined ? [] : [doom];
  }).sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0) || order(a) - order(b));
  if (doomed.length === 0) return ok({ purged: 0, untrusted: 0 });
  const raised = progress.raise();
  if (!raised.ok) return raised;
  let untrusted = 0;
  let session = doomed[0]?.id;
  for (const item of doomed) {
    if (item.id !== session) between?.();
    session = item.id;
    const path = sessionFilePath(item.file);
    if (!path.ok) return path;
    const removal = removeFile(p, path.value);
    if (!removal.ok) return removal;
    if (removal.value === 'untrusted') untrusted += 1;
  }
  return ok({ purged: new Set(doomed.map(item => item.id)).size, untrusted });
}

/**
 * Delete the files of the listed sessions and every leftover temp file of theirs (contract 7.5, steps 2 and 4), one
 * session after another in the order of `ids`. The caller holds the main lock and `maint.db`, so no live run owns a
 * temp file of these sessions.
 */
export function removeSessionFiles(
  p: ProjectRef, ids: ReadonlySet<string>, between?: () => void,
): Result<{ readonly purged: number; readonly untrusted: number }> {
  const files = listSessionFiles(p);
  return files.ok ? purgeTombstoned(p, files.value, ids, { raise: () => ok(undefined) }, true, between) : files;
}

/**
 * Remove what a crashed rerun left: the temp files of events files in the month folders and of `feedback.jsonl`.
 * Only a caller that holds `maint.db` may call it, because a live rerun owns such temp files.
 */
export function removeMaintenanceTemps(p: ProjectRef): Result<void> {
  const files = listSessionFiles(p);
  if (!files.ok) return files;
  for (const file of files.value) {
    const base = tempBase(file.name);
    if (base === undefined || sessionFile(base)?.kind !== 'events') continue;
    const path = sessionFilePath(file);
    if (!path.ok) return path;
    const removal = removeFile(p, path.value);
    if (!removal.ok) return removal;
  }
  const listed = listArchive(p);
  if (!listed.ok) return listed;
  for (const name of listed.value) {
    if (tempBase(name) !== NAMES.feedback) continue;
    const removal = removeFile(p, archivePath(name));
    if (!removal.ok) return removal;
  }
  return ok(undefined);
}

/** Only files that the main lock alone guards: a maintenance run may prepare other temp files while it lives. */
function removeLeftoverTemps(p: ProjectRef, files: readonly SessionFile[]): Result<void> {
  for (const file of files) {
    const base = tempBase(file.name);
    const kind = base === undefined ? undefined : sessionFile(base)?.kind;
    if (kind !== 'header' && kind !== 'source' && kind !== 'side') continue;
    const path = sessionFilePath(file);
    if (!path.ok) return path;
    const removal = removeFile(p, path.value);
    if (!removal.ok) return removal;
  }
  const archive = archivePath('');
  const listed = listArchive(p);
  if (!listed.ok) return listed;
  for (const name of listed.value) {
    if (tempBase(name) !== NAMES.state) continue;
    const removal = removeFile(p, join(archive, name));
    if (!removal.ok) return removal;
  }
  return ok(undefined);
}

function listArchive(p: ProjectRef): Result<readonly string[]> {
  const relPath = archivePath('');
  const guard = guardPath(p, relPath, 'read');
  if (!guard.ok) return guard;
  const names = listPrivateDir(storePath(p, relPath), MAX_ARCHIVE_ENTRIES);
  if (names.ok) return names;
  return names.error.code === 'NOT_FOUND' ? ok([]) : names;
}

function repairLocked(p: ProjectRef, options: CaptureOptions, deadline: Deadline): Result<RepairResult> {
  const indexer: Indexer = options.indexer ?? NO_INDEXER;
  let raised = false;
  const progress: Progress = {
    raise: () => {
      if (raised) return ok(undefined);
      const done = raiseRecordGeneration(p);
      if (!done.ok) return done;
      raised = true;
      return ok(undefined);
    },
  };

  // The key exists before any capture parses a source entry that needs it.
  const loaded = readStateOrNew(p);
  if (!loaded.ok) return loaded;
  if (!loaded.value.stored) {
    const stored = writeState(p, loaded.value.state);
    if (!stored.ok) return stored;
  }
  const tombstones = readTombstones(p);
  if (!tombstones.ok) return tombstones;
  const dead = new Set<string>(tombstones.value.map(tombstone => tombstone.session_id));
  const files = listSessionFiles(p);
  if (!files.ok) return files;

  const purge = purgeTombstoned(p, files.value, dead, progress);
  if (!purge.ok) return purge;
  const temps = removeLeftoverTemps(p, files.value);
  if (!temps.ok) return temps;

  let complete = true;
  let rebuild = false;
  let indexError: ErrorCode | null = null;
  if (dead.size > 0) {
    const removed = runIndexer(() => indexer.removeSessions(p, [...dead] as SessionId[], deadline));
    if (!removed.ok) indexError = removed.error.code;
    else {
      complete = removed.value.complete;
      rebuild = removed.value.rebuild === true;
    }
  }

  const scanned = scanAllHeaders(p);
  if (!scanned.ok) return scanned;
  const live = scanned.value.filter(header => !dead.has(header.session_id));
  const stateNow = readState(p);
  if (!stateNow.ok) return stateNow;
  // A crash between steps 5 and 6 left a header above published. Publish it, so readers list it.
  const highest = live.reduce((most, header) => Math.max(most, header.capture_seq), 0);
  if (highest > stateNow.value.published) {
    const raise = progress.raise();
    if (!raise.ok) return raise;
    const publish = publishCapture(p, highest);
    if (!publish.ok) return publish;
  }
  clearUnpublished(p);

  const numbered = renumberShared(p, live, deadline);
  if (!numbered.ok) return numbered;
  const headers = repairHeaders(p, numbered.value.current, deadline, numbered.value.moved);
  if (!headers.ok) return headers;
  // A replacement index catches up by its own build, so rows that a rebuild will drop are not worth the time.
  const index: IndexCatchUp = indexError === null && !rebuild
    ? catchUpIndex(p, headers.value.current, deadline, indexer)
    : { complete: true, indexError, rebuild };
  return ok({
    purged: purge.value.purged, repaired: headers.value.repaired, damaged: purge.value.untrusted + headers.value.damaged,
    complete: complete && numbered.value.complete && headers.value.complete && index.complete,
    indexError: index.indexError, rebuild: index.rebuild,
  });
}

interface Renumbered {
  /** Every live header after the step, in scan order. */
  readonly current: readonly SessionHeader[];
  /** True if at least one session got a new number. */
  readonly moved: boolean;
  readonly complete: boolean;
}

/**
 * Give a number of its own to each session that shares its `capture_seq`, as a version that did not reserve the numbers
 * could leave it. The session with the earlier `last_event_at` keeps the number, then the one with the lower id. Each
 * other one takes the number of a raise. Its header and `published` are written before the next one, so a stop leaves a
 * store that the next repair completes. It tests the deadline from the second session on, so each call moves at least
 * one where one has to move.
 */
function renumberShared(p: ProjectRef, live: readonly SessionHeader[], deadline: Deadline): Result<Renumbered> {
  const oldestFirst = live.filter(header => header.capture_seq > 0).toSorted((a, b) =>
    Date.parse(a.last_event_at) - Date.parse(b.last_event_at) || a.session_id.localeCompare(b.session_id));
  const taken = new Set<number>();
  const moving = oldestFirst.filter(({ capture_seq }) => {
    if (taken.has(capture_seq)) return true;
    taken.add(capture_seq);
    return false;
  });
  const moved = new Map<SessionId, SessionHeader>();
  let complete = true;
  for (const header of moving) {
    if (moved.size > 0 && !timeLeft(deadline).ok) {
      complete = false;
      break;
    }
    const raised = raiseRecordGeneration(p);
    if (!raised.ok) return raised;
    const fixed: SessionHeader = { ...header, capture_seq: raised.value };
    const written = writeHeader(p, fixed);
    if (!written.ok) return written;
    const publish = publishCapture(p, raised.value);
    if (!publish.ok) return publish;
    moved.set(header.session_id, fixed);
  }
  return ok({ current: live.map(header => moved.get(header.session_id) ?? header), moved: moved.size > 0, complete });
}

interface HeaderRepair {
  /** Every live header after the repair, in scan order. */
  readonly current: readonly SessionHeader[];
  readonly repaired: number;
  readonly damaged: number;
  readonly complete: boolean;
}

/**
 * Give a header to valid lines above `event_count`. Each fix takes its `capture_seq` from a raise of its own. It tests
 * the deadline before each fix, but not before the first one of a run that moved no session (`movedOne`).
 */
function repairHeaders(
  p: ProjectRef, live: readonly SessionHeader[], deadline: Deadline, movedOne: boolean,
): Result<HeaderRepair> {
  let repaired = 0;
  let damaged = 0;
  let repairing = true;
  const current: SessionHeader[] = [];
  for (const header of live) {
    const paths = pathsForHeader(header);
    const tail = paths.ok ? readTail(p, paths.value.events, header.event_count) : paths;
    if (!tail.ok || tail.value.lastSeq < header.event_count) {
      damaged += 1;
      current.push(header);
      continue;
    }
    if (tail.value.lastSeq === header.event_count || !repairing) {
      current.push(header);
      continue;
    }
    if ((movedOne || repaired > 0) && !timeLeft(deadline).ok) {
      repairing = false;
      current.push(header);
      continue;
    }
    const raised = raiseRecordGeneration(p);
    if (!raised.ok) return raised;
    const fixed: SessionHeader = {
      ...header, event_count: tail.value.lastSeq, capture_seq: raised.value,
      last_event_at: tail.value.events.at(-1)?.ts ?? header.last_event_at,
    };
    const written = writeHeader(p, fixed);
    if (!written.ok) return written;
    const publish = publishCapture(p, raised.value);
    if (!publish.ok) return publish;
    repaired += 1;
    current.push(fixed);
  }
  return ok({ current, repaired, damaged, complete: repairing });
}

type IndexCatchUp = { readonly complete: boolean; readonly indexError: ErrorCode | null; readonly rebuild: boolean };

/**
 * Step 7 for all headers, in one call of the indexer, so the index opens once. There is no deadline test before the
 * call: the indexer tests it only after each full transaction, so each round moves the index forward, also where the
 * work before it took the whole hold time. The hold can go over its limit by one transaction and the reads for it.
 * `complete` is false where the deadline stopped the indexer with a session left.
 */
function catchUpIndex(p: ProjectRef, headers: readonly SessionHeader[], deadline: Deadline, indexer: Indexer): IndexCatchUp {
  const indexed = runIndexer(() => indexer.indexSessions(p, headers, deadline));
  if (!indexed.ok) return { complete: true, indexError: indexed.error.code, rebuild: false };
  if (indexed.value.rebuild === true) return { complete: true, indexError: null, rebuild: true };
  return { complete: indexed.value.complete, indexError: null, rebuild: false };
}

/**
 * The first work of a capture worker, in one hold of the main lock (contract 5.4): make the state file, purge
 * tombstoned sessions, give headers to valid lines above `event_count`, raise `published` to the highest header
 * value and catch the index up. Call it again while `complete` is false, up to a fixed number of rounds. A call that
 * has a session to move or a header to repair does at least one of them, and a call that has a session behind in the
 * index writes at least one transaction of it, also where the hold time is over before that work.
 */
export function repairAtStart(p: ProjectRef, options: CaptureOptions = {}, isCurrent?: () => boolean): Result<RepairResult> {
  return withLock(
    p, options.waitMs ?? LOCK_WAIT_MS, CAPTURE_HOLD_MS, deadline =>
      isCurrent?.() === false ? err('NOT_ACTIVE') : repairLocked(p, options, deadline), lockOptions(options),
  );
}

function isStale(name: string, currentGeneration: number): boolean {
  const base = name.endsWith(NAMES.journalSuffix) ? name.slice(0, -NAMES.journalSuffix.length) : name;
  if (!base.startsWith(NAMES.indexPrefix)) return false;
  if (parseStagingName(base).ok) return true;
  const generation = parseIndexName(base);
  return generation.ok && generation.value !== currentGeneration;
}

/** The cleanup itself, for a caller that holds `maint.db`. */
export function removeStaleIndexFiles(p: ProjectRef): Result<StagingCleanup> {
  const state = readState(p);
  if (!state.ok) return state.error.code === 'NOT_FOUND' ? ok({ removed: 0, untrusted: 0, busy: false }) : state;
  const names = listArchive(p);
  if (!names.ok) return names;
  let removed = 0;
  let untrusted = 0;
  for (const name of names.value) {
    if (!isStale(name, state.value.index_gen)) continue;
    const removal = removeFile(p, archivePath(name));
    if (!removal.ok) return removal;
    if (removal.value === 'removed') removed += 1;
    else untrusted += 1;
  }
  return ok({ removed, untrusted, busy: false });
}

/**
 * Delete the leftovers of index replacements (contract 5.4): every `index-*.tmp`, every index file that is not the
 * current generation, and their journals. It runs only while this process holds `maint.db` with zero wait, so no
 * live maintenance run owns a file that it deletes. No pid decides. The journal of the current index stays.
 */
export function cleanStaging(p: ProjectRef, isCurrent?: () => boolean): Result<StagingCleanup> {
  const run = withMaintLock(p, () => isCurrent?.() === false ? err('NOT_ACTIVE') : removeStaleIndexFiles(p));
  if (run.ok) return run;
  return run.error.code === 'LOCK_BUSY' ? ok({ removed: 0, untrusted: 0, busy: true }) : run;
}
