import { checkActiveProject } from '@internal/archive';
import { NAMES, err } from '@internal/contract';
import { expect, it } from 'vitest';
import { registration } from '../../../tests/consumer-fixture/consumer.js';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { registry } from '../src/registry.js';
import type { Registration } from '../src/registry.js';

it('registers the archive first with its capture handler and without participants', () => {
  expect(registry[0]).toMatchObject({
    name: NAMES.archiveDir, handlers: [expect.any(Function)], install: expect.any(Function),
    uninstall: expect.any(Function), doctor: expect.any(Function),
  });
  expect(registry[0]).not.toHaveProperty('forget');
  expect(registry[0]).not.toHaveProperty('purge');
});

it('accepts a consumer with both participant slots', () => {
  const entry: Registration = registration;
  expect(entry.forget?.match).toBeTypeOf('function');
  expect(entry.purge?.purge).toBeTypeOf('function');
});

it('reports failure for lifecycle actions that are not yet available', () => {
  const project = unwrap(checkActiveProject(initializedRoot()));
  const entry = registry[0];
  expect([entry?.install(project), entry?.uninstall(project), entry?.doctor(project)]).toEqual([
    err('INTERNAL'), err('INTERNAL'), err('INTERNAL'),
  ]);
});
