import { err } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { expect, it, vi } from 'vitest';
import { copyGroups } from '../src/lookup.js';

vi.mock('../src/agents/copies.js', () => {
  throw new Error('the module does not load');
});

it('gives a result, not a throw, when the copy rules do not load', async () => {
  // The load fails before anything reads the project.
  await expect(copyGroups({} as ProjectRef, [])).resolves.toEqual(err('INTERNAL'));
});
