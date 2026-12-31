import { isDeepStrictEqual } from 'node:util';
import { err, ok, parseEvent, parseHeader, parseJson, parseSessionId, parseSrc } from '@internal/contract';
import type {
  ArchiveEvent, ArchiveState, ErrorCode, ProjectRef, Result, SessionHeader, SessionId, SourceOffsets,
} from '@internal/contract';
import { CAPTURE_HOLD_MS, LOCK_WAIT_MS } from '../deadline.js';
import type { Deadline } from '../deadline.js';
import { appendPrivate, atomicWrite, phaseSync, stageWrite, syncDirectory, truncateToLastNewline } from '../fsx.js';
import type { FileSync, ReplaceFile, StagedFile } from '../fsx.js';
import { guardPath, storePath } from '../guards.js';
import { withLock } from '../lock.js';
import type { LockOptions } from '../lock.js';
import { nextSideFile, readSideFile, writeSideFile } from './agent-file.js';
import type { SideBatch } from './agent-file.js';
import { findHeader, writeHeader } from './headers.js';
import { readTail } from './jsonl.js';
import type { EventTail } from './jsonl.js';
import { pathsForHeader } from './paths.js';
import type { SessionPaths } from './paths.js';
import { coveredSeq, readSource, sourceDigest, writeSource } from './sources.js';
import {
  clearUnpublished, hasUnpublished, markUnpublished, publishCapture, raiseRecordGeneration, readState, readStateOrNew,
  writeState,
} from './state.js';
import { appendTombstone, readTombstones } from './tombstones.js';

export { LOCK_WAIT_MS };

/** A code of the store that the next session would give too: a run stops at it. */
export function isFatal(code: ErrorCode): boolean {
  return code === 'UNTRUSTED_FILE' || code === 'NOT_ACTIVE';
}
export const MAX_BATCH_EVENTS = 1_000;
/** The most sessions of one group write. The last two bound the events of its batches and the bytes of their text. */
export const MAX_GROUP_SESSIONS = 16;
export const MAX_GROUP_EVENTS = 4_000;
export const MAX_GROUP_BYTES = 4 * 1024 * 1024;

/**
 * The write steps of contract 5.4 in order. `generation` is the record generation raise that comes before step 2.
 * `side` comes only for a batch with a side file, so that no event is stored before the file that names it.
 */
export const WRITE_STEPS = [
  'tombstones', 'generation', 'initial-header', 'repair-tail', 'side', 'append', 'source', 'header', 'publish', 'index',
] as const;
export type WriteStep = (typeof WRITE_STEPS)[number];

/** Points between steps where an interleaving test holds the writer. */
export const PAUSE_POINTS = ['generation-raised', 'published'] as const;
export type PausePoint = (typeof PAUSE_POINTS)[number];

/**
 * What one index call did. `complete` is false when the deadline stopped it. `rebuild` asks for a new index
 * generation, built outside the main lock: the file cannot be changed in place (another schema version, or rows of a
 * tombstoned session).
 */
export interface IndexStep {
  readonly complete: boolean;
  readonly rebuild?: boolean;
}

/** Step 7. The index (`index/writer.ts`) supplies it. It reads the record, never the batch. */
export interface Indexer {
  /** Index the visible range of one session above its watermark, in transactions of at most 1,000 rows. */
  indexSession(p: ProjectRef, header: SessionHeader, deadline: Deadline): Result<IndexStep>;
  /** As `indexSession` for several sessions, where one transaction can hold rows of more than one. */
  indexSessions?(p: ProjectRef, headers: readonly SessionHeader[], deadline: Deadline): Result<IndexStep>;
  /** Ask for a new generation (`rebuild`) when a listed session still has rows. It deletes no row in place. */
  removeSessions(p: ProjectRef, sessionIds: readonly SessionId[], deadline: Deadline): Result<IndexStep>;
}

export const NO_INDEXER: Indexer = Object.freeze({
  indexSession: () => ok({ complete: true }),
  removeSessions: () => ok({ complete: true }),
});

/**
 * Every field is an injected option. A test passes the seams. No code reads them from the environment,
 * the arguments or a config file, and the bin never passes them.
 */
