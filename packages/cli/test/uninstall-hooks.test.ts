import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkActiveProject } from '@internal/archive';
import { HOOK_EVENTS, NAMES } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { runInit } from '../src/commands/init.js';
import { runUninstall } from '../src/commands/uninstall.js';
import { registry } from '../src/registry.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });
// The curation install needs a trusted `claude` file on the search path. The tests use the fake one.
const fake = useFakeClaude();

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
  expect(run).toMatchObject({ exitCode: 0, stdout: ['uninstalled'] });
  expect(fake().entries(root)).toEqual({});
  expect(hookCommands(root)).toEqual([]);
});

it('removes the recorded hook entries of a purge after the node binary changed', async () => {
  const { root, context } = await initializedWith(otherNodePath());
  const run = await runUninstall({ ...context, node: process.execPath }, { purge: true });
  expect(run).toMatchObject({ exitCode: 0, stdout: ['uninstalled and purged'] });
  expect(fake().entries(root)).toEqual({});
  expect(hookCommands(root)).toEqual([]);
  expect(existsSync(join(root, NAMES.dataDir))).toBe(false);
});

it('removes the recorded hook entries when this process cannot resolve its own hook command', async () => {
  const { root, context } = await initializedWith(process.execPath);
  const run = await runUninstall({ ...context, entry: undefined }, { purge: false });
  expect(run).toMatchObject({ exitCode: 0, stdout: ['uninstalled', expect.stringContaining('The MCP entry can still be there.')] });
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

const NO_STORE_REMOVED = 'No store was found. The hook entries are removed.';
const NO_STORE_EMPTY = 'No store was found. No owned hook entries were found.';
const FOREIGN_HOOK = 'A hook entry looks like ours but is not an exact match. It stays as it is.';

it.each([false, true].flatMap(purge => [false, true].map(managed => ({ purge, managed }))))(
  'removes exact hook and MCP entries with no store (purge: $purge, managed: $managed)', async ({ purge, managed }) => {
    const root = emptyRoot(managed);
    folders.push(root);
    const env = managed ? { ...process.env, [NAMES.consentFileEnv]: join(root, 'fixture-consent.json') } : undefined;
    const context = { cwd: root, node: process.execPath, entry: bin, registry, ...(env === undefined ? {} : { env }) };
    expect(await runInit(context)).toMatchObject({ exitCode: 0 });
    rmSync(unwrap(checkActiveProject(root)).storeDir, { recursive: true });
    expect.soft(await runUninstall(context, { purge })).toEqual({ exitCode: 0, stdout: [NO_STORE_REMOVED, 'The MCP entry is removed.'], stderr: [] });
    expect(hookCommands(root)).toEqual([]);
    expect(fake().entries(root)).toEqual({});
    expect(await runUninstall(context, { purge })).toEqual({ exitCode: 0, stdout: [NO_STORE_EMPTY], stderr: [] });
  },
);

it.each(['none', 'MCP', 'both'])('keeps look-alike hooks with no store (owned entries: %s)', async owned => {
  const { root, context } = await initializedWith(otherNodePath());
  const foreign = hookCommands(root);
  if (owned === 'both') {
    writeFileSync(recordPath(root), '{"nativeMemoryUntouched":true}');
    expect(await runInit({ ...context, node: process.execPath })).toMatchObject({ exitCode: 0 });
  }
  if (owned === 'none') fake().seed(root, NAMES.mcpServer, { command: process.execPath, args: ['/other/bin.js', 'mcp'] });
  rmSync(join(root, NAMES.dataDir), { recursive: true });
  const run = await runUninstall({ ...context, node: process.execPath }, { purge: true });
  const expected = owned === 'both' ? NO_STORE_REMOVED : NO_STORE_EMPTY;
  expect.soft(run.stdout).toEqual(owned === 'none' ? [] : [expected, FOREIGN_HOOK, 'The MCP entry is removed.']);
  expect.soft(run.stderr).toEqual(owned === 'none' ? [expect.stringMatching(/^SETTINGS_UNTRUSTED: /u), FOREIGN_HOOK] : []);
  expect(hookCommands(root)).toEqual(foreign);
});

it.each([false, true])('does not treat an untrusted or unreadable store as absent (purge: %s)', async purge => {
  const { root, context } = await initializedWith(process.execPath);
  const store = join(root, NAMES.dataDir);
  for (const mode of [0o755, 0o000]) {
    chmodSync(store, mode);
    const before = readFileSync(settingsPath(root));
    const entries = fake().entries(root);
    const run = await runUninstall(context, { purge });
    expect(run).toMatchObject({ exitCode: 1, stderr: [expect.stringMatching(/^UNTRUSTED_FILE: /u)] });
    expect(readFileSync(settingsPath(root))).toEqual(before);
    expect(fake().entries(root)).toEqual(entries);
    chmodSync(store, 0o700);
  }
});

it('gives an error and changes nothing when the hook command cannot resolve and nothing is recorded', async () => {
  const { root, context } = await initializedWith(process.execPath);
  dropRecordedHooks(root);
  const before = snapshot(root);
  const run = await runUninstall({ ...context, entry: undefined }, { purge: false });
  expect(run).toMatchObject({ exitCode: 1, stdout: [], stderr: [expect.stringMatching(/^BAD_INPUT: /u)] });
  expect(snapshot(root)).toEqual(before);
});
