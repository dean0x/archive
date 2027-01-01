import { ok } from '@internal/contract';
import type { ArchiveEvent, HookEvent, SessionId } from '@internal/contract';
import { curationErr } from './errors.js';
import type { CurationResult } from './errors.js';
import { isEligibleUser } from './rules.js';
import type { ItemCounts } from './rules.js';
import { ITEM_TYPES } from './schema.js';
import type { PendingText, TrustClass } from './session-entries.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** The spawn window, and the interval between two model runs. */
export const SPAWN_WINDOW_MS = 1_800_000;
export const SLOT_DAY_MS = DAY_MS;
export const MAX_SLOTS_PER_WINDOW = 1;
/** A Stop hook starts work when the published cursor moved by at least this many captures. */
export const TRIGGER_GAP = 5;
export const EXTRACT_CHARS = 24_000;
export const EXTRACT_AGE_MS = 12 * HOUR_MS;
/** The back-off after the first, second and third failure in a row. */
export const BACKOFF_MS: readonly [number, number, number] = Object.freeze([HOUR_MS, 6 * HOUR_MS, 24 * HOUR_MS] as const);
const MAX_BACKOFF_MS = 24 * HOUR_MS;
/** The third batch-specific failure in a row parks the batch. */
export const PARK_AFTER_FAILURES = 3;
export const MAINTENANCE_INTERVAL_MS = 7 * DAY_MS;
export const REVIEW_INTERVAL_MS = 7 * DAY_MS;
export const REVIEW_ACTIVE_TRIGGER = 25;
export const REVIEW_TYPE_TRIGGER = 8;
export const REVIEW_NEW_TRIGGER = 5;
/** A check sends at most ten notes. */
export const MAX_CHECK_ITEMS = 10;
/** A review run resolves the two newest sources of each item, at most 60 calls. */
export const REVIEW_SOURCES_PER_ITEM = 2;
export const MAX_REVIEW_RESOLVES = 60;
export const MAX_HEADER_PAGES = 5;
export const MAX_EVENT_READS = 20;
/** Event reads that the scan never uses, so scanning pages without a user event cannot starve delivery. */
export const DELIVERY_RESERVE_READS = 10;
export const MAX_SCAN_READS = MAX_EVENT_READS - DELIVERY_RESERVE_READS;

const MAX_SLOT_ROWS = 1_000;
const MAX_PAGE_EVENTS = 1_000;
const MAX_HEADERS = 5_000;
const MAX_FAILURE_KEY = 128;

function count(...values: readonly number[]): boolean {
  return values.every(value => Number.isSafeInteger(value) && value >= 0);
}

/**
 * Two times are close when they are less than a window apart in either direction. A time far in the
 * future shows a clock that moved back, so it never holds a limit shut for longer than one window.
 */
export function within(nowMs: number, thenMs: number, windowMs: number): boolean {
  return Math.abs(nowMs - thenMs) < windowMs;
}

// ---- triggers (AC-8) ----

export type TriggerReason = 'start' | 'ignored-event' | 'no-new-capture' | 'gap-too-small' | 'window-closed';

export interface TriggerInput {
  readonly event: HookEvent;
  /** The published archive cursor now. */
  readonly published: number;
  /** The published cursor at the last trigger stamp. */
  readonly triggerCursor: number;
  /** The durable spawn stamp. Zero means that no worker ever started. */
  readonly spawnStampMs: number;
  readonly nowMs: number;
  readonly pendingPurge: boolean;
}

/**
 * Decide whether a hook event starts the worker. Stop needs a cursor gap of five. SessionStart and
 * SessionEnd need no new capture. PostCompact needs one. The spawn window applies to every start, except that a
 * pending purge starts work outside it.
 */
export function decideTrigger(input: TriggerInput): CurationResult<TriggerReason> {
  const { event, published, triggerCursor, spawnStampMs, nowMs } = input;
  if (!count(published, triggerCursor, spawnStampMs, nowMs)) return curationErr('CURATION_SCHEMA');
  switch (event) {
    case 'SessionStart':
    case 'SessionEnd':
      break;
    case 'Stop':
      if (published - triggerCursor < TRIGGER_GAP) return ok('gap-too-small');
      break;
    case 'PostCompact':
      if (published <= triggerCursor) return ok('no-new-capture');
      break;
    case 'StopFailure':
    case 'SubagentStop':
      return ok('ignored-event');
    default:
      return event satisfies never;
  }
  const open = input.pendingPurge || spawnStampMs === 0 || !within(nowMs, spawnStampMs, SPAWN_WINDOW_MS);
  return ok(open ? 'start' : 'window-closed');
}