export interface CaptureOptions {
  /** Lock wait in milliseconds of SQLite busy time. */
  readonly waitMs?: number;
  readonly clock?: () => number;
  readonly indexer?: Indexer;
  /** Called before each write step of a session. */
  readonly onStep?: (step: WriteStep, sessionId: SessionId) => void;
  readonly pause?: (point: PausePoint) => void;
}

export type NewEvent = Omit<ArchiveEvent, 'seq'>;

/** The header fields that only the first capture of a session sets. */
export interface SessionMeta {
  readonly cwd_rel: string;
  readonly git_branch: string | null;
  readonly head_start: string | null;
  readonly started_at: string;
  readonly title: string;
  readonly cc_version: string | null;
  readonly forked_from: SessionId | null;
}

export interface CaptureBatch {
  readonly sessionId: SessionId;
  readonly meta: SessionMeta;
  /** In source order, at most 1,000. The writer gives each one its seq. */
  readonly events: readonly NewEvent[];
  /** The complete new offsets file. The writer sets `last_seq` of every file. */
  readonly source: SourceOffsets;
  /**
   * The digest of the stored offsets that the parser started from (`sourceDigest`). If another writer changed the
   * offsets since, the batch may repeat its events, so the writer refuses it with `CONCURRENT_CHANGE` and writes
   * nothing. The caller parses again. Absent means no check.
   */
  readonly sourceBase?: string;
  /**
   * Only for a session of another agent. The reader of such a batch holds the keys of all stored events up to
   * `side.knownSeq`, so the writer appends each event of the batch or refuses the whole batch. A `part` batch writes
   * no offsets file. A Claude Code batch has no `side`.
   */
  readonly side?: SideBatch;
  /** The rule set that redacted the events of this batch. */
  readonly redaction: SessionHeader['redaction'];
  readonly headEnd: string | null;
  /** The time of a `SessionEnd` capture. Null keeps the session open and keeps an earlier end time. */
  readonly endedAt: string | null;
}

export interface BatchResult {
  readonly outcome: 'published' | 'status' | 'tombstoned' | 'nothing' | 'refused';
  readonly appended: number;
  /** The capture_seq of the header after the batch, or 0 if the batch wrote nothing. */
  readonly captureSeq: number;
  readonly eventCount: number;
  /** False if step 7 did not finish. The next lock hold catches up. */
  readonly indexed: boolean;
  readonly indexError: ErrorCode | null;
}

interface Plan {
  readonly initial: SessionHeader | undefined;
  readonly updated: SessionHeader;
  readonly paths: SessionPaths;
  readonly bytes: string;
  readonly appended: number;
  /** True if the header and the side file hold their content already, so neither is written. */
  readonly quiet: boolean;
  /** True if the offsets file does too: the batch writes no file at all. */
  readonly unchanged: boolean;
  /** The bytes of the side file, or nothing to write. */
  readonly side: string | undefined;
  /** A new state whose key made a hash in `side`: it is stored before anything else. */
  readonly seed: ArchiveState | undefined;
  readonly source: SourceOffsets | undefined;
  readonly publishing: boolean;
}

const NO_WRITE = (outcome: 'tombstoned' | 'nothing' | 'refused'): BatchResult =>
  ({ outcome, appended: 0, captureSeq: 0, eventCount: 0, indexed: true, indexError: null });

export function lockOptions(options: CaptureOptions): LockOptions | undefined {
  return options.clock === undefined ? undefined : { clock: options.clock };
}

export function timeLeft(deadline: Deadline): Result<void> {
  const expired = deadline.expired();
  if (!expired.ok) return expired;
  return expired.value ? err('LOCK_BUSY') : ok(undefined);
}

function initialHeader(p: ProjectRef, batch: CaptureBatch): Result<SessionHeader> {
  const { meta, redaction } = batch;
  return parseHeader({
    v: 1, type: 'session', session_id: batch.sessionId, project_id: p.projectId, cwd_rel: meta.cwd_rel,
    git_branch: meta.git_branch, head_start: meta.head_start, head_end: null, started_at: meta.started_at,
    ended_at: null, last_event_at: meta.started_at, title: meta.title, event_count: 0, capture_seq: 0,
    cc_version: meta.cc_version, redaction, redaction_floor: redaction.version, status: 'open',
    forked_from: meta.forked_from,
  });
}

