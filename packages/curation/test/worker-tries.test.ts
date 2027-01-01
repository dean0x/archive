import { expect, it } from 'vitest';
import { closeStore, openStore } from '../src/shell/db.js';
import { commitPlan } from '../src/shell/store.js';
import { WATCHDOG_MS } from '../src/shell/worker.js';
import { put } from './fixtures/curation-store.js';
import { useHomeTrap } from './fixtures/env.js';
import { agentId, sessionId } from './fixtures/real-archive.js';
import { HOUR, LIMIT, MINUTE, createRig, fail, failArchive, good, hang, installFakeModel } from './fixtures/worker-rig.js';
import type { Rig } from './fixtures/worker-rig.js';

useHomeTrap();

const attempts = (rig: Rig) => rig.raw(db => db.prepare('SELECT mode, key, count FROM attempts').all());

it.each([
  ['bad answers', ['CURATION_SCHEMA', 'CURATION_SCHEMA', 'CURATION_SCHEMA']],
  ['timeouts', ['CURATION_TIMEOUT', 'CURATION_TIMEOUT', 'CURATION_TIMEOUT']],
  ['program errors', ['IO_ERROR', 'IO_ERROR', 'IO_ERROR']],
  ['different faults', ['CURATION_SCHEMA', 'CURATION_TIMEOUT', 'IO_ERROR']],
] as const)('parks after three paid tries with %s', async (_, codes) => {
  const rig = createRig();
  rig.seed(1, 6);
  rig.script(...codes.map(code => code === 'IO_ERROR' ? failArchive(code) : fail(code)));
  for (const [index, code] of codes.entries()) {
    const third = index === 2;
    const backoff = index === 0 ? HOUR : 6 * HOUR;
    expect(await rig.go()).toMatchObject({ status: 'failed', reason: code, parked: third });
    expect(attempts(rig)).toMatchObject([{ mode: 'extract', count: index + 1 }]);
    expect(rig.snapshot().budgets.backoffUntilMs).toBe(third ? 0 : rig.time.now + backoff);
    rig.advance(third ? 31 * MINUTE : backoff);
  }
  await rig.go();
  expect(rig.requests).toHaveLength(3);
  expect(rig.raw(db => db.prepare('SELECT count(*) AS n FROM parked_batches').get())).toEqual({ n: 1 });
});

it('parks without calling after three workers end between charge and answer', async () => {
  const rig = createRig();
  rig.seed(1, 6);
  for (const count of [1, 2, 3]) {
    rig.script(hang().behaviour);
    const pending = rig.go();
    expect(attempts(rig)).toMatchObject([{ mode: 'extract', count }]);
    rig.timers.fire(WATCHDOG_MS);
    expect(await pending).toMatchObject({ status: 'watchdog' });
    rig.advance(HOUR);
  }
  expect(await rig.go()).toMatchObject({ parked: true });
  expect(rig.requests).toHaveLength(3);
});

it.each([
  ['sign-out-envelope', 'CURATION_SIGNED_OUT', { input_tokens: 3, output_tokens: 2 }],
  ['usage-limit-envelope', 'CURATION_USAGE_LIMIT', { input_tokens: 0, output_tokens: 2 }],
  ['usage-limit-envelope', 'CURATION_USAGE_LIMIT', { output_tokens: 0 }],
] as const)('keeps the paid try for %s with %j and %j', async (mode, reason, usage) => {
  const rig = createRig();
  rig.seed(1, 6);
  const { curator } = installFakeModel(rig, { mode, usage });
  for (const count of [1, 2, 3]) {
    expect(await rig.go({ curator })).toMatchObject({ reason, parked: count === 3 });
    expect(attempts(rig)).toMatchObject([{ mode: 'extract', count }]);
    rig.advance(6 * HOUR);
  }
});

it.each(['CURATION_USAGE_LIMIT', 'CURATION_SIGNED_OUT'] as const)('does not charge a try for %s', async code => {
  const rig = createRig();
  rig.seed(1, 6);
  rig.script(fail(code), fail(code), fail(code), fail(code));
  for (const _ of [1, 2, 3, 4]) {
    expect(await rig.go()).toMatchObject({ reason: code, parked: false });
    expect(attempts(rig)).toEqual([]);
    rig.advance(24 * HOUR);
  }
  expect(rig.requests).toHaveLength(4);
});

it.each([undefined, { input_tokens: 0, output_tokens: 0 }])('restores side runs but keeps the slot for a free usage limit (%j)', async usage => {
  const rig = createRig();
  rig.seed(1, 6);
  rig.raw(db => db.exec('UPDATE budgets SET side_runs = 2'));
  const { curator } = installFakeModel(rig, { mode: 'usage-limit-envelope', usage });

  expect(await rig.go({ curator })).toMatchObject({ reason: 'CURATION_USAGE_LIMIT', parked: false });
  expect(attempts(rig)).toEqual([]);
  expect(rig.snapshot().budgets.sideRuns).toBe(2);
  expect(rig.raw(db => db.prepare('SELECT state FROM slots').all())).toEqual([{ state: 'used' }]);
});