// ---- model slots and the model gate (AC-8) ----

export interface SlotUse {
  readonly reservedMs: number;
  readonly state: 'reserved' | 'used' | 'freed';
}

/**
 * One model run per 30 minutes. A freed slot counts for nothing. The claim transaction stays the authority.
 */
export function slotCheck(slots: readonly SlotUse[], nowMs: number): CurationResult<void> {
  if (slots.length > MAX_SLOT_ROWS) return curationErr('CURATION_LIMIT');
  if (!count(nowMs) || !slots.every(slot => count(slot.reservedMs))) return curationErr('CURATION_SCHEMA');
  const recent = slots.some(slot => slot.state !== 'freed' && within(nowMs, slot.reservedMs, SPAWN_WINDOW_MS));
  return recent ? curationErr('CURATION_SLOT_LIMIT') : ok(undefined);
}

export type GateDecision = 'run' | 'drain-only' | 'backoff' | 'slot-limit';

export interface GateInput {
  readonly nowMs: number;
  readonly pendingPurge: boolean;
  readonly backoffUntilMs: number;
  readonly slots: readonly SlotUse[];
}

/** The first reason that stops a model call. A pending purge comes first: deletions drain before every budget check. */
export function modelGate(input: GateInput): CurationResult<GateDecision> {
  const { nowMs, backoffUntilMs } = input;
  if (!count(nowMs, backoffUntilMs)) return curationErr('CURATION_SCHEMA');
  if (input.pendingPurge) return ok('drain-only');
  // A back-off longer than the longest step shows a clock that moved back, so it ends.
  if (backoffUntilMs > nowMs && backoffUntilMs - nowMs <= MAX_BACKOFF_MS) return ok('backoff');
  const slots = slotCheck(input.slots, nowMs);
  if (!slots.ok) return slots.error.code === 'CURATION_SLOT_LIMIT' ? ok('slot-limit') : slots;
  return ok('run');
}

// ---- failures and back-off (AC-8) ----

export interface FailureState {
  readonly failureCount: number;
  readonly failureKey: string | null;
  readonly backoffUntilMs: number;
}

export const NO_FAILURE: FailureState = Object.freeze({ failureCount: 0, failureKey: null, backoffUntilMs: 0 });

/**
 * `busy` is an archive that is busy or untrusted for feedback: no failure and no back-off. `environment` is a
 * failure that no batch causes. It backs off and never parks. `batch` is a failure that the batch text can cause.
 */
export type FailureKind = 'busy' | 'environment' | 'batch';

export interface FailureOutcome {
  readonly state: FailureState;
  /** True when the failure parks the range of the batch: the third one in a row, or the first one of a weak pack. */
  readonly park: boolean;
}

const BATCH_CODES: ReadonlySet<string> = new Set([
  'CURATION_SCHEMA', 'CURATION_EVIDENCE', 'CURATION_TEXT', 'CURATION_LIMIT', 'CURATION_REFUSED', 'CURATION_MAX_TURNS',
  'CURATION_PINNED', 'CURATION_TRANSITION',
]);
const BUSY_CODES: ReadonlySet<string> = new Set(['LOCK_BUSY', 'CONCURRENT_CHANGE']);
/** The work went stale or another owner holds it. Nothing failed, so nothing is recorded. */
const BLOCKED_CODES: ReadonlySet<string> = new Set([
  'CURATION_STALE', 'CURATION_PURGE_PENDING', 'CURATION_CLAIM_HELD', 'CURATION_SLOT_LIMIT', 'NOT_ACTIVE',
]);

/**
 * The class of a failure code. A batch failure is a code that the text of the batch can cause. A busy archive or
 * store is `busy`. A stale or blocked run is `none`, which records no failure. Every other code is an environment
 * failure (no record, no CLI, sign-out, usage limit, time-out, a read or write error, an untrusted file): it backs
 * off and never parks.
 */