/** Every file of the session names its last seq: the writer, not the source reader, knows the seqs. */
function stampSource(source: SourceOffsets, lastSeq: number): Result<SourceOffsets> {
  const files = Object.fromEntries(Object.entries(source.files).map(([name, file]) => [name, { ...file, last_seq: lastSeq }]));
  return parseSrc({ ...source, files });
}

/**
 * The `capture_seq` of a planned header that publishes, until the raise of the generation gives its number. `numbered`
 * puts that number in before the header is written.
 */
const UNNUMBERED = 1;

const numbered = (plan: Plan, captureSeq: number): SessionHeader =>
  plan.publishing ? { ...plan.updated, capture_seq: captureSeq } : plan.updated;

function nextHeader(
  base: SessionHeader, batch: CaptureBatch, written: readonly ArchiveEvent[], newest: ArchiveEvent | undefined,
  eventCount: number, captureSeq: number,
): Result<SessionHeader> {
  const added = written.length > 0;
  return parseHeader({
    ...base,
    event_count: eventCount,
    capture_seq: captureSeq,
    last_event_at: newest?.ts ?? base.last_event_at,
    head_end: batch.headEnd ?? base.head_end,
    ended_at: batch.endedAt ?? base.ended_at,
    status: batch.endedAt === null ? 'open' : 'ended',
    redaction: added ? batch.redaction : base.redaction,
    redaction_floor: added ? Math.min(base.redaction_floor, batch.redaction.version) : base.redaction_floor,
  });
}

/**
 * The tail for a batch with a side file. Its reader already left out each row that it knows, so a line above
 * `knownSeq` is a row that it did not see, and the batch is refused. The tail holds the newest line at most.
 */
function knownTail(p: ProjectRef, paths: SessionPaths, knownSeq: number): Result<EventTail> {
  // Only the end of the file: many lines can lie above the offsets while a read from the start runs.
  const end = readTail(p, paths.events, Number.MAX_SAFE_INTEGER);
  if (!end.ok) return end;
  return end.value.lastSeq === knownSeq ? readTail(p, paths.events, Math.max(0, knownSeq - 1)) : err('CONCURRENT_CHANGE');
}

interface NextSide {
  /** The new bytes of the side file, or nothing to write. */
  readonly bytes: string | undefined;
  /** True if the stored file says all that the new bytes say. */
  readonly same: boolean;
}

/** The new side file. A file of a later version stays as it is. */
function planSide(p: ProjectRef, paths: SessionPaths, batch: CaptureBatch, state: ArchiveState): Result<NextSide> {
  if (batch.side === undefined) return ok({ bytes: undefined, same: true });
  const record = readSideFile(p, paths);
  if (!record.ok) return record;
  if (record.value.state === 'later') return ok({ bytes: undefined, same: true });
  const stored = record.value.state === 'known' ? record.value : undefined;
  const bytes = nextSideFile(stored, batch.side, batch.events.length, Buffer.from(state.hmac_key, 'hex'));
  if (!bytes.ok) return bytes;
  // Only a batch with no event asks if the file says all of it. A large file is not parsed a second time for the others.
  if (batch.events.length > 0) return ok({ bytes: bytes.value, same: false });
  const next = parseJson(bytes.value);
  return next.ok ? ok({ bytes: bytes.value, same: isDeepStrictEqual(next.value, stored?.raw) }) : next;
}

/**
 * Read everything that the write needs and check it, before the first write. An events file that holds lines
 * above the header (an earlier crash) counts: the next seq comes from the last line, never from the header.
 * Events above the offsets file are the ones that an earlier crash left before step 4. They are not appended again.
 */