it.each(['sign-out', 'no start'] as const)('returns the try for %s after the store becomes writable', async fault => {
  const rig = createRig({ recordUsage: false });
  const source = agentId(1);
  const at = new Date(rig.time.now - 13 * HOUR).toISOString();
  rig.writer.capture(source, [{ kind: 'system', text: 'Keep the box small.', at }]);
  rig.writer.side(source, { prompts: [[1, 1, 'later']] });
  const reason = fault === 'sign-out' ? 'CURATION_SIGNED_OUT' : 'IO_ERROR';
  rig.script(request => rig.raw(db => {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (fault === 'sign-out') return fail('CURATION_SIGNED_OUT')(request);
      request.refund?.();
      return failArchive('IO_ERROR')(request);
    } finally {
      db.exec('ROLLBACK');
    }
  }));

  expect(await rig.go({ busyMs: 20 })).toMatchObject({ status: 'failed', reason, parked: false });
  expect(rig.requests).toHaveLength(1);
  expect(attempts(rig)).toEqual([]);
  expect(rig.raw(db => db.prepare('SELECT state FROM slots').all())).toEqual([{ state: 'freed' }]);
  expect(rig.snapshot([source]).sessions).toMatchObject([{ deliverSeq: 0 }]);
});

it('clears a paid try when the same work succeeds', async () => {
  const rig = createRig();
  rig.seed(1, 6);
  rig.script(fail('CURATION_TIMEOUT'));
  await rig.go();
  expect(attempts(rig)).toMatchObject([{ mode: 'extract', count: 1 }]);
  rig.advance(HOUR);
  expect(await rig.go()).toMatchObject({ status: 'committed' });
  expect(attempts(rig)).toEqual([]);
});

function addDueReview(rig: Rig): void {
  const store = good(openStore(rig.project.project, { deadline: LIMIT }));
  try {
    good(commitPlan(store, {
      nowMs: rig.time.now, guard: { generation: 1 }, budget: { reviewDue: true },
      items: [put('reviewed', 'lesson', 'Review this rule.')],
    }, LIMIT));
  } finally {
    closeStore(store);
  }
}

it('ends a review part after three paid faults', async () => {
  const rig = createRig();
  rig.writer.capture(sessionId(1), [{ kind: 'user', text: 'A recent rule.', at: new Date(rig.time.now).toISOString() }]);
  addDueReview(rig);
  rig.script(fail('CURATION_SCHEMA'), fail('CURATION_TIMEOUT'), failArchive('IO_ERROR'));
  for (const [index, wait] of [HOUR, 6 * HOUR, 31 * MINUTE].entries()) {
    const lastTry = index === 2;
    expect(await rig.go()).toMatchObject({ parked: lastTry });
    expect(attempts(rig)).toMatchObject(lastTry ? [] : [{ mode: 'review', count: index + 1 }]);
    rig.advance(wait);
  }
  expect(rig.snapshot().budgets).toMatchObject({ reviewDue: false, lastReviewMs: rig.time.now - 31 * MINUTE });
  await rig.go();
  expect(rig.requests.map(({ batch }) => batch.mode)).toEqual(['review', 'review', 'review']);
});

it('runs a due extract first after two paid reviews', async () => {
  const rig = createRig();
  rig.seed(1, 1);
  addDueReview(rig);
  for (const count of [1, 2]) {
    await rig.go();
    expect(rig.snapshot().budgets.sideRuns).toBe(count);
    rig.advance(31 * MINUTE);
    rig.raw(db => db.exec('UPDATE budgets SET review_due = 1 WHERE id = 1'));
  }
  await rig.go();
  expect(rig.requests.map(({ batch }) => batch.mode)).toEqual(['review', 'review', 'extract']);
  expect(rig.snapshot().budgets).toMatchObject({ sideRuns: 0, reviewDue: true });
});

it('refunds a charge when the program does not start', async () => {
  const rig = createRig({ recordUsage: false });
  rig.seed(1, 1);
  rig.script(request => {
    request.refund?.();
    return failArchive('IO_ERROR')(request);
  });
  expect(await rig.go()).toMatchObject({ reason: 'IO_ERROR', parked: false });
  expect(attempts(rig)).toEqual([]);
  expect(rig.snapshot().budgets.failureKey).toBeNull();
  expect(rig.raw(db => db.prepare('SELECT state FROM slots').all())).toEqual([{ state: 'freed' }]);
});