export function failureKindOf(code: string): FailureKind | 'none' {
  if (BLOCKED_CODES.has(code)) return 'none';
  if (BUSY_CODES.has(code)) return 'busy';
  return BATCH_CODES.has(code) ? 'batch' : 'environment';
}

function backoff(step: number, nowMs: number): number {
  return nowMs + (BACKOFF_MS[Math.min(step, BACKOFF_MS.length) - 1] ?? MAX_BACKOFF_MS);
}

/** Use the durable count for a failed model call. */
export function recordPaidFailure(state: FailureState, key: string, tries: number, nowMs: number, weak: boolean): FailureOutcome {
  if (weak) return { state, park: true };
  if (tries >= PARK_AFTER_FAILURES) return { state: NO_FAILURE, park: true };
  return { state: { failureKey: key, failureCount: tries, backoffUntilMs: backoff(tries, nowMs) }, park: false };
}

/**
 * Record one failed run. The step counts failures in a row of one class: an environment failure and a
 * failure of another batch each start the count again. The batch key names the first event of the batch,
 * which stays the same while delivery stays put. A batch failure of a weak pack parks at once and keeps the state:
 * a back-off would stop class 1 too, and the stored count can be of a pack of class 1.
 */
export function recordFailure(
  state: FailureState, kind: FailureKind, batchKey: string | null, nowMs: number, weak = false,
): CurationResult<FailureOutcome> {
  if (!count(nowMs, state.failureCount, state.backoffUntilMs)) return curationErr('CURATION_SCHEMA');
  switch (kind) {
    case 'busy':
      return ok({ state, park: false });
    case 'environment': {
      const step = Math.min(state.failureKey === null ? state.failureCount + 1 : 1, PARK_AFTER_FAILURES);
      return ok({ state: { failureCount: step, failureKey: null, backoffUntilMs: backoff(step, nowMs) }, park: false });
    }
    case 'batch': {
      if (batchKey === null || batchKey.length === 0) return curationErr('CURATION_SCHEMA');
      if (batchKey.length > MAX_FAILURE_KEY) return curationErr('CURATION_LIMIT');
      if (weak) return ok({ state, park: true });
      const step = (state.failureKey === batchKey ? state.failureCount : 0) + 1;
      if (step >= PARK_AFTER_FAILURES) return ok({ state: NO_FAILURE, park: true });
      return ok({ state: { failureCount: step, failureKey: batchKey, backoffUntilMs: backoff(step, nowMs) }, park: false });
    }
    default:
      return kind satisfies never;
  }
}

// ---- maintenance and review (AC-8, AC-19) ----

/** Maintenance runs at most once per seven days. A store that never ran it is due. */
export function maintenanceDue(lastMs: number | null, nowMs: number): CurationResult<boolean> {
  if (!count(nowMs) || (lastMs !== null && !count(lastMs))) return curationErr('CURATION_SCHEMA');
  return ok(lastMs === null || !within(nowMs, lastMs, MAINTENANCE_INTERVAL_MS));
}

export interface ReviewInput {
  readonly nowMs: number;
  readonly lastReviewMs: number | null;
  readonly clockMs: number | null;
  readonly newActive: number;
  /** The stored review flag, which rises when the active counts cross a threshold. */
  readonly flagged: boolean;
  /** The active items that are not pinned. A review of none has nothing to do. */
  readonly reviewable: number;
}

export type NextReview = { readonly kind: 'none' | 'due' } | { readonly kind: 'date'; readonly atMs: number };

/** A review has its own interval and can start early when the active counts trigger it. */
export function nextReview(input: ReviewInput): CurationResult<NextReview> {
  const { nowMs, lastReviewMs, clockMs, newActive, reviewable } = input;
  if (!count(nowMs, newActive, reviewable) || (lastReviewMs !== null && !count(lastReviewMs)) ||
    (clockMs !== null && !count(clockMs))) return curationErr('CURATION_SCHEMA');
  const from = clockMs === null ? lastReviewMs : Math.max(clockMs, lastReviewMs ?? clockMs);
  if (reviewable === 0) return ok({ kind: 'none' });
  if (input.flagged || newActive >= REVIEW_NEW_TRIGGER || (from !== null && nowMs - from >= REVIEW_INTERVAL_MS)) {
    return ok({ kind: 'due' });
  }
  return ok(from === null ? { kind: 'none' } : { kind: 'date', atMs: from + REVIEW_INTERVAL_MS });
}

