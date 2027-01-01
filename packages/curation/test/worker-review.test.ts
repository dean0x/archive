import { expect, it } from 'vitest';
import { formatStatus } from '../src/core/report.js';
import { acceptCommand, statusCommand } from '../src/shell/commands.js';
import type { ItemId } from '../src/core/schema.js';
import { closeStore, openStore } from '../src/shell/db.js';
import { archive, noStages } from '../src/shell/ports.js';
import { purgeItems } from '../src/shell/purge-tx.js';
import { commitPlan } from '../src/shell/store.js';
import type { CommitPlan, ItemWrite } from '../src/shell/store.js';
import { WATCHDOG_MS } from '../src/shell/worker.js';
import { itemId, put, ruleItem } from './fixtures/curation-store.js';
import { sessionId } from './fixtures/real-archive.js';
import { useHomeTrap } from './fixtures/env.js';
import { DAY, LIMIT, HOUR, MINUTE, answer, cite, createRig, good, hang } from './fixtures/worker-rig.js';
import type { Rig } from './fixtures/worker-rig.js';

useHomeTrap();

const pace = 30 * MINUTE;

function write(rig: Rig, items: readonly ItemWrite[], budget?: CommitPlan['budget']): void {
  const store = good(openStore(rig.project.project, { deadline: LIMIT }));
  try {
    good(commitPlan(store, { nowMs: rig.time.now, guard: { generation: 1 }, items,
      ...(budget === undefined ? {} : { budget }) }, LIMIT));
  } finally {
    closeStore(store);
  }
}

function purge(rig: Rig, id: ItemId): void {
  const store = good(openStore(rig.project.project, { deadline: LIMIT }));
  try {
    good(purgeItems(store, { archive, stages: noStages, now: () => rig.time.now, busyMs: 2_000 }, [id]));
  } finally {
    closeStore(store);
  }
}

const requestModes = (rig: Rig) => rig.requests.map(({ batch }) => batch.mode);

it('reviews seven days after activation even when maintenance is not due', async () => {
  const rig = createRig();
  rig.seed(1, 1);
  write(rig, [put('box', 'lesson', 'Use a small box.')]);
  const start = rig.time.now;
  rig.advance(7 * DAY - pace);
  write(rig, [], { maintenanceMs: rig.time.now });
  await rig.go();
  expect(requestModes(rig)).not.toContain('review');

  rig.advance(pace);
  expect(await rig.go()).toMatchObject({ mode: 'review', status: 'committed' });
  expect(rig.snapshot().budgets).toMatchObject({ reviewClockMs: start, lastReviewMs: rig.time.now, reviewNew: 0 });
});

it('reviews with five accepted notes, but not with four', async () => {
  const rig = createRig();
  rig.seed(1, 1);
  write(rig, Array.from({ length: 5 }, (_, n) => put(`box-${n}`, 'lesson', `Use box ${n}.`, {
    state: 'candidate', activeSinceMs: null,
  })));
  const accept = (n: number) => good(acceptCommand.run(rig.project.project, { itemId: itemId(`box-${n}`) }, { now: () => rig.time.now }));
  for (const n of [0, 1, 2, 3]) accept(n);
  await rig.go();
  expect(requestModes(rig)).not.toContain('review');

  rig.advance(pace);
  accept(4);
  expect(await rig.go()).toMatchObject({ mode: 'review', status: 'committed' });
  expect(rig.snapshot().budgets).toMatchObject({ lastReviewMs: rig.time.now, reviewNew: 0 });
});

const manyNotes = (pinned = false): readonly ItemWrite[] =>
  (['decision', 'lesson', 'pitfall', 'wish'] as const).flatMap((type, kind) =>
    Array.from({ length: 10 }, (_, n) => {
      const slug = `${type}-${n}-${'a'.repeat(45)}`;
      const item = ruleItem(slug, type, `Use ${'small boxes '.repeat(8)}.`, { pinned: pinned && kind === 0 && n === 0 });
      return { kind: 'put', item: { ...item, fields: { ...item.fields, title: `Box ${'a'.repeat(70)}` } },
        evidence: [cite(sessionId(1), 1), cite(sessionId(1), 2)] };
    }));

const reviewIds = (rig: Rig): string[][] => rig.requests.filter(({ batch }) => batch.mode === 'review')
  .map(({ batch }) => [...batch.sentItemIds]);

