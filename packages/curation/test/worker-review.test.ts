import { expect, it } from 'vitest';
import { acceptCommand } from '../src/shell/commands.js';
import { closeStore, openStore } from '../src/shell/db.js';
import { archive, noStages } from '../src/shell/ports.js';
import { purgeItems } from '../src/shell/purge-tx.js';
import { commitPlan } from '../src/shell/store.js';
import type { CommitPlan, ItemWrite } from '../src/shell/store.js';
import { itemId, put, ruleItem } from './fixtures/curation-store.js';
import { sessionId } from './fixtures/real-archive.js';
import { useHomeTrap } from './fixtures/env.js';
import { DAY, LIMIT, MINUTE, cite, createRig, good } from './fixtures/worker-rig.js';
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

  expect(await rig.go()).toMatchObject({ mode: 'review', status: 'committed' });
  expect(rig.snapshot().budgets).toMatchObject({ lastReviewMs: null, reviewNew: 40 });
  const removed = before.find(id => id.startsWith('wish-') && !reviewIds(rig)[0]?.includes(id))!;
  const store = good(openStore(rig.project.project, { deadline: LIMIT }));
  try {
    good(purgeItems(store, { archive, stages: noStages, now: () => rig.time.now, busyMs: 2_000 }, [removed]));
  } finally {
    closeStore(store);
  }
  write(rig, [put('later', 'wish', 'Use a short box.')]);

  for (const _ of [1, 2, 3]) {
    rig.advance(pace);
    await rig.go();
    if (rig.snapshot().budgets.lastReviewMs !== null) break;
  }

  expect(reviewIds(rig).flat().sort()).toEqual(before.filter(id => id !== removed).sort());
  expect(rig.snapshot().budgets).toMatchObject({ lastReviewMs: rig.time.now, reviewNew: 0 });
});
