import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOOK_EVENTS, NAMES } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot } from '../../../tests/helpers/archive-project.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { runInit } from '../src/commands/init.js';
import { runUninstall } from '../src/commands/uninstall.js';
import { registry } from '../src/registry.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });
// The curation install needs a trusted `claude` file on the search path. The tests use the fake one.
useFakeClaude();

/** A second path to the same node binary, as a version manager or a package manager leaves it after an upgrade. */
function otherNodePath(): string {
  const folder = mkdtempSync(join(homedir(), 'node-'));
  folders.push(folder);
  const link = join(folder, 'node');
  symlinkSync(process.execPath, link);
  return link;
}

async function initializedWith(node: string) {
  const root = emptyRoot(false);
  folders.push(root);
  const context = { cwd: root, node, entry: bin, registry };
  expect(await runInit(context)).toMatchObject({ exitCode: 0, stdout: ['initialized'] });
  return { root, context };
}

const settingsPath = (root: string) => join(root, NAMES.claudeDir, NAMES.settingsLocal);
const recordPath = (root: string) => join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.install);

function hookCommands(root: string): string[] {
  if (!existsSync(settingsPath(root))) return [];
  const settings = JSON.parse(readFileSync(settingsPath(root), 'utf8')) as { hooks?: Record<string, { hooks: { command: string }[] }[]> };
  return Object.values(settings.hooks ?? {}).flatMap(groups => groups.flatMap(group => group.hooks.map(hook => hook.command)));
}

/** An install record from before the hook commands were recorded: only the old values of the keys. */
function dropRecordedHooks(root: string): void {
  const record = JSON.parse(readFileSync(recordPath(root), 'utf8')) as Record<string, unknown>;
  delete record['hooks'];
  writeFileSync(recordPath(root), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

it('removes the hook entries that init wrote after the node binary changed', async () => {
  const { root, context } = await initializedWith(otherNodePath());
  expect(hookCommands(root)).toHaveLength(HOOK_EVENTS.length);
  const run = await runUninstall({ ...context, node: process.execPath }, { purge: false });
  // init registered the recall server with the other node path, so uninstall keeps that entry and says so.
  expect(run).toMatchObject({ exitCode: 0, stdout: ['uninstalled', expect.stringContaining('not ours')] });
  expect(hookCommands(root)).toEqual([]);
});

it('removes the recorded hook entries of a purge after the node binary changed', async () => {
  const { root, context } = await initializedWith(otherNodePath());
  const run = await runUninstall({ ...context, node: process.execPath }, { purge: true });
  expect(run).toMatchObject({ exitCode: 0, stdout: ['uninstalled and purged', expect.stringContaining('not ours')] });
  expect(hookCommands(root)).toEqual([]);
  expect(existsSync(join(root, NAMES.dataDir))).toBe(false);
});

it('removes the recorded hook entries when this process cannot resolve its own hook command', async () => {
  const { root, context } = await initializedWith(process.execPath);
  const run = await runUninstall({ ...context, entry: undefined }, { purge: false });
  expect(run).toMatchObject({ exitCode: 0, stdout: ['uninstalled'] });
  expect(hookCommands(root)).toEqual([]);
});

it('falls back to the commands of this process when the install record holds no hook list', async () => {
  const { root, context } = await initializedWith(process.execPath);
  dropRecordedHooks(root);
  const run = await runUninstall(context, { purge: false });
  expect(run).toMatchObject({ exitCode: 0, stdout: ['uninstalled'] });
  expect(hookCommands(root)).toEqual([]);
});

it.each([false, true])('gives an error and changes nothing when only look-alike entries exist (purge: %s)', async purge => {
  const { root, context } = await initializedWith(otherNodePath());
  dropRecordedHooks(root);
  const before = snapshot(root);
  const run = await runUninstall({ ...context, node: process.execPath }, { purge });
  expect(run).toMatchObject({ exitCode: 1, stdout: [], stderr: [expect.stringMatching(/^SETTINGS_UNTRUSTED: /u)] });
  expect(snapshot(root)).toEqual(before);
});

it('gives an error and changes nothing when the hook command cannot resolve and nothing is recorded', async () => {
  const { root, context } = await initializedWith(process.execPath);
  dropRecordedHooks(root);
  const before = snapshot(root);
  const run = await runUninstall({ ...context, entry: undefined }, { purge: false });
  expect(run).toMatchObject({ exitCode: 1, stdout: [], stderr: [expect.stringMatching(/^BAD_INPUT: /u)] });
  expect(snapshot(root)).toEqual(before);
});