it('resumes an unfinished round without the deleted note or the note added later', async () => {
  const rig = createRig();
  rig.seed(1, 2);
  write(rig, manyNotes(true));
  const before = rig.snapshot().items.filter(item => !item.pinned).map(item => item.id);
  rig.script(answer(({ batch }) => [{ kind: 'patch', itemId: before.find(id => batch.sentItemIds.has(id))!,
    citations: [cite(sessionId(1), 1)], fields: { line: 'Use a flat box.' } }]));

  expect(await rig.go()).toMatchObject({ mode: 'review', status: 'committed' });
  expect(rig.snapshot().budgets).toMatchObject({ lastReviewMs: null, reviewNew: 40 });
  expect(formatStatus(good(statusCommand.run(rig.project.project, {}, { now: () => rig.time.now })))).toContain(
    'Next review: a review is in progress.',
  );
  const removed = before.find(id => id.startsWith('wish-') && !reviewIds(rig)[0]?.includes(id))!;
  purge(rig, removed);
  write(rig, [put('later', 'wish', 'Use a short box.')]);

  for (const _ of [1, 2, 3]) {
    rig.advance(pace);
    await rig.go();
    if (rig.snapshot().budgets.lastReviewMs !== null) break;
  }

  expect(reviewIds(rig).flat().sort()).toEqual(before.filter(id => id !== removed).sort());
  expect(rig.snapshot().budgets).toMatchObject({ lastReviewMs: rig.time.now, reviewNew: 0 });
  const proposal = rig.snapshot().items.find(item => item.fields.line === 'Use a flat box.');
  expect(proposal).toBeDefined();
  const status = good(statusCommand.run(rig.project.project, {}, { now: () => rig.time.now }));
  expect(status).toMatchObject({ review: { changedItems: { total: 1, ids: [proposal?.id] } } });
});

it('does not pay a fourth try for a part after crashes and deletion of its first note', async () => {
  const rig = createRig();
  rig.writer.capture(sessionId(1), ['Use a small box.', 'Store it on the top shelf.'].map(text => ({
    kind: 'user' as const, text, at: new Date(rig.time.now).toISOString(),
  })));
  write(rig, manyNotes());
  const notes = rig.snapshot().items;
  for (const _ of [1, 2, 3]) {
    const child = hang();
    rig.script(child.behaviour);
    const running = rig.go();
    expect(child.started()).toBe(true);
    rig.timers.fire(WATCHDOG_MS);
    expect(await running).toMatchObject({ status: 'watchdog' });
    rig.advance(HOUR);
  }
  const firstIds = reviewIds(rig)[0] ?? [];
  const first = notes.find(item => item.id === firstIds[0])!;
  purge(rig, first.id);

  expect(await rig.go()).toMatchObject({ parked: true });
  expect(reviewIds(rig)).toEqual([firstIds, firstIds, firstIds]);
  expect(rig.snapshot().budgets.lastReviewMs).toBeNull();
  rig.advance(pace);
  expect(await rig.go()).toMatchObject({ mode: 'review', status: 'committed' });
  expect(reviewIds(rig)[3]?.sort()).toEqual(notes.map(item => item.id).filter(id => !firstIds.includes(id)).sort());
  expect(rig.snapshot().budgets.lastReviewMs).toBe(rig.time.now);
});

it('status gives the next review date or why it has no date', () => {
  const rig = createRig();
  const status = () => formatStatus(good(statusCommand.run(rig.project.project, {}, { now: () => rig.time.now })));
  expect(status()).toContain('Next review: no active notes.');

  write(rig, [put('pinned', 'lesson', 'Keep this box.', { pinned: true })]);
  expect(status()).toContain('Next review: all active notes are pinned.');

  write(rig, [put('reviewable', 'lesson', 'Use a small box.')]);
  expect(status()).toContain('Next review: 21 November 2023 (UTC).');

  rig.advance(7 * DAY);
  expect(status()).toContain('Next review: due now.');
});

it('starts a fresh clock on activation in an old empty store', async () => {
  const rig = createRig({ format1: true });
  rig.raw(db => db.prepare('UPDATE budgets SET maintenance_ms = ?, last_review_ms = ?')
    .run(rig.time.now - 30 * DAY, rig.time.now - 30 * DAY));
  rig.seed(1, 1);
  await rig.go();
  expect(rig.snapshot().budgets.reviewClockMs).toBeNull();

  rig.advance(pace);
  write(rig, [put('first', 'lesson', 'Use a small box.')]);
  await rig.go();
  expect(rig.snapshot().budgets.reviewClockMs).toBe(rig.time.now);
  expect(requestModes(rig)).not.toContain('review');
});

it('reviews once at eight active notes and not on later runs at the same count', async () => {
  const rig = createRig();
  rig.seed(1, 1);
  write(rig, Array.from({ length: 7 }, (_, n) => put(`box-${n}`, 'lesson', `Use box ${n}.`)), { reviewNew: 0 });
  write(rig, [put('eighth', 'lesson', 'Use box eight.')]);
  expect(await rig.go()).toMatchObject({ status: 'committed', mode: 'review' });
  const lastReview = rig.time.now;

  for (const _ of [1, 2, 3, 4, 5]) {
    rig.advance(pace);
    await rig.go();
  }

  expect(rig.snapshot().budgets.lastReviewMs).toBe(lastReview);
  expect(requestModes(rig).filter(mode => mode === 'review')).toHaveLength(1);
});
