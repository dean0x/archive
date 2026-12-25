import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { NAMES, err, ok } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot } from '../../../tests/helpers/archive-project.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { runInit } from '../src/commands/init.js';
import { runUninstall } from '../src/commands/uninstall.js';
import { registry } from '../src/registry.js';
import type { Registration } from '../src/registry.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fresh(): string {
  const root = emptyRoot(true);
  roots.push(root);
  return root;
}

/** The archive registration, then a module whose steps write to a trace. `load` may fail. */
function traced(trace: string[], load: Registration['load']): readonly Registration[] {
  const archive = registry[0];
  if (archive === undefined) throw new Error('The archive registration is missing');
  const module: Registration = {
    name: NAMES.curationDir, handlers: [], ...(load === undefined ? {} : { load }),
    install: () => { trace.push('install'); return ok(undefined); },
    uninstall: () => { trace.push('uninstall'); return ok(undefined); },
    doctor: () => ok({}),
    purge: { purge: () => { trace.push('purge'); return ok(undefined); } },
  };
  return [archive, module];
}

const context = (cwd: string, list: readonly Registration[]) => ({ cwd, node: process.execPath, entry: bin, registry: list });

// TP-138
it('loads each registration once before init writes anything, and installs after the load', async () => {
  const trace: string[] = [];
  const load = (): Promise<ReturnType<typeof ok<void>>> => { trace.push('load'); return Promise.resolve(ok(undefined)); };

  const run = await runInit(context(fresh(), traced(trace, load)));

  expect(run).toMatchObject({ exitCode: 0, stdout: ['initialized', expect.stringContaining('Recall works through the CLI only')] });
  expect(trace).toEqual(['load', 'install']);
});

// TP-138
it('stops init with the code of a failed load and writes nothing', async () => {
  const root = fresh();
  const before = snapshot(root, ['.git']);
  const trace: string[] = [];

  const run = await runInit(context(root, traced(trace, () => Promise.resolve(err('INTERNAL')))));

  expect(run).toMatchObject({ exitCode: 1, stdout: [], stderr: [expect.stringMatching(/^INTERNAL: /u)] });
  expect(trace).toEqual([]);
  expect(snapshot(root, ['.git'])).toEqual(before);
});

it('loads before uninstall and before uninstall --purge, and a failed load changes nothing', async () => {
  const root = fresh();
  expect(await runInit(context(root, registry.slice(0, 1)))).toMatchObject({ exitCode: 0 });
  const before = snapshot(root, ['.git']);

  for (const purge of [false, true]) {
    const trace: string[] = [];
    const run = await runUninstall(context(root, traced(trace, () => Promise.resolve(err('INTERNAL')))), { purge });
    expect(run, String(purge)).toMatchObject({ exitCode: 1, stderr: [expect.stringMatching(/^INTERNAL: /u)] });
    expect(trace).toEqual([]);
    expect(snapshot(root, ['.git'])).toEqual(before);
  }
  const trace: string[] = [];
  const done = await runUninstall(context(root, traced(trace, () => { trace.push('load'); return Promise.resolve(ok(undefined)); })), { purge: false });
  expect(done).toMatchObject({ exitCode: 0, stdout: ['uninstalled', expect.stringContaining('The MCP entry can still be there.')] });
  expect(trace).toEqual(['load', 'uninstall']);
});

it('skips the load of a registration that has none', async () => {
  const trace: string[] = [];

  const run = await runInit(context(fresh(), traced(trace, undefined)));

  expect(run).toMatchObject({ exitCode: 0 });
  expect(trace).toEqual(['install']);
});
