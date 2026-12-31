import { err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Each test loads the doors again, with stand-ins for the modules that load SQLite. A stand-in emits what Node emits.

const NOTICE = 'SQLite is an experimental feature and might change at any time';
const OTHER = 'An invented warning of another part.';
const PROJECT = {} as ProjectRef;
const STAND_INS = ['../src/install/service.js', '../src/install/doctor.js', '../src/recall/engine.js', '../src/maintenance.js'];

const real = process.emitWarning;
let seen: string[] = [];
const record = ((warning: string | Error) => { seen.push(String(warning)); }) as typeof process.emitWarning;

beforeEach(() => {
  vi.resetModules();
  seen = [];
  process.emitWarning = record;
});
afterEach(() => {
  process.emitWarning = real;
  for (const path of STAND_INS) vi.doUnmock(path);
});

const notice = (): void => process.emitWarning(NOTICE, 'ExperimentalWarning');
function bothWarnings(): void {
  notice();
  process.emitWarning(OTHER, 'ExperimentalWarning');
}

function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
}

/** A stand-in that loads when the test opens its gate, and emits the notice then. */
function heldStandIn(path: string, parts: Record<string, unknown>): () => void {
  const held = gate();
  vi.doMock(path, async () => {
    await held.opened;
    notice();
    return parts;
  });
  return held.open;
}

const DOORS = [
  {
    door: 'loadLifecycle', path: '../src/install/service.js', parts: { lifecycle: {} },
    run: async () => (await import('../src/install/launch.js')).loadLifecycle(),
  },
  {
    door: 'doctor', path: '../src/install/doctor.js', parts: { doctor: () => ok({}) },
    run: async () => (await import('../src/install/launch.js')).doctor(PROJECT),
  },
];

it.each(DOORS)('hides the SQLite notice, and no other warning, while $door loads', async ({ path, parts, run }) => {
  vi.doMock(path, () => {
    bothWarnings();
    return parts;
  });

  const result = await run();

  expect(result.ok).toBe(true);
  expect(seen).toEqual([OTHER]);
  expect(process.emitWarning === record).toBe(true);
});

it.each(DOORS)('puts the warning function back after a failed load of $door', async ({ path, run }) => {
  vi.doMock(path, () => {
    bothWarnings();
    throw new Error('the module does not load');
  });

  const result = await run();

  expect(result).toEqual(err('INTERNAL'));
  expect(seen).toEqual([OTHER]);
  expect(process.emitWarning === record).toBe(true);
});

it('leaves no filter behind when the lifecycle and the doctor load at the same time', async () => {
  const openLifecycle = heldStandIn('../src/install/service.js', { lifecycle: {} });
  const openDoctor = heldStandIn('../src/install/doctor.js', { doctor: () => ok({}) });
  const launch = await import('../src/install/launch.js');
  const lifecycle = launch.loadLifecycle();
  const doctor = launch.doctor(PROJECT);

  // The first load ends while the second one still runs.
  openLifecycle();
  await lifecycle;
  openDoctor();
  await doctor;

  expect(seen).toEqual([]);
  expect(process.emitWarning === record).toBe(true);
});

it('leaves no filter behind when a search and a reindex load at the same time', async () => {
  const openEngine = heldStandIn('../src/recall/engine.js', { searchAfterWait: () => ok('') });
  const openMaintenance = heldStandIn('../src/maintenance.js', { reindex: () => ok({}) });
  const lookup = await import('../src/lookup.js');
  const search = lookup.searchRecall(PROJECT, {});
  const reindex = lookup.reindexArchive(PROJECT);

  openEngine();
  await search;
  openMaintenance();
  await reindex;

  expect(seen).toEqual([]);
  expect(process.emitWarning === record).toBe(true);
});
