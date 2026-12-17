import { parseSessionId } from '@internal/contract';
import type { ArchiveEvent, SessionId } from '@internal/contract';
import { describe, expect, test } from 'vitest';
import type { CurationResult } from '../src/core/errors.js';
import type { ItemCounts } from '../src/core/rules.js';
import {
  BACKOFF_MS, DELIVERY_RESERVE_READS, MAX_EVENT_READS, MAX_HEADER_PAGES, MAX_SCAN_READS, MIN_USER_EVENTS,
  NO_FAILURE, SLOT_DAY_MS, SPAWN_WINDOW_MS, advanceDelivery, advanceScan, canDeliver, canReadHeaderPage, canScan,
  countEligible, crossedReviewThreshold, decideTrigger, maintenanceDue, modelGate, projectCursor, recordFailure,
  reviewDue, reviewThresholdReached, slotCheck,
} from '../src/core/schedule.js';
import type { GateInput, ScanPage, SessionCursor, SlotUse, TriggerInput } from '../src/core/schedule.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 17, 10, 0, 0);
const SUB_AGENT = 'sub:agent-1' as ArchiveEvent['agent'];

function value<T>(result: CurationResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

function session(index: number): SessionId {
  const parsed = parseSessionId(`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
  if (!parsed.ok) throw new Error(parsed.error.code);
  return parsed.value;
}

describe('trigger rules', () => {
  const base: TriggerInput = {
    event: 'Stop', published: 20, triggerCursor: 15, spawnStampMs: NOW - SPAWN_WINDOW_MS, nowMs: NOW, pendingPurge: false,
  };

  // TP-73 (pure rule)
  test('TP-73 a Stop triggers only at a cursor gap of five or more and outside the spawn window', () => {
    expect(value(decideTrigger(base))).toBe('start');
    expect(value(decideTrigger({ ...base, published: 19 }))).toBe('gap-too-small');
    expect(value(decideTrigger({ ...base, spawnStampMs: NOW - SPAWN_WINDOW_MS + 1 }))).toBe('window-closed');
  });

  // TP-74 (pure rule)
  test('TP-74 session start and end trigger without a new capture and PostCompact needs one', () => {
    const quiet = { ...base, published: 15 };
    expect(value(decideTrigger({ ...quiet, event: 'SessionStart' }))).toBe('start');
    expect(value(decideTrigger({ ...quiet, event: 'SessionEnd' }))).toBe('start');
    expect(value(decideTrigger({ ...quiet, event: 'PostCompact' }))).toBe('no-new-capture');
    expect(value(decideTrigger({ ...quiet, event: 'PostCompact', published: 16 }))).toBe('start');
  });

  test('the spawn window still applies to a session start and a PostCompact', () => {
    const closed = { ...base, spawnStampMs: NOW - 1 };
    expect(value(decideTrigger({ ...closed, event: 'SessionStart' }))).toBe('window-closed');
    expect(value(decideTrigger({ ...closed, event: 'PostCompact', published: 16 }))).toBe('window-closed');
  });

  test('events that curation does not serve never trigger', () => {
    expect(value(decideTrigger({ ...base, event: 'StopFailure' }))).toBe('ignored-event');
    expect(value(decideTrigger({ ...base, event: 'SubagentStop' }))).toBe('ignored-event');
  });

  // TP-77 (pure rule)
  test('TP-77 a pending purge starts work outside the spawn window and nowhere else', () => {
    const closed = { ...base, spawnStampMs: NOW - 1, pendingPurge: true };
    expect(value(decideTrigger(closed))).toBe('start');
    expect(value(decideTrigger({ ...closed, published: 16 }))).toBe('gap-too-small');
    expect(value(decideTrigger({ ...closed, event: 'StopFailure' }))).toBe('ignored-event');
  });

  test('a stamp of zero means that no worker ever started', () => {
    expect(value(decideTrigger({ ...base, spawnStampMs: 0, nowMs: 5 }))).toBe('start');
  });

  test('a stamp far in the future shows a moved clock and does not hold the window shut', () => {
    expect(value(decideTrigger({ ...base, spawnStampMs: NOW + SPAWN_WINDOW_MS }))).toBe('start');
    expect(value(decideTrigger({ ...base, spawnStampMs: NOW + SPAWN_WINDOW_MS - 1 }))).toBe('window-closed');
  });

  test('refuses a cursor or time that is not a count, so a bad value cannot start work', () => {
    for (const bad of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(decideTrigger({ ...base, published: bad })).toMatchObject({ ok: false, error: { code: 'CURATION_SCHEMA' } });
      expect(decideTrigger({ ...base, nowMs: bad })).toMatchObject({ ok: false, error: { code: 'CURATION_SCHEMA' } });
    }
  });
});

describe('model slots and the model gate', () => {
  const used = (ms: number): SlotUse => ({ reservedMs: ms, state: 'used' });

  test('allows one model run per 30 minutes and ten per day', () => {
    expect(slotCheck([], NOW)).toMatchObject({ ok: true });
    expect(slotCheck([used(NOW - SPAWN_WINDOW_MS + 1)], NOW)).toMatchObject({ ok: false, error: { code: 'CURATION_SLOT_LIMIT' } });
    expect(slotCheck([used(NOW - SPAWN_WINDOW_MS)], NOW)).toMatchObject({ ok: true });
    const nine = Array.from({ length: 9 }, (_, index) => used(NOW - SPAWN_WINDOW_MS * (index + 2)));
    expect(slotCheck(nine, NOW)).toMatchObject({ ok: true });
    expect(slotCheck([...nine, used(NOW - SPAWN_WINDOW_MS * 11)], NOW)).toMatchObject({ ok: false });
    expect(slotCheck([...nine, used(NOW - SLOT_DAY_MS)], NOW)).toMatchObject({ ok: true });
  });

  test('a freed slot counts for nothing and a reserved slot counts', () => {
    expect(slotCheck([{ reservedMs: NOW - 1, state: 'freed' }], NOW)).toMatchObject({ ok: true });
    expect(slotCheck([{ reservedMs: NOW - 1, state: 'reserved' }], NOW)).toMatchObject({ ok: false });
  });

  test('refuses a slot list beyond its bound', () => {
    const many = Array.from({ length: 1_001 }, () => ({ reservedMs: 0, state: 'freed' as const }));
    expect(slotCheck(many, NOW)).toMatchObject({ ok: false, error: { code: 'CURATION_LIMIT' } });
  });

  const gate: GateInput = {
    nowMs: NOW, pendingPurge: false, backoffUntilMs: 0, eligibleUserEvents: MIN_USER_EVENTS, slots: [],
  };

  // TP-77 (pure rule), TP-78 (pure rule)
  test('TP-77 a pending purge drains deletions before every budget and minimum-event check', () => {
    expect(value(modelGate({ ...gate, pendingPurge: true, backoffUntilMs: NOW + HOUR, eligibleUserEvents: 0 })))
      .toBe('drain-only');
  });

  test('TP-78 fewer than five counted user events make no model call', () => {
    expect(value(modelGate({ ...gate, eligibleUserEvents: MIN_USER_EVENTS - 1 }))).toBe('few-events');
    expect(value(modelGate(gate))).toBe('run');
  });

  test('a back-off that has not ended and a slot limit stop the model call', () => {
    expect(value(modelGate({ ...gate, backoffUntilMs: NOW + 1 }))).toBe('backoff');
    expect(value(modelGate({ ...gate, backoffUntilMs: NOW }))).toBe('run');
    expect(value(modelGate({ ...gate, slots: [used(NOW - 1)] }))).toBe('slot-limit');
  });

  test('a back-off longer than the longest step shows a moved clock and ends', () => {
    expect(value(modelGate({ ...gate, backoffUntilMs: NOW + 24 * HOUR }))).toBe('backoff');
    expect(value(modelGate({ ...gate, backoffUntilMs: NOW + 24 * HOUR + 1 }))).toBe('run');
  });
});

describe('failures and back-off', () => {
  const key = `${session(1)}#4`;

  // TP-80
  test('TP-80 environment failures back off for one, six and 24 hours and never park', () => {
    let state = NO_FAILURE;
    const waits: number[] = [];
    for (let index = 0; index < 5; index++) {
      const outcome = value(recordFailure(state, 'environment', null, NOW));
      expect(outcome.park).toBe(false);
      waits.push(outcome.state.backoffUntilMs - NOW);
      state = outcome.state;
    }
    expect(waits).toEqual([HOUR, 6 * HOUR, 24 * HOUR, 24 * HOUR, 24 * HOUR]);
    expect(BACKOFF_MS).toEqual([HOUR, 6 * HOUR, 24 * HOUR]);
    expect(state.failureCount).toBeLessThanOrEqual(3);
  });

  // TP-80, TP-81 (pure rule)
  test('TP-80 batch failures back off for one and six hours and the third parks the range', () => {
    const first = value(recordFailure(NO_FAILURE, 'batch', key, NOW));
    expect(first).toEqual({ park: false, state: { failureCount: 1, failureKey: key, backoffUntilMs: NOW + HOUR } });
    const second = value(recordFailure(first.state, 'batch', key, NOW));
    expect(second).toEqual({ park: false, state: { failureCount: 2, failureKey: key, backoffUntilMs: NOW + 6 * HOUR } });
    const third = value(recordFailure(second.state, 'batch', key, NOW));
    expect(third).toEqual({ park: true, state: NO_FAILURE });
  });

  test('TP-81 a failure of another batch starts its own count and does not park', () => {
    const first = value(recordFailure(NO_FAILURE, 'batch', key, NOW));
    const second = value(recordFailure(first.state, 'batch', key, NOW));
    const other = value(recordFailure(second.state, 'batch', `${session(2)}#9`, NOW));
    expect(other).toMatchObject({ park: false, state: { failureCount: 1, backoffUntilMs: NOW + HOUR } });
  });

  test('TP-81 an environment failure between batch failures breaks the run of batch failures', () => {
    const first = value(recordFailure(NO_FAILURE, 'batch', key, NOW));
    const env = value(recordFailure(first.state, 'environment', null, NOW));
    expect(env).toMatchObject({ park: false, state: { failureCount: 1, failureKey: null } });
    const again = value(recordFailure(env.state, 'batch', key, NOW));
    expect(again).toMatchObject({ park: false, state: { failureCount: 1, failureKey: key } });
  });

  test('TP-79 a busy archive adds no failure and no back-off', () => {
    const state = { failureCount: 2, failureKey: key, backoffUntilMs: NOW + HOUR };
    expect(value(recordFailure(state, 'busy', null, NOW))).toEqual({ park: false, state });
  });

  test('a batch failure needs a bounded batch key', () => {
    expect(recordFailure(NO_FAILURE, 'batch', null, NOW)).toMatchObject({ ok: false, error: { code: 'CURATION_SCHEMA' } });
    expect(recordFailure(NO_FAILURE, 'batch', 'x'.repeat(129), NOW)).toMatchObject({ ok: false, error: { code: 'CURATION_LIMIT' } });
  });
});

describe('maintenance and review rules', () => {
  // TP-82
  test('TP-82 maintenance runs at most once per seven days', () => {
    expect(value(maintenanceDue(null, NOW))).toBe(true);
    expect(value(maintenanceDue(NOW - 7 * DAY + 1, NOW))).toBe(false);
    expect(value(maintenanceDue(NOW - 7 * DAY, NOW))).toBe(true);
    expect(value(maintenanceDue(NOW + 7 * DAY, NOW))).toBe(true);
    expect(value(maintenanceDue(NOW + DAY, NOW))).toBe(false);
  });

  const review = { nowMs: NOW, lastReviewMs: null, flagged: false, maintenanceDue: true, reviewable: 3 };

  test('AC-19 a review runs at the maintenance slot after seven days without one', () => {
    expect(value(reviewDue(review))).toBe(true);
    expect(value(reviewDue({ ...review, lastReviewMs: NOW - 7 * DAY + 1 }))).toBe(false);
    expect(value(reviewDue({ ...review, lastReviewMs: NOW - 7 * DAY }))).toBe(true);
    expect(value(reviewDue({ ...review, maintenanceDue: false }))).toBe(false);
  });

  test('AC-19 a raised review flag makes a review due outside the maintenance slot', () => {
    expect(value(reviewDue({ ...review, flagged: true, maintenanceDue: false, lastReviewMs: NOW - 1 }))).toBe(true);
  });

  test('AC-19 a store with no reviewable item never makes a review due', () => {
    expect(value(reviewDue({ ...review, reviewable: 0, flagged: true }))).toBe(false);
  });

  const counts = (decision: number, pitfall: number, lesson: number): ItemCounts =>
    ({ active: { decision, pitfall, lesson }, candidates: 0 });

  test('AC-19 the threshold is 25 of 30 active items or 8 of 10 of one type', () => {
    expect(reviewThresholdReached(counts(7, 7, 7))).toBe(false);
    expect(reviewThresholdReached(counts(8, 0, 0))).toBe(true);
    expect(reviewThresholdReached(counts(0, 0, 8))).toBe(true);
    expect(reviewThresholdReached(counts(10, 10, 5))).toBe(true);
    expect(reviewThresholdReached({ active: { decision: 7, pitfall: 7, lesson: 7 }, candidates: 50 })).toBe(false);
  });

  test('AC-19 the review flag rises only when the counts cross the threshold, not while they stay above it', () => {
    expect(crossedReviewThreshold(counts(7, 0, 0), counts(8, 0, 0))).toBe(true);
    expect(crossedReviewThreshold(counts(7, 7, 7), counts(8, 7, 7))).toBe(true);
    expect(crossedReviewThreshold(counts(8, 0, 0), counts(9, 0, 0))).toBe(false);
    expect(crossedReviewThreshold(counts(7, 7, 7), counts(7, 7, 7))).toBe(false);
  });
});

describe('read budget and cursors', () => {
  // TP-67 (pure rule)
  test('TP-67 a run reads at most five header pages and 20 event pages', () => {
    expect(MAX_HEADER_PAGES).toBe(5);
    expect(MAX_EVENT_READS).toBe(20);
    expect(canReadHeaderPage({ headerPages: 4, scanReads: 0, deliveryReads: 0 })).toBe(true);
    expect(canReadHeaderPage({ headerPages: 5, scanReads: 0, deliveryReads: 0 })).toBe(false);
    expect(canDeliver({ headerPages: 0, scanReads: 10, deliveryReads: 9 })).toBe(true);
    expect(canDeliver({ headerPages: 0, scanReads: 10, deliveryReads: 10 })).toBe(false);
  });

  // TP-63 (pure rule), TP-65 (pure rule)
  test('TP-65 scan reads stop before the calls that are reserved for delivery', () => {
    expect(MAX_SCAN_READS + DELIVERY_RESERVE_READS).toBe(MAX_EVENT_READS);
    expect(canScan({ headerPages: 0, scanReads: MAX_SCAN_READS - 1, deliveryReads: 0 })).toBe(true);
    expect(canScan({ headerPages: 0, scanReads: MAX_SCAN_READS, deliveryReads: 0 })).toBe(false);
    expect(canDeliver({ headerPages: 0, scanReads: MAX_SCAN_READS, deliveryReads: 0 })).toBe(true);
  });

  const start: SessionCursor = { scanSeq: 0, deliverSeq: 0, userEvents: 0 };
  const event = (seq: number, kind: 'user' | 'assistant' | 'summary' = 'assistant', agent: ArchiveEvent['agent'] = 'main') =>
    ({ seq, kind, agent });
  const page = (events: ScanPage['events'], endSeq: number | null = null): ScanPage =>
    ({ events, lastSeq: events.at(-1)?.seq ?? 0, endSeq });

  // TP-64 (pure rule)
  test('TP-64 assistant-only pages move the scan position and count no user event', () => {
    const first = value(advanceScan(start, page([event(1), event(2), event(3)])));
    expect(first).toEqual({ scanSeq: 3, deliverSeq: 0, userEvents: 0 });
    const second = value(advanceScan(first, page([event(4), event(5, 'user'), event(6, 'user', SUB_AGENT)])));
    expect(second).toEqual({ scanSeq: 6, deliverSeq: 0, userEvents: 1 });
  });

  test('TP-66 a page that reaches the end of the session moves the scan past events that are never eligible', () => {
    const cursor = { scanSeq: 4, deliverSeq: 0, userEvents: 2 };
    expect(value(advanceScan(cursor, page([event(5, 'user')], 9)))).toEqual({ scanSeq: 9, deliverSeq: 0, userEvents: 3 });
    expect(value(advanceScan(cursor, { events: [], lastSeq: 4, endSeq: 9 }))).toEqual({ scanSeq: 9, deliverSeq: 0, userEvents: 2 });
    expect(value(advanceScan(cursor, { events: [], lastSeq: 4, endSeq: null }))).toEqual(cursor);
  });

  test('a scan never moves back and refuses events that are not new and ordered', () => {
    const cursor = { scanSeq: 4, deliverSeq: 0, userEvents: 0 };
    expect(advanceScan(cursor, { events: [], lastSeq: 3, endSeq: null })).toMatchObject({ ok: false, error: { code: 'CURATION_CURSOR' } });
    expect(advanceScan(cursor, page([event(4)]))).toMatchObject({ ok: false, error: { code: 'CURATION_CURSOR' } });
    expect(advanceScan(cursor, page([event(6), event(5)]))).toMatchObject({ ok: false, error: { code: 'CURATION_CURSOR' } });
    expect(advanceScan(cursor, { events: [event(5)], lastSeq: 8, endSeq: null })).toMatchObject({ ok: false, error: { code: 'CURATION_SCHEMA' } });
    const huge = Array.from({ length: 1_001 }, (_, index) => event(index + 5));
    expect(advanceScan(cursor, page(huge))).toMatchObject({ ok: false, error: { code: 'CURATION_LIMIT' } });
  });

  // TP-62 (pure rule)
  test('TP-62 delivery moves the delivery position and leaves the user events that were not delivered', () => {
    const scanned = { scanSeq: 20, deliverSeq: 0, userEvents: 6 };
    expect(value(advanceDelivery(scanned, { toSeq: 12, userEvents: 2 }))).toEqual({ scanSeq: 20, deliverSeq: 12, userEvents: 4 });
    expect(value(advanceDelivery(scanned, { toSeq: 20, userEvents: 6 }))).toEqual({ scanSeq: 20, deliverSeq: 20, userEvents: 0 });
  });

  test('delivery past the scan position moves the scan with it and leaves no counted user event', () => {
    const scanned = { scanSeq: 10, deliverSeq: 4, userEvents: 3 };
    expect(value(advanceDelivery(scanned, { toSeq: 15, userEvents: 5 }))).toEqual({ scanSeq: 15, deliverSeq: 15, userEvents: 0 });
  });

  test('delivery never moves back', () => {
    expect(advanceDelivery({ scanSeq: 9, deliverSeq: 9, userEvents: 0 }, { toSeq: 8, userEvents: 0 }))
      .toMatchObject({ ok: false, error: { code: 'CURATION_CURSOR' } });
  });

  test('counts the eligible user events of all sessions', () => {
    expect(value(countEligible([{ userEvents: 2 }, { userEvents: 0 }, { userEvents: 4 }]))).toBe(6);
    expect(countEligible([{ userEvents: -1 }])).toMatchObject({ ok: false, error: { code: 'CURATION_SCHEMA' } });
  });

  // TP-66 (pure rule)
  test('TP-66 the project cursor passes only complete headers, in cursor order', () => {
    const header = (captureSeq: number, eventCount: number, deliverSeq: number) => ({ captureSeq, eventCount, deliverSeq });
    expect(value(projectCursor(3, [header(5, 4, 4), header(7, 9, 9), header(9, 2, 2)]))).toBe(9);
    expect(value(projectCursor(3, [header(9, 2, 2), header(5, 4, 3), header(7, 9, 9)]))).toBe(3);
    expect(value(projectCursor(3, [header(5, 4, 4), header(7, 9, 8), header(9, 2, 2)]))).toBe(5);
    expect(value(projectCursor(8, [header(5, 4, 0)]))).toBe(8);
    expect(value(projectCursor(3, []))).toBe(3);
  });

  test('the project cursor refuses more headers than the store reads', () => {
    const many = Array.from({ length: 5_001 }, (_, index) => ({ captureSeq: index + 1, eventCount: 1, deliverSeq: 1 }));
    expect(projectCursor(0, many)).toMatchObject({ ok: false, error: { code: 'CURATION_LIMIT' } });
  });
});
