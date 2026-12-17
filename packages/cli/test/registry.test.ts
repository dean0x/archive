import { checkActiveProject } from '@internal/archive';
import { NAMES, err, ok } from '@internal/contract';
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

it('registers the lifecycle actions of the archive, which refuse a project that was not checked', async () => {
  const project = unwrap(checkActiveProject(initializedRoot()));
  const entry = registry[0];
  expect(entry?.install(project)).toEqual(ok(undefined));
  expect(entry?.uninstall(project)).toEqual(ok(undefined));
  expect(await entry?.doctor(project)).toMatchObject({ ok: true, value: { lock: 'free' } });
  const unchecked = { ...project };
  expect([entry?.install(unchecked), entry?.uninstall(unchecked), await entry?.doctor(unchecked)]).toEqual([
    err('NOT_ACTIVE'), err('NOT_ACTIVE'), err('NOT_ACTIVE'),
  ]);
});