function planBatch(p: ProjectRef, batch: CaptureBatch): Result<Plan | undefined> {
  const found = findHeader(p, batch.sessionId);
  if (!found.ok && found.error.code !== 'NOT_FOUND') return found;
  const stored = found.ok ? found.value : undefined;
  if (stored === undefined && batch.events.length === 0) return ok(undefined);
  const made = stored === undefined ? initialHeader(p, batch) : ok(stored);
  if (!made.ok) return made;
  const base = made.value;
  const paths = pathsForHeader(base);
  if (!paths.ok) return paths;
  const offsets = readSource(p, paths.value);
  if (!offsets.ok) return offsets;
  if (batch.sourceBase !== undefined && batch.sourceBase !== sourceDigest(offsets.value)) return err('CONCURRENT_CHANGE');
  const tail = batch.side === undefined
    ? readTail(p, paths.value.events, coveredSeq(offsets.value))
    : knownTail(p, paths.value, batch.side.knownSeq);
  if (!tail.ok) return tail;
  const { lastSeq } = tail.value;
  if (lastSeq < base.event_count) return err('IO_ERROR');

  // A batch with a side file names its rows by index, so the writer leaves none of them out.
  const seen = new Set(batch.side === undefined ? tail.value.events.map(event => event.source_uid) : []);
  const written: ArchiveEvent[] = [];
  let bytes = '';
  for (const input of batch.events) {
    if (seen.has(input.source_uid)) continue;
    const event = parseEvent({ ...input, seq: lastSeq + 1 + written.length });
    if (!event.ok) return event;
    written.push(event.value);
    bytes += `${JSON.stringify(event.value)}\n`;
  }

  const eventCount = lastSeq + written.length;
  const publishing = eventCount > base.event_count;
  const loaded = readStateOrNew(p);
  if (!loaded.ok) return loaded;
  const captureSeq = publishing ? UNNUMBERED : base.capture_seq;
  const updated = nextHeader(base, batch, written, written.at(-1) ?? tail.value.events.at(-1), eventCount, captureSeq);
  if (!updated.ok) return updated;
  const source = stampSource(batch.source, eventCount);
  if (!source.ok) return source;
  const side = planSide(p, paths.value, batch, loaded.value.state);
  if (!side.ok) return side;
  // A batch of another agent with no new event compares by content, so a read that found nothing new writes nothing.
  const quiet = batch.side !== undefined && written.length === 0 && side.value.same
    && isDeepStrictEqual(updated.value, stored);
  const nextSource = batch.side?.read === 'part' ? undefined : source.value;
  const sideBytes = quiet ? undefined : side.value.bytes;
  return ok({
    initial: stored === undefined ? base : undefined, updated: updated.value, paths: paths.value, bytes,
    appended: written.length, quiet,
    unchanged: quiet && (nextSource === undefined || isDeepStrictEqual(nextSource, offsets.value)), side: sideBytes,
    seed: sideBytes === undefined || loaded.value.stored ? undefined : loaded.value.state,
    source: nextSource, publishing,
  });
}

function repairTail(p: ProjectRef, paths: SessionPaths): Result<void> {
  const guard = guardPath(p, paths.events, 'write');
  return guard.ok ? truncateToLastNewline(storePath(p, paths.events)) : guard;
}

function appendEvents(p: ProjectRef, paths: SessionPaths, bytes: string, sync: FileSync): Result<void> {
  if (bytes.length === 0) return ok(undefined);
  const guard = guardPath(p, paths.events, 'write');
  return guard.ok ? appendPrivate(storePath(p, paths.events), bytes, sync) : guard;
}

/** An injected indexer may throw. Its failure is a result, so it never reaches the lock wrapper. */
export function runIndexer<T>(run: () => Result<T>): Result<T> {
  try {
    return run();
  } catch {
    return err('INTERNAL');
  }
}

type IndexOutcome = { readonly indexed: boolean; readonly indexError: ErrorCode | null };

const NOTHING_TO_INDEX: IndexOutcome = { indexed: true, indexError: null };

/** With no `indexSessions`, one call for each session. */
function indexAll(p: ProjectRef, headers: readonly SessionHeader[], deadline: Deadline, indexer: Indexer): Result<IndexStep> {
  if (headers.length > 1 && indexer.indexSessions !== undefined) return indexer.indexSessions(p, headers, deadline);
  let complete = true;
  for (const header of headers) {
    const indexed = indexer.indexSession(p, header, deadline);
    if (!indexed.ok) return indexed;
    complete &&= indexed.value.complete;
  }
  return ok({ complete });
}

/** Step 7. A failure here never undoes steps 1 to 6: the next lock hold catches up. */
function indexPublished(p: ProjectRef, headers: readonly SessionHeader[], deadline: Deadline, indexer: Indexer): IndexOutcome {
  const expired = deadline.expired();
  if (!expired.ok) return { indexed: false, indexError: expired.error.code };
  if (expired.value) return { indexed: false, indexError: null };
  const tombstones = readTombstones(p);
  if (!tombstones.ok) return { indexed: false, indexError: tombstones.error.code };
  const dead = new Set(tombstones.value.map(tombstone => tombstone.session_id));
  const live = headers.filter(header => !dead.has(header.session_id));
  if (live.length === 0) return { indexed: false, indexError: null };
  const result = runIndexer(() => indexAll(p, live, deadline, indexer));
  return result.ok ? { indexed: result.value.complete, indexError: null } : { indexed: false, indexError: result.error.code };
}

