import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkActiveProject } from '@internal/archive';
import { NAMES } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { runDoctor } from '../src/commands/doctor.js';
import { runInit } from '../src/commands/init.js';
import { runUninstall } from '../src/commands/uninstall.js';
import { registry } from '../src/registry.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const crashChild = fileURLToPath(new URL('../../../tests/helpers/install-crash-child.ts', import.meta.url));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
// The curation install needs a trusted `claude` file on the search path. The tests use the fake one.
useFakeClaude();

const contextFor = (cwd: string) => ({ cwd, node: process.execPath, entry: bin, registry });
const anchorPath = (root: string) => join(root, NAMES.gitDir, NAMES.anchor);
const tempNames = (root: string) => readdirSync(root).filter(name => name.startsWith(NAMES.dataTempPrefix));

async function initialized(git: boolean) {
  const root = emptyRoot(git);
  roots.push(root);
  const context = contextFor(root);
  expect(await runInit(context)).toMatchObject({ exitCode: 0, stdout: ['initialized'] });
  const { storeDir, projectId: firstId } = unwrap(checkActiveProject(root));
  return { root, context, storeDir, firstId };
}

/** Stop a purge of the initialized project right after one step, as a crash does. */
function killPurgeAfter(root: string, point: string): void {
  const run = spawnWithStdin(process.execPath, [crashChild, 'purge', point], { input: '', cwd: root });
  expect(run).toMatchObject({ kind: 'failed', signal: 'SIGKILL' });
}

const POINTS = ['renamed', 'synced', 'removed', 'anchor-removed'] as const;
const STOPS = POINTS.flatMap(point => [true, false].map(git => [point, git] as const));

it.each(STOPS)('finishes a purge that was killed after the step %s (Git: %s), and a later init makes a new project', async (point, git) => {
  const { root, context, storeDir, firstId } = await initialized(git);
  expect(await runUninstall(context, { purge: false })).toMatchObject({ exitCode: 0 });
  killPurgeAfter(root, point);
  const second = await runUninstall(context, { purge: true });
  // A stop before the anchor goes leaves work for the command. A stop after the last step leaves none.
  const workLeft = point === 'renamed' || point === 'synced' || (git && point === 'removed');
  if (workLeft) expect(second).toEqual({ exitCode: 0, stdout: ['purge finished'], stderr: [] });
  else expect(second).toEqual({ exitCode: 0, stdout: ['No store was found. No owned hook entries were found.'], stderr: [] });
  expect(existsSync(storeDir)).toBe(false);
  expect(tempNames(git ? join(root, NAMES.gitDir) : root)).toEqual([]);
  expect(existsSync(anchorPath(root))).toBe(false);
  expect(await runInit(context)).toMatchObject({ exitCode: 0, stdout: ['initialized'] });
  expect(unwrap(checkActiveProject(root)).projectId).not.toBe(firstId);
});

it.each([true, false])('reports every folder left by a purge and completes after repair (Git: %s)', async git => {
  const { root, context, storeDir } = await initialized(git);
  expect(await runUninstall(context, { purge: false })).toMatchObject({ exitCode: 0 });
  killPurgeAfter(root, 'renamed');
  const parent = dirname(storeDir);
  const folder = join(parent, tempNames(parent)[0] ?? 'missing');
  const marker = join(folder, NAMES.project);
  const record = readFileSync(marker);
  const other = join(parent, `${NAMES.dataTempPrefix}0123456789ab`);
  mkdirSync(other, { mode: 0o700 });
  writeFileSync(join(other, 'note.txt'), 'kept', { mode: 0o600 });
  rmSync(marker);
  chmodSync(folder, 0o755);

  const blocked = await runUninstall(context, { purge: true });
  expect.soft(blocked).toMatchObject({ exitCode: 1, stdout: [] });
  for (const path of [folder, other]) {
    expect.soft(blocked.stderr).toContain(
      `This folder stays: ${JSON.stringify(path)}. If it is yours, move it to another place. Then run archive uninstall --purge again.`);
  }
  expect.soft(existsSync(anchorPath(root))).toBe(git);
  expect.soft(existsSync(folder)).toBe(true);

  chmodSync(folder, 0o700);
  expect(await runUninstall(context, { purge: true })).toMatchObject({ exitCode: 1 });
  writeFileSync(marker, record, { mode: 0o600 });
  const moved = join(root, 'saved-folder');
  renameSync(other, moved);
  expect(await runUninstall(context, { purge: true })).toMatchObject({ exitCode: 0, stdout: ['purge finished'] });
  expect(readFileSync(join(moved, 'note.txt'), 'utf8')).toBe('kept');
  expect(tempNames(parent)).toEqual([]);
  expect(existsSync(anchorPath(root))).toBe(false);
});

