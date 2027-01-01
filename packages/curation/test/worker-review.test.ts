import { expect, it } from 'vitest';
import { acceptCommand } from '../src/shell/commands.js';
import { closeStore, openStore } from '../src/shell/db.js';
import { commitPlan } from '../src/shell/store.js';
import type { CommitPlan, ItemWrite } from '../src/shell/store.js';
import { itemId, put } from './fixtures/curation-store.js';
import { useHomeTrap } from './fixtures/env.js';
import { DAY, LIMIT, MINUTE, createRig, good } from './fixtures/worker-rig.js';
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