/** Reports each step of one session. */
type Step = (name: WriteStep) => void;
const stepsOf = (options: CaptureOptions, id: SessionId): Step => name => options.onStep?.(name, id);

/** Step 1 and the plan: the plan of a batch, or the answer of one that has nothing to write. It writes nothing. */
function begin(p: ProjectRef, batch: CaptureBatch, step: Step): Result<Plan | BatchResult> {
  step('tombstones');
  const tombstones = readTombstones(p);
  if (!tombstones.ok) return tombstones;
  if (tombstones.value.some(tombstone => tombstone.session_id === batch.sessionId)) return ok(NO_WRITE('tombstoned'));
  const planned = planBatch(p, batch);
  return planned.ok ? ok(planned.value ?? NO_WRITE('nothing')) : planned;
}

/** The last test before the first write of a plan: the answer that ends it with no write, if there is one. */
function unwritten(plan: Plan, consent?: () => boolean): BatchResult | undefined {
  if (consent !== undefined && !consent()) return NO_WRITE('refused');
  // The generation stays too. The caller goes on from the event count.
  return plan.unchanged ? { ...NO_WRITE('nothing'), eventCount: plan.updated.event_count } : undefined;
}

/** How a step replaces its store files, and what runs once the last one of them is in its place. */
interface Files {
  readonly replace: ReplaceFile;
  readonly onRename: (run: () => void) => void;
}

const AT_ONCE: Files = { replace: atomicWrite, onRename: run => run() };

/** A temp file that waits for the flush of its bytes, and what runs after its rename. */
interface Held {
  readonly file: StagedFile;
  readonly renamed?: () => void;
}

/** Files that only make their temp files: they collect in `held`, in the order of the renames to come. */
function holding(held: Held[]): Files {
  return {
    replace: (path, bytes, nameFor, sync) => {
      const staged = stageWrite(path, bytes, nameFor, sync);
      if (!staged.ok) return staged;
      held.push({ file: staged.value });
      return ok(undefined);
    },
    onRename: run => {
      const last = held.pop();
      if (last !== undefined) held.push({ ...last, renamed: run });
    },
  };
}

/** Step 2 and 2a: the initial header of a new session, then the end of its events file. */
function openRecord(p: ProjectRef, plan: Plan, step: Step, sync: FileSync, files: Files = AT_ONCE): Result<void> {
  step('initial-header');
  if (plan.initial !== undefined) {
    const written = writeHeader(p, plan.initial, sync, files.replace);
    if (!written.ok) return written;
  }
  step('repair-tail');
  return repairTail(p, plan.paths);
}

function writeSide(p: ProjectRef, plan: Plan, step: Step, sync: FileSync, files: Files = AT_ONCE): Result<void> {
  if (plan.side === undefined) return ok(undefined);
  step('side');
  return writeSideFile(p, plan.paths, plan.side, sync, files.replace);
}

/** Step 3. */
function writeEvents(p: ProjectRef, plan: Plan, step: Step, sync: FileSync): Result<void> {
  step('append');
  return appendEvents(p, plan.paths, plan.bytes, sync);
}

/** Steps 4 and 5. */
function closeRecord(
  p: ProjectRef, plan: Plan, header: SessionHeader, step: Step, sync: FileSync, files: Files = AT_ONCE,
): Result<void> {
  step('source');
  if (plan.source !== undefined) {
    const source = writeSource(p, plan.paths, plan.source, sync, files.replace);
    if (!source.ok) return source;
  }
  step('header');
  if (plan.quiet) return ok(undefined);
  const written = writeHeader(p, header, sync, files.replace);
  if (written.ok && plan.publishing) files.onRename(() => markUnpublished(p));
  return written;
}

/** Step 6. `captureSeq` is the highest value that this hold gave to a header. */
function publish(p: ProjectRef, captureSeq: number): Result<void> {
  const published = publishCapture(p, captureSeq);
  if (published.ok) clearUnpublished(p);
  return published;
}