it('reports an older folder after init and keeps the anchor until purge removes it', async () => {
  const { root, context, storeDir } = await initialized(true);
  expect(await runUninstall(context, { purge: false })).toMatchObject({ exitCode: 0 });
  killPurgeAfter(root, 'renamed');
  const parent = dirname(storeDir);
  const folder = join(parent, tempNames(parent)[0] ?? 'missing');
  chmodSync(folder, 0o755);

  const init = await runInit(context);
  expect.soft(init.stdout).toContain(`This folder stays: ${JSON.stringify(folder)}.`);
  const purge = await runUninstall(context, { purge: true });
  expect.soft(purge.exitCode).toBe(1);
  expect.soft(purge.stderr.join('\n')).toContain(JSON.stringify(folder));
  expect.soft(existsSync(anchorPath(root))).toBe(true);
  expect.soft(existsSync(storeDir)).toBe(false);
  expect.soft(existsSync(folder)).toBe(true);

  chmodSync(folder, 0o700);
  expect(await runUninstall(context, { purge: true })).toMatchObject({ exitCode: 0, stdout: ['purge finished'] });
  expect(tempNames(parent)).toEqual([]);
  expect(existsSync(anchorPath(root))).toBe(false);
});

it('reports the data of a stopped purge in doctor, and reports nothing more after the finish', async () => {
  const { root, context } = await initialized(true);
  expect(await runUninstall(context, { purge: false })).toMatchObject({ exitCode: 0 });
  killPurgeAfter(root, 'renamed');
  const stopped = await runDoctor(context);
  expect(stopped.exitCode).toBe(1);
  expect(stopped.stdout).toEqual([]);
  expect(stopped.stderr).toEqual([expect.stringMatching(/^NOT_ACTIVE: /u), expect.stringMatching(/^A purge did not finish\. Run "uninstall --purge"/u)]);
  expect(stopped.stderr.join('\n')).not.toContain(root);
  expect(await runUninstall(context, { purge: true })).toMatchObject({ exitCode: 0, stdout: ['purge finished'] });
  const finished = await runDoctor(context);
  expect(finished.stderr).toEqual([expect.stringMatching(/^NOT_ACTIVE: /u)]);
});

it('refuses to finish a purge in a project folder that other users can write, explains it in doctor, and finishes after the mode is fixed', async () => {
  const { root, context } = await initialized(true);
  expect(await runUninstall(context, { purge: false })).toMatchObject({ exitCode: 0 });
  killPurgeAfter(root, 'renamed');
  chmodSync(root, 0o777);
  const before = snapshot(root);
  const refused = await runUninstall(context, { purge: true });
  expect(refused).toMatchObject({ exitCode: 1, stdout: [], stderr: [expect.stringMatching(/^UNTRUSTED_FILE: /u)] });
  expect(snapshot(root)).toEqual(before);
  const report = await runDoctor(context);
  expect(report.stderr).toEqual([
    expect.stringMatching(/^NOT_ACTIVE: /u), expect.stringMatching(/did not finish/u), expect.stringMatching(/^The project folder or the git folder is writable by other users\./u),
  ]);
  chmodSync(root, 0o775);
  expect(await runUninstall(context, { purge: true })).toMatchObject({ exitCode: 0, stdout: ['purge finished'] });
  expect(tempNames(root)).toEqual([]);
});

it.each([true, false])('gives the code of the project check and changes nothing when no purge stopped (Git: %s)', async git => {
  const root = emptyRoot(git);
  roots.push(root);
  const before = snapshot(root, [NAMES.gitDir]);
  const run = await runUninstall(contextFor(root), { purge: true });
  expect(run).toMatchObject({ exitCode: 1, stdout: [], stderr: [expect.stringMatching(git ? /^NOT_ACTIVE: / : /^NOT_A_PROJECT: /)] });
  expect(snapshot(root, [NAMES.gitDir])).toEqual(before);
  expect((await runDoctor(contextFor(root))).stderr).toHaveLength(1);
});
