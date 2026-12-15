import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkActiveProject } from '@internal/archive';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { spawnReadyChild } from '../../../tests/helpers/spawn.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { withLock } from '../../archive/src/lock.js';
import { checkActiveProject as checkSourceProject } from '../../archive/src/project.js';
import { runInit } from '../src/commands/init.js';
import { runUninstall } from '../src/commands/uninstall.js';
import { registry } from '../src/registry.js';
import type { Registration } from '../src/registry.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const lockChild = fileURLToPath(new URL('../../../tests/helpers/lock-child.ts', import.meta.url));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const archiveRegistration = (() => {
  const first = registry[0];
  if (first === undefined) throw new Error('The archive registration is missing');
  return first;
})();

interface Call { readonly name: string; readonly projectFile: boolean }

/** A second module whose purge step is a stub. It records whether `project.json` still existed at its call. */
function participant(
  name: Registration['name'], calls: Call[], outcome: () => Result<void>,
): Registration {
  return {
    ...archiveRegistration,
    name,
    handlers: [],
    purge: {
      purge: (p: ProjectRef) => {
        calls.push({ name, projectFile: existsSync(join(p.root, NAMES.dataDir, NAMES.project)) });
        return outcome();
      },
    },
  };
}

async function initialized(git: boolean, extra: readonly Registration[] = []) {
  const root = emptyRoot(git);
  roots.push(root);
  const context = { cwd: root, node: process.execPath, entry: bin, registry: [archiveRegistration, ...extra] };
  expect(await runInit(context)).toMatchObject({ exitCode: 0, stdout: ['initialized'] });
  return { root, context };
}

it('calls the purge step of every participant first, while project.json still exists, then removes the data folder', async () => {
  const calls: Call[] = [];
  const first = participant(NAMES.archiveDir, calls, () => ok(undefined));
  const second = participant(NAMES.curationDir, calls, () => ok(undefined));
  const { root, context } = await initialized(true, [second]);
  const run = await runUninstall({ ...context, registry: [first, second] }, { purge: true });
  expect(run).toEqual({ exitCode: 0, stdout: ['uninstalled and purged'], stderr: [] });
  expect(calls).toEqual([
    { name: NAMES.archiveDir, projectFile: true }, { name: NAMES.curationDir, projectFile: true },
  ]);
  expect(existsSync(join(root, NAMES.dataDir))).toBe(false);
  expect(existsSync(join(root, NAMES.gitDir, NAMES.anchor))).toBe(false);
});

it('continues the purge when a participant has no data and returns ok', async () => {
  const calls: Call[] = [];
  const empty = participant(NAMES.curationDir, calls, () => ok(undefined));
  const { root, context } = await initialized(false, [empty]);
  const run = await runUninstall({ ...context, registry: [archiveRegistration, empty] }, { purge: true });
  expect(run).toMatchObject({ exitCode: 0, stderr: [] });
  expect(calls).toHaveLength(1);
  expect(existsSync(join(root, NAMES.dataDir))).toBe(false);
});

it('stops at the first participant that cannot remove its data, reports its code and deletes nothing', async () => {
  const calls: Call[] = [];
  const failing = participant(NAMES.curationDir, calls, () => err('IO_ERROR'));
  const after = participant(NAMES.archiveDir, calls, () => ok(undefined));
  const { root, context } = await initialized(true, [failing]);
  // The purge locks create two empty lock files before any participant runs. Nothing else may change.
  const skip = ['.git', join(NAMES.dataDir, NAMES.archiveDir, NAMES.lock), join(NAMES.dataDir, NAMES.archiveDir, NAMES.maintenanceLock)];
  const before = snapshot(root, skip);
  const run = await runUninstall({ ...context, registry: [failing, after] }, { purge: true });
  expect(run).toMatchObject({ exitCode: 1, stdout: [], stderr: [expect.stringMatching(/^IO_ERROR: [^\n]+$/u)] });
  // The participant after the failing one never ran. The data folder, the anchor and the settings are as they were.
  expect(calls.map(call => call.name)).toEqual([NAMES.curationDir]);
  expect(snapshot(root, skip)).toEqual(before);
  expect(existsSync(join(root, NAMES.gitDir, NAMES.anchor))).toBe(true);
  expect(unwrap(checkActiveProject(root)).root).toBe(root);
  // Once the participant can remove its data, the same command completes with no manual step.
  const fixed = participant(NAMES.curationDir, calls, () => ok(undefined));
  const again = await runUninstall({ ...context, registry: [fixed, after] }, { purge: true });
  expect(again).toMatchObject({ exitCode: 0 });
  expect(existsSync(join(root, NAMES.dataDir))).toBe(false);
});

it('gives the code of a participant that fails with a code of its own and leaves the hook entries in place', async () => {
  const failing = participant(NAMES.curationDir, [], () => err('UNTRUSTED_FILE'));
  const { root, context } = await initialized(false, [failing]);
  const run = await runUninstall({ ...context, registry: [archiveRegistration, failing] }, { purge: true });
  expect(run.stderr[0]).toMatch(/^UNTRUSTED_FILE: /u);
  expect(readFileSync(join(root, NAMES.claudeDir, NAMES.settingsLocal), 'utf8')).toContain('hook');
  expect(existsSync(join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.install))).toBe(true);
});

it('does not call a participant for an uninstall without --purge', async () => {
  const calls: Call[] = [];
  const stub = participant(NAMES.curationDir, calls, () => ok(undefined));
  const { root, context } = await initialized(false, [stub]);
  const run = await runUninstall({ ...context, registry: [archiveRegistration, stub] }, { purge: false });
  expect(run).toEqual({ exitCode: 0, stdout: ['uninstalled'], stderr: [] });
  expect(calls).toEqual([]);
  expect(existsSync(join(root, NAMES.dataDir, NAMES.project))).toBe(true);
});

it('stops a worker that waits on the main lock across a purge and a new init, with NOT_ACTIVE and no write', async () => {
  const { root } = await initialized(false);
  // The waiter is a worker of its own. It uses the source module of the lock, so its project is checked by the same module.
  const p = unwrap(checkSourceProject(root));
  const oldId = p.projectId;
  const signal = join(root, 'waiter-ready-fixture');
  const holder = spawnReadyChild(process.execPath, ['--disable-warning=ExperimentalWarning', lockChild, 'purge-then-init'], 'acquired\n', root);
  expect(await holder.ready).toBe(true);
  let ran = false;
  const result = withLock(p, 2_000, 2_000, () => { ran = true; return ok(true); }, {
    beforeBegin: () => writeFileSync(signal, ''),
  });
  expect(await holder.exit).toBe(0);
  expect(result).toEqual(err('NOT_ACTIVE'));
  expect(ran).toBe(false);
  const next = unwrap(checkActiveProject(root));
  expect(next.projectId).not.toBe(oldId);
  expect(readdirSync(join(root, NAMES.dataDir, NAMES.archiveDir))).toEqual([]);
});