const batchResult = (plan: Plan, header: SessionHeader, index: IndexOutcome): BatchResult => ({
  outcome: plan.publishing ? 'published' : 'status', appended: plan.appended,
  captureSeq: header.capture_seq, eventCount: header.event_count, ...index,
});

function capture(p: ProjectRef, batch: CaptureBatch, deadline: Deadline, options: CaptureOptions, consent?: () => boolean): Result<BatchResult> {
  if (hasUnpublished(p)) return err('IO_ERROR');
  const step = stepsOf(options, batch.sessionId);
  const begun = begin(p, batch, step);
  if (!begun.ok) return begun;
  if ('outcome' in begun.value) return ok(begun.value);
  const plan = begun.value;

  const start = timeLeft(deadline);
  if (!start.ok) return start;
  // The generation goes up first, so a crash never leaves changed data under an old generation.
  step('generation');
  const stop = unwritten(plan, consent);
  if (stop !== undefined) return ok(stop);
  if (plan.seed !== undefined) {
    const seeded = writeState(p, plan.seed);
    if (!seeded.ok) return seeded;
  }
  const raised = raiseRecordGeneration(p);
  if (!raised.ok) return raised;
  options.pause?.('generation-raised');

  const opened = openRecord(p, plan, step, 'flush');
  if (!opened.ok) return opened;
  // After the append, steps 4 to 6 run to the end: a half-published capture would wait for the next repair.
  const append = timeLeft(deadline);
  if (!append.ok) return append;
  const side = writeSide(p, plan, step, 'flush');
  if (!side.ok) return side;
  const appended = writeEvents(p, plan, step, 'flush');
  if (!appended.ok) return appended;
  const header = numbered(plan, raised.value);
  const closed = closeRecord(p, plan, header, step, 'flush');
  if (!closed.ok) return closed;
  step('publish');
  if (plan.publishing) {
    const published = publish(p, header.capture_seq);
    if (!published.ok) return published;
  }
  options.pause?.('published');

  step('index');
  const index = plan.publishing
    ? indexPublished(p, [header], deadline, options.indexer ?? NO_INDEXER)
    : NOTHING_TO_INDEX;
  return ok(batchResult(plan, header, index));
}

function checkBatch(batch: CaptureBatch): Result<void> {
  const id = parseSessionId(batch.sessionId);
  if (!id.ok) return id;
  return batch.events.length > MAX_BATCH_EVENTS ? err('INPUT_TOO_LARGE') : ok(undefined);
}

/**
 * Write one capture batch of one session in one hold of the main lock (contract 5.4). The raise of `gen_record`
 * reserves each `capture_seq`, so every value is new. The worker runs `repairAtStart` once before its first batch.
 * Call it again for a batch that holds only a status change: it writes the header with the same `capture_seq`.
 */
export function writeBatch(
  p: ProjectRef, batch: CaptureBatch, options: CaptureOptions = {}, consent?: () => boolean,
): Result<BatchResult> {
  const checked = checkBatch(batch);
  if (!checked.ok) return checked;
  return withLock(p, options.waitMs ?? LOCK_WAIT_MS, CAPTURE_HOLD_MS, deadline => capture(p, batch, deadline, options, consent), lockOptions(options));
}

export interface GroupMember {
  readonly batch: CaptureBatch;
  readonly consent?: () => boolean;
}

export interface GroupOptions extends CaptureOptions {
  /** The system whose way to flush the files of a phase is used. A test passes another one. */
  readonly platform?: NodeJS.Platform;
}

export interface GroupResult {
  /** For each member in order: its result, or `undefined` for one that was not written and goes into a later write. */
  readonly results: readonly (Result<BatchResult> | undefined)[];
  /** True if a write or a flush failed, so the write ended for all members and none of them is stored. */
  readonly failed: boolean;
}

/** A group write plans no further member once this part of its hold time is over. */
const PLAN_HOLD_MS = CAPTURE_HOLD_MS / 2;

interface Planned {
  /** The position among the members. */
  readonly at: number;
  readonly plan: Plan;
  readonly step: Step;
}

function flushFolders(p: ProjectRef, members: readonly Planned[]): Result<void> {
  for (const folder of new Set(members.map(({ plan }) => storePath(p, plan.paths.dir)))) {
    const flushed = syncDirectory(folder);
    if (!flushed.ok) return flushed;
  }
  return ok(undefined);
}