it.each(['exact', 'estimated'] as const)('parks only the charged range after a crash with a new %s date', async date => {
  const rig = createRig();
  const session = date === 'exact' ? sessionId(1) : agentId(1);
  const prompts = Array.from({ length: 6 }, (_, index) => [index + 1, 1, 'later'] as const);
  rig.writer.capture(session, prompts.map(() => 'Remember the first rule.'));
  if (date === 'estimated') rig.writer.side(session, { prompts });
  for (const count of [1, 2, 3]) {
    rig.script(hang().behaviour);
    const pending = rig.go();
    expect(attempts(rig)).toMatchObject([{ count }]);
    rig.timers.fire(WATCHDOG_MS);
    expect(await pending).toMatchObject({ status: 'watchdog' });
    rig.advance(HOUR);
  }
  rig.writer.capture(session, ['Remember the new rule.']);
  if (date === 'estimated') rig.writer.side(session, { prompts: [...prompts, [7, 1, 'later']], estimated: [[7, 7]] });

  expect(await rig.go()).toMatchObject({ reason: 'CURATION_TRIES_SPENT', parked: true });
  expect(rig.raw(db => db.prepare('SELECT from_seq, to_seq FROM parked_batches').all())).toEqual([{ from_seq: 1, to_seq: 6 }]);
  if (date === 'estimated') {
    rig.advance(HOUR);
    const firstLook = rig.time.now;
    expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'waiting-text' });
    expect(rig.snapshot([session]).sessions).toMatchObject([{ deliverSeq: 6, oldestMs: firstLook }]);
    const stampWindow = 31 * MINUTE;
    rig.advance(12 * HOUR - stampWindow);
    expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'waiting-text' });
    expect(rig.snapshot([session]).sessions).toMatchObject([{ deliverSeq: 6, oldestMs: firstLook }]);
    rig.advance(stampWindow);
  } else {
    rig.advance(13 * HOUR);
  }
  expect(await rig.go()).toMatchObject({ status: 'committed' });
  expect(rig.requests.slice(3).map(request => [...request.batch.batch.keys()])).toEqual([[`${session}#7`]]);
});

it('parks only the parts of saved ranges that no pack passed', async () => {
  const rig = createRig();
  const [first, passed, partial] = [sessionId(1), sessionId(2), sessionId(3)];
  const at = new Date(rig.time.now).toISOString();
  rig.writer.capture(first, [{ kind: 'user', text: 'Remember the first rule.', at }]);
  rig.writer.capture(passed, [{ kind: 'user', text: 'Remember the second rule.', at }]);
  rig.writer.capture(partial, Array.from({ length: 34 }, (_, index) => index === 5 || index === 22
    ? { kind: 'assistant', text: 'I will use this rule.', at }
    : { kind: 'user', text: 'Keep this rule. '.repeat(65), at }));

  for (const count of [1, 2, 3]) {
    rig.script(hang().behaviour);
    const pending = rig.go();
    expect(attempts(rig)).toEqual([{ mode: 'extract', key: `${first}#1`, count }]);
    rig.timers.fire(WATCHDOG_MS);
    expect(await pending).toMatchObject({ status: 'watchdog' });
    rig.advance(HOUR);
  }
  expect(rig.requests[2]?.batch.batch.has(`${partial}#34`)).toBe(true);

  const newAt = new Date(rig.time.now).toISOString();
  rig.writer.capture(first, [{ kind: 'user', text: 'Remember a new rule.', at: newAt }]);
  expect(await rig.go({ limits: { eventPage: 1 } })).toMatchObject({ status: 'committed' });
  expect(rig.requests[3]?.batch.batch.keys().next().value).toBe(`${passed}#1`);
  const passedTo = 18;
  expect(rig.snapshot([passed, partial]).sessions).toMatchObject([
    { sessionId: passed, deliverSeq: 1, userEvents: 0 },
    { sessionId: partial, deliverSeq: passedTo, userEvents: 15 },
  ]);

  rig.advance(HOUR);
  rig.writer.capture(partial, [{ kind: 'user', text: 'Remember one more rule.', at: newAt }]);
  expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'waiting-text' });
  rig.advance(8 * HOUR);
  expect(await rig.go()).toMatchObject({ reason: 'CURATION_TRIES_SPENT', parked: true });
  expect(attempts(rig)).toEqual([]);
  expect(rig.requests).toHaveLength(4);
  expect(rig.raw(db => db.prepare('SELECT session_id, from_seq, to_seq FROM parked_batches ORDER BY session_id').all())).toEqual([
    { session_id: first, from_seq: 1, to_seq: 1 },
    { session_id: partial, from_seq: passedTo + 1, to_seq: 34 },
  ]);
  expect(rig.snapshot([first, partial]).sessions).toMatchObject([
    { sessionId: first, deliverSeq: 1, userEvents: 1 },
    { sessionId: partial, deliverSeq: 34, userEvents: 1 },
  ]);
  const stampWindow = 31 * MINUTE;
  rig.advance(3 * HOUR - stampWindow);
  expect(await rig.go()).toMatchObject({ status: 'idle', reason: 'waiting-text' });
  rig.advance(stampWindow);
  expect(await rig.go()).toMatchObject({ status: 'committed' });
  expect(rig.requests.slice(4).map(request => [...request.batch.batch.keys()])).toEqual([[`${first}#2`, `${partial}#35`]]);
});