export function reviewDue(input: ReviewInput): CurationResult<boolean> {
  const next = nextReview(input);
  return next.ok ? ok(next.value.kind === 'due') : next;
}

const activeTotal = ({ active }: ItemCounts): number => ITEM_TYPES.reduce((sum, type) => sum + active[type], 0);

/** True at 25 active items, or at 8 active items of one type. */
export function reviewThresholdReached(counts: ItemCounts): boolean {
  return activeTotal(counts) >= REVIEW_ACTIVE_TRIGGER || ITEM_TYPES.some(type => counts.active[type] >= REVIEW_TYPE_TRIGGER);
}

/** The total and each type raise the flag only when their own count crosses the threshold. */
export function crossedReviewThreshold(before: ItemCounts, after: ItemCounts): boolean {
  const crossed = (from: number, to: number, threshold: number) => from < threshold && to >= threshold;
  return crossed(activeTotal(before), activeTotal(after), REVIEW_ACTIVE_TRIGGER) ||
    ITEM_TYPES.some(type => crossed(before.active[type], after.active[type], REVIEW_TYPE_TRIGGER));
}

// ---- header scan, eligibility scan and delivery (AC-7) ----

export interface ReadUse {
  readonly headerPages: number;
  readonly scanReads: number;
  readonly deliveryReads: number;
}

export const canReadHeaderPage = (use: ReadUse): boolean => use.headerPages < MAX_HEADER_PAGES;
export const canDeliver = (use: ReadUse): boolean => use.scanReads + use.deliveryReads < MAX_EVENT_READS;
/** A scan read must leave the reserved delivery reads untouched. */
export const canScan = (use: ReadUse): boolean => use.scanReads < MAX_SCAN_READS && canDeliver(use);

/** The positions of one session. `userEvents` counts the eligible user events after `deliverSeq` up to `scanSeq`. */
export interface SessionCursor {
  readonly scanSeq: number;
  readonly deliverSeq: number;
  readonly userEvents: number;
}

export interface ScanPage {
  /** The events that the archive returned after `scanSeq`, in order. */
  readonly events: readonly Pick<ArchiveEvent, 'seq' | 'kind' | 'agent'>[];
  /** The `lastSeq` of the archive page. */
  readonly lastSeq: number;
  /** The event count of the header when this page reached the end of the session, else null. */
  readonly endSeq: number | null;
}

/**
 * Count the eligible user events of one page and move the scan position. The position never moves back,
 * and a page that reaches the end of the session moves it past events that are never eligible.
 */
export function advanceScan(position: SessionCursor, page: ScanPage): CurationResult<SessionCursor> {
  const { events, lastSeq, endSeq } = page;
  if (!count(position.scanSeq, position.deliverSeq, position.userEvents, lastSeq) || (endSeq !== null && !count(endSeq))) {
    return curationErr('CURATION_SCHEMA');
  }
  if (events.length > MAX_PAGE_EVENTS) return curationErr('CURATION_LIMIT');
  if (lastSeq < position.scanSeq) return curationErr('CURATION_CURSOR');
  if (lastSeq !== (events.at(-1)?.seq ?? position.scanSeq)) return curationErr('CURATION_SCHEMA');
  let previous = position.scanSeq;
  for (const { seq } of events) {
    if (!Number.isSafeInteger(seq) || seq <= previous) return curationErr('CURATION_CURSOR');
    previous = seq;
  }
  return ok({
    scanSeq: endSeq === null ? lastSeq : Math.max(lastSeq, endSeq),
    deliverSeq: position.deliverSeq,
    userEvents: position.userEvents + events.filter(isEligibleUser).length,
  });
}

/**
 * Move the delivery position to the end of a pack. The pack held every eligible event after the old position, so
 * a pack that reaches the scan position leaves no counted user event. A shorter pack leaves the rest.
 */
export function advanceDelivery(
  position: SessionCursor, delivered: { readonly toSeq: number; readonly userEvents: number },
): CurationResult<SessionCursor> {
  const { toSeq, userEvents } = delivered;
  if (!count(position.scanSeq, position.deliverSeq, position.userEvents, toSeq, userEvents)) return curationErr('CURATION_SCHEMA');
  if (toSeq < position.deliverSeq) return curationErr('CURATION_CURSOR');
  return ok({
    scanSeq: Math.max(position.scanSeq, toSeq),
    deliverSeq: toSeq,
    userEvents: toSeq >= position.scanSeq ? 0 : Math.max(0, position.userEvents - userEvents),
  });
}

