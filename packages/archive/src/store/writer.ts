import { isDeepStrictEqual } from 'node:util';
import { err, ok, parseEvent, parseHeader, parseJson, parseSessionId, parseSrc } from '@internal/contract';
import type {
  ArchiveEvent, ArchiveState, ErrorCode, ProjectRef, Result, SessionHeader, SessionId, SourceOffsets,
} from '@internal/contract';
import { CAPTURE_HOLD_MS, LOCK_WAIT_MS } from '../deadline.js';
import type { Deadline } from '../deadline.js';
import { appendPrivate, truncateToLastNewline } from '../fsx.js';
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
import { publishCapture, raiseRecordGeneration, readStateOrNew, writeState } from './state.js';
import { appendTombstone, readTombstones } from './tombstones.js';

export { LOCK_WAIT_MS };

/** A code of the store that the next session would give too: a run stops at it. */
export function isFatal(code: ErrorCode): boolean {
  return code === 'UNTRUSTED_FILE' || code === 'NOT_ACTIVE';
}
export const MAX_BATCH_EVENTS = 1_000;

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
  /** Called before each write step. */
  readonly onStep?: (step: WriteStep) => void;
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
  const captureSeq = publishing ? loaded.value.state.published + 1 : base.capture_seq;
  if (!Number.isSafeInteger(captureSeq)) return err('IO_ERROR');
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

function appendEvents(p: ProjectRef, paths: SessionPaths, bytes: string): Result<void> {
  if (bytes.length === 0) return ok(undefined);
  const guard = guardPath(p, paths.events, 'write');
  return guard.ok ? appendPrivate(storePath(p, paths.events), bytes) : guard;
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

/** Step 7. A failure here never undoes steps 1 to 6: the next lock hold catches up. */
function indexPublished(p: ProjectRef, header: SessionHeader, deadline: Deadline, indexer: Indexer): IndexOutcome {
  const expired = deadline.expired();
  if (!expired.ok) return { indexed: false, indexError: expired.error.code };
  if (expired.value) return { indexed: false, indexError: null };
  const tombstones = readTombstones(p);
  if (!tombstones.ok) return { indexed: false, indexError: tombstones.error.code };
  if (tombstones.value.some(tombstone => tombstone.session_id === header.session_id)) return { indexed: false, indexError: null };
  const result = runIndexer(() => indexer.indexSession(p, header, deadline));
  return result.ok ? { indexed: result.value.complete, indexError: null } : { indexed: false, indexError: result.error.code };
}

function capture(p: ProjectRef, batch: CaptureBatch, deadline: Deadline, options: CaptureOptions, consent?: () => boolean): Result<BatchResult> {
  const step = (name: WriteStep): void => options.onStep?.(name);
  step('tombstones');
  const tombstones = readTombstones(p);
  if (!tombstones.ok) return tombstones;
  if (tombstones.value.some(tombstone => tombstone.session_id === batch.sessionId)) return ok(NO_WRITE('tombstoned'));
  const planned = planBatch(p, batch);
  if (!planned.ok) return planned;
  const plan = planned.value;
  if (plan === undefined) return ok(NO_WRITE('nothing'));

  const start = timeLeft(deadline);
  if (!start.ok) return start;
  // The generation goes up first, so a crash never leaves changed data under an old generation.
  step('generation');
  if (consent !== undefined && !consent()) return ok(NO_WRITE('refused'));
  // The generation stays too. The caller goes on from the event count.
  if (plan.unchanged) return ok({ ...NO_WRITE('nothing'), eventCount: plan.updated.event_count });
  if (plan.seed !== undefined) {
    const seeded = writeState(p, plan.seed);
    if (!seeded.ok) return seeded;
  }
  const raised = raiseRecordGeneration(p);
  if (!raised.ok) return raised;
  options.pause?.('generation-raised');

  step('initial-header');
  if (plan.initial !== undefined) {
    const written = writeHeader(p, plan.initial);
    if (!written.ok) return written;
  }
  step('repair-tail');
  const repaired = repairTail(p, plan.paths);
  if (!repaired.ok) return repaired;
  // After the append, steps 4 to 6 run to the end: a half-published capture would wait for the next repair.
  const append = timeLeft(deadline);
  if (!append.ok) return append;
  if (plan.side !== undefined) {
    step('side');
    const side = writeSideFile(p, plan.paths, plan.side);
    if (!side.ok) return side;
  }
  step('append');
  const appended = appendEvents(p, plan.paths, plan.bytes);
  if (!appended.ok) return appended;
  step('source');
  if (plan.source !== undefined) {
    const source = writeSource(p, plan.paths, plan.source);
    if (!source.ok) return source;
  }
  step('header');
  if (!plan.quiet) {
    const header = writeHeader(p, plan.updated);
    if (!header.ok) return header;
  }
  step('publish');
  if (plan.publishing) {
    const published = publishCapture(p, plan.updated.capture_seq);
    if (!published.ok) return published;
  }
  options.pause?.('published');

  step('index');
  const index: IndexOutcome = plan.publishing
    ? indexPublished(p, plan.updated, deadline, options.indexer ?? NO_INDEXER)
    : { indexed: true, indexError: null };
  return ok({
    outcome: plan.publishing ? 'published' : 'status', appended: plan.appended,
    captureSeq: plan.updated.capture_seq, eventCount: plan.updated.event_count, ...index,
  });
}

/**
 * Write one capture batch of one session in one hold of the main lock (contract 5.4). The worker runs
 * `repairAtStart` once before its first batch, so every `capture_seq` value is new.
 * Call it again for a batch that holds only a status change: it writes the header with the same `capture_seq`.
 */
export function writeBatch(
  p: ProjectRef, batch: CaptureBatch, options: CaptureOptions = {}, consent?: () => boolean,
): Result<BatchResult> {
  const id = parseSessionId(batch.sessionId);
  if (!id.ok) return id;
  if (batch.events.length > MAX_BATCH_EVENTS) return err('INPUT_TOO_LARGE');
  return withLock(p, options.waitMs ?? LOCK_WAIT_MS, CAPTURE_HOLD_MS, deadline => capture(p, batch, deadline, options, consent), lockOptions(options));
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