function renameHeld(held: readonly Held[]): Result<void> {
  for (const { file, renamed } of held) {
    const done = file.commit();
    if (!done.ok) return done;
    renamed?.();
  }
  return ok(undefined);
}

/**
 * One phase of a group write over its members, then the flush of their folders. It gives the members that go on. A
 * member that can not be written for a reason of its own leaves with that result, and a member that does not fit in
 * the hold time leaves with none, unless no member fits. An `IO_ERROR` can be a failed write to the disk, so it ends
 * the write for all members, as a failed flush does.
 *
 * With `through`, a file that is replaced is not renamed before its bytes are on the disk, as a power loss could keep
 * the rename and lose them. The phase makes all temp files, flushes their folders, which there flushes the drive, and
 * then renames. No temp file of the phase stays.
 */
function writePhase<Member extends Planned>(
  p: ProjectRef, members: readonly Member[], results: (Result<BatchResult> | undefined)[], sync: FileSync,
  write: (member: Member, files: Files) => Result<void>,
): Result<readonly Member[]> {
  const temps: Held[][] = [];
  try {
    const written: { readonly member: Member; readonly held: readonly Held[] }[] = [];
    for (const member of members) {
      const held: Held[] = [];
      temps.push(held);
      const done = write(member, sync === 'through' ? holding(held) : AT_ONCE);
      if (done.ok) written.push({ member, held });
      else if (done.error.code === 'IO_ERROR') return done;
      else if (done.error.code !== 'LOCK_BUSY' || written.length === 0) results[member.at] = done;
    }
    const covered = flushFolders(p, written.filter(({ held }) => held.length > 0).map(({ member }) => member));
    if (!covered.ok) return covered;
    const renamed: Member[] = [];
    for (const { member, held } of written) {
      const done = renameHeld(held);
      if (done.ok) renamed.push(member);
      else if (done.error.code === 'IO_ERROR') return done;
      else results[member.at] = done;
    }
    const flushed = flushFolders(p, renamed);
    return flushed.ok ? ok(renamed) : flushed;
  } finally {
    for (const { file } of temps.flat()) file.discard();
  }
}

function captureGroup(
  p: ProjectRef, members: readonly GroupMember[], deadline: Deadline, options: GroupOptions,
): Result<GroupResult> {
  if (hasUnpublished(p)) return err('IO_ERROR');
  // A new state would need the key of each side file to be stored first, so a group needs a stored one.
  const stored = readState(p);
  if (!stored.ok) return stored;
  const results: (Result<BatchResult> | undefined)[] = members.map(() => undefined);
  const taken = new Set<SessionId>();
  const planned: Planned[] = [];
  for (const [at, { batch, consent }] of members.entries()) {
    // Plans must not take the whole hold time, or no group would be written. The other members go into a later write.
    if (planned.length > 0) {
      const late = deadline.past(PLAN_HOLD_MS);
      // A clock that fails ends the loop too: the test of the time after it gives the error.
      if (!late.ok || late.value) break;
    }
    // A second batch of a session can be planned only after the first one is written.
    if (taken.has(batch.sessionId)) continue;
    taken.add(batch.sessionId);
    const step = stepsOf(options, batch.sessionId);
    const begun = begin(p, batch, step);
    if (!begun.ok) results[at] = begun;
    else if ('outcome' in begun.value) results[at] = ok(begun.value);
    else {
      step('generation');
      const stop = unwritten(begun.value, consent);
      if (stop === undefined) planned.push({ at, plan: begun.value, step });
      else results[at] = ok(stop);
    }
  }
  if (planned.length === 0) return ok({ results, failed: false });
  // As in a single write, nothing is written with no hold time left.
  const start = timeLeft(deadline);
  if (!start.ok) {
    // A hold that is over was passed by the last plan: the ones before it fit without it, so they go into a later write.
    for (const { at } of start.error.code === 'LOCK_BUSY' ? planned.slice(-1) : planned) results[at] = start;
    return ok({ results, failed: false });
  }
  let live: readonly Planned[] = planned;
  // A failed write or flush: no later phase runs for any member, and none of them is stored.
  const failed = (error: Extract<Result<never>, { readonly ok: false }>): Result<GroupResult> => {
    for (const { at } of live) results[at] = error;
    return ok({ results, failed: true });
  };
  const publishers = planned.filter(({ plan }) => plan.publishing).length;
  const raised = raiseRecordGeneration(p, Math.max(1, publishers));
  if (!raised.ok) return failed(raised);
  options.pause?.('generation-raised');

  // The headers that publish take the last values of the raise, in the order of the members. A member that fails
  // leaves its value unused.
  let captureSeq = raised.value - publishers;
  const headed = planned.map(member => (
    { ...member, header: numbered(member.plan, member.plan.publishing ? ++captureSeq : captureSeq) }
  ));
  const sync = phaseSync(options.platform ?? process.platform);
  const opened = writePhase(p, headed, results, sync, ({ plan, step }, files) => {
    const left = timeLeft(deadline);
    if (!left.ok) return left;
    const record = openRecord(p, plan, step, sync, files);
    return record.ok ? writeSide(p, plan, step, sync, files) : record;
  });
  if (!opened.ok) return failed(opened);
  live = opened.value;
  const appended = writePhase(p, opened.value, results, sync, ({ plan, step }) => writeEvents(p, plan, step, sync));
  if (!appended.ok) return failed(appended);
  live = appended.value;
  const closed = writePhase(p, appended.value, results, sync, ({ plan, step, header }, files) => (
    closeRecord(p, plan, header, step, sync, files)
  ));
  if (!closed.ok) return failed(closed);
  live = closed.value;

  for (const { step } of live) step('publish');
  const fresh = closed.value.flatMap(({ plan, header }) => (plan.publishing ? [header] : []));
  const newest = fresh.at(-1);
  if (newest !== undefined) {
    const published = publish(p, newest.capture_seq);
    if (!published.ok) return failed(published);
  }
  options.pause?.('published');

  // Step 7 comes only here, after the flush of each phase.
  for (const { step } of live) step('index');
  const index = fresh.length === 0 ? NOTHING_TO_INDEX : indexPublished(p, fresh, deadline, options.indexer ?? NO_INDEXER);
  for (const { at, plan, header } of closed.value) {
    results[at] = ok(batchResult(plan, header, plan.publishing ? index : NOTHING_TO_INDEX));
  }
  return ok({ results, failed: false });
}