/** The eligible user events of all sessions that no pack delivered. */
export function countEligible(cursors: readonly Pick<SessionCursor, 'userEvents'>[]): CurationResult<number> {
  if (cursors.length > MAX_HEADERS) return curationErr('CURATION_LIMIT');
  if (!count(...cursors.map(cursor => cursor.userEvents))) return curationErr('CURATION_SCHEMA');
  return ok(cursors.reduce((sum, cursor) => sum + cursor.userEvents, 0));
}

// ---- trust classes ----

/** The waiting sessions of class 3 that stay. Older ones are passed, so they never pile up. */
export const MAX_WEAK_WAITING = 20;
const TRUST_CLASSES: readonly TrustClass[] = Object.freeze([1, 2, 3]);

/** A pack of class 2 or 3 is weak: it gives way to class 1. A pack that sends no event has no class. */
export const isWeak = (trust: TrustClass | null): boolean => trust !== null && trust > 1;

export interface WaitingSession {
  readonly sessionId: SessionId;
  readonly captureSeq: number;
  readonly trust: TrustClass;
  /** No later run sends it: the first run leaves it out, or it holds no prompt that counts. */
  readonly never: boolean;
}

/**
 * The waiting sessions that move to their end without a read: the ones that no run sends, the weak ones up to
 * `olderHalfEnd`, the end of the older half of a full list, and all but the newest of class 3. A weak session that
 * waits for ever holds the project cursor, and then a full list shows no new session.
 */
export function passedSessions(waiting: readonly WaitingSession[], olderHalfEnd: number): ReadonlySet<SessionId> {
  const passed = new Set(waiting
    .filter(session => session.never || (session.trust > 1 && session.captureSeq <= olderHalfEnd))
    .map(session => session.sessionId));
  const weak = waiting.filter(session => session.trust === 3 && !passed.has(session.sessionId))
    .toSorted((a, b) => b.captureSeq - a.captureSeq);
  for (const session of weak.slice(MAX_WEAK_WAITING)) passed.add(session.sessionId);
  return passed;
}

/** Pick the strongest class with enough text or an old enough user event. */
export function classOfRun(
  sessions: readonly (PendingText & { readonly trust: TrustClass })[], nowMs: number,
): CurationResult<TrustClass | null> {
  if (sessions.length > MAX_HEADERS) return curationErr('CURATION_LIMIT');
  if (!count(nowMs) || sessions.some(({ chars, oldestMs }) => !count(chars) || (oldestMs !== null && !count(oldestMs)))) {
    return curationErr('CURATION_SCHEMA');
  }
  for (const trust of TRUST_CLASSES) {
    let chars = 0;
    let oldestMs: number | null = null;
    for (const session of sessions) {
      if (session.trust !== trust) continue;
      chars += session.chars;
      if (session.oldestMs === null) continue;
      oldestMs = oldestMs === null ? session.oldestMs : Math.min(oldestMs, session.oldestMs);
    }
    if (oldestMs !== null && (chars >= EXTRACT_CHARS || !within(nowMs, oldestMs, EXTRACT_AGE_MS))) return ok(trust);
  }
  return ok(null);
}

export interface HeaderProgress {
  readonly captureSeq: number;
  readonly eventCount: number;
  readonly deliverSeq: number;
}

/**
 * The project delivery cursor passes a header only when its session is delivered to the last event, and it
 * passes headers in capture order. It stops at the first header that is not complete, and never moves back.
 */
export function projectCursor(current: number, headers: readonly HeaderProgress[]): CurationResult<number> {
  if (headers.length > MAX_HEADERS) return curationErr('CURATION_LIMIT');
  if (!count(current) || !headers.every(({ captureSeq, eventCount, deliverSeq }) => count(captureSeq, eventCount, deliverSeq))) {
    return curationErr('CURATION_SCHEMA');
  }
  let cursor = current;
  for (const header of headers.toSorted((a, b) => a.captureSeq - b.captureSeq)) {
    if (header.deliverSeq < header.eventCount) break;
    cursor = Math.max(cursor, header.captureSeq);
  }
  return ok(cursor);
}
