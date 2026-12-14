import { ok } from '@internal/contract';
import { expect, it } from 'vitest';
import { CAPTURE_HOLD_MS, Deadline, MAINTENANCE_HOLD_MS } from '../src/deadline.js';

it.each([CAPTURE_HOLD_MS, MAINTENANCE_HOLD_MS])('expires at a hold of %d ms', ms => {
  let now = 500;
  const started = Deadline.start(ms, () => now);
  expect(started.ok).toBe(true);
  if (!started.ok) return;
  now += ms - 1;
  expect(started.value.expired()).toEqual(ok(false));
  now += 1;
  expect(started.value.expired()).toEqual(ok(true));
});

it('fails closed for invalid durations and clocks', () => {
  expect(Deadline.start(-1)).toMatchObject({ error: { code: 'BAD_INPUT' } });
  expect(Deadline.start(1, () => NaN)).toMatchObject({ error: { code: 'IO_ERROR' } });
  let now = 1;
  const started = Deadline.start(1, () => now);
  if (!started.ok) return;
  now = 0;
  expect(started.value.expired()).toMatchObject({ error: { code: 'IO_ERROR' } });
});