/**
 * Write the batches of several sessions in one hold of the main lock: the steps of contract 5.4 in phases. Each phase
 * runs over all sessions and is on the disk before the next one starts. `published` goes up once, after the last
 * header, so no session is listed before its files are complete. It needs a stored state.
 *
 * It plans members for half of the hold time at most, and the others get no result: they go into a later write. A
 * session whose plan alone needs more than the hold time gets `LOCK_BUSY`, as in a single write, since a capture holds
 * the lock for no longer. Such a session waits, and each later write gives the same answer until its plan fits.
 */
export function writeGroup(
  p: ProjectRef, members: readonly GroupMember[], options: GroupOptions = {},
): Result<GroupResult> {
  if (members.length > MAX_GROUP_SESSIONS) return err('INPUT_TOO_LARGE');
  for (const { batch } of members) {
    const checked = checkBatch(batch);
    if (!checked.ok) return checked;
  }
  return withLock(p, options.waitMs ?? LOCK_WAIT_MS, CAPTURE_HOLD_MS, deadline => captureGroup(p, members, deadline, options), lockOptions(options));
}

/**
 * Refuse a session for good, under the main lock: a tombstone with the reason `forget`. A session with stored events
 * keeps its record and gets none, because the next start would delete its files.
 */
export function refuseSession(
  p: ProjectRef, sessionId: SessionId, deletedAt: string, options: CaptureOptions = {},
): Result<void> {
  return withLock(p, options.waitMs ?? LOCK_WAIT_MS, CAPTURE_HOLD_MS, () => {
    const tombstones = readTombstones(p);
    if (!tombstones.ok) return tombstones;
    if (tombstones.value.some(tombstone => tombstone.session_id === sessionId)) return ok(undefined);
    const header = findHeader(p, sessionId);
    if (!header.ok && header.error.code !== 'NOT_FOUND') return header;
    if (header.ok && header.value.event_count > 0) return ok(undefined);
    const raised = raiseRecordGeneration(p);
    if (!raised.ok) return raised;
    const added = appendTombstone(p, { sessionId, reason: 'forget', deletedAt });
    return added.ok ? ok(undefined) : added;
  }, lockOptions(options));
}
