import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkActiveProject } from '@internal/archive';
import { HOOK_EVENTS, NAMES } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { installFakeAgents } from '../../../tests/helpers/fake-agent.js';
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

const machineFolder = (): string => join(homedir(), NAMES.machineDir);
const machinePath = (): string => join(machineFolder(), NAMES.machineFile);
const machine = () => JSON.parse(readFileSync(machinePath(), 'utf8')) as { projects: { root: string }[]; entries: { agent: string }[] };
const OURS = '{"command":"/invented/node","args":["/invented/bin.js","mcp","--agent","kimi-code"]}';

/** The machine file as a later version leaves it: this project on the list, and entries in two other agents. */
function plantMachine(root: string, others: readonly { id: string; root: string; store: string }[] = []) {
  const project = unwrap(checkActiveProject(root));
  const folder = mkdtempSync(join(realpathSync(homedir()), 'kimi-'));
  const codexHome = mkdtempSync(join(realpathSync(homedir()), 'codex-'));
  folders.push(folder, codexHome, machineFolder());
  const settings = join(folder, 'mcp.json');
  writeFileSync(settings, `{"theme":"dark","mcpServers":{"archive":${OURS}}}`);
  writeFileSync(`${settings}.archive-backup`, '{"theme":"dark"}', { mode: 0o600 });
  const config = join(codexHome, 'config.toml');
  const codexText = JSON.stringify({ command: '/invented/node', args: ['/invented/bin.js', 'mcp', '--agent', 'codex'] });
  writeFileSync(config, '[mcp_servers.archive]\ncommand = "/invented/node"\nargs = ["/invented/bin.js","mcp","--agent","codex"]\n');
  mkdirSync(machineFolder(), { mode: 0o700 });
  writeFileSync(machinePath(), `${JSON.stringify({
    v: 1,
    projects: [{ id: project.projectId, root: project.root, store: project.storeDir }, ...others],
    entries: [
      { agent: 'codex', kind: 'mcp', way: 'command', file: config, text: codexText, backup: null },
      { agent: 'kimi-code', kind: 'mcp', way: 'insert', file: settings, text: OURS, backup: `${settings}.archive-backup` },
    ],
  })}\n`, { mode: 0o600 });
  return { settings, config, store: project.storeDir };
}

/** The environment of the run, with a fake `codex` before all else. */
function withCodex() {
  const codex = installFakeAgents(['codex']);
  folders.push(codex.dir);
  return { codex, env: { ...process.env, PATH: [codex.dir, process.env['PATH'] ?? ''].join(delimiter) } };
}

it.each([false, true])('takes the last project off the list and removes the entries of other agents (purge: %s)', async purge => {
  const { root, context } = await initializedWith(process.execPath);
  const { settings, config } = plantMachine(root);
  const { env } = withCodex();
  const run = await runUninstall({ ...context, env }, { purge });
  expect(run).toEqual({ exitCode: 0, stdout: [purge ? 'uninstalled and purged' : 'uninstalled'], stderr: [] });
  expect(readFileSync(settings, 'utf8')).toBe('{"theme":"dark","mcpServers":{}}');
  expect([readFileSync(config, 'utf8'), existsSync(`${settings}.archive-backup`)]).toEqual(['', false]);
  expect(machine()).toMatchObject({ projects: [], entries: [] });
});

it('keeps the entries of other agents while another project is listed', async () => {
  const { root, context } = await initializedWith(process.execPath);
  const other = emptyRoot(false);
  folders.push(other);
  expect(await runInit({ ...context, cwd: other })).toMatchObject({ exitCode: 0 });
  const second = unwrap(checkActiveProject(other));
  const { settings } = plantMachine(root, [{ id: '00000000-0000-4000-8000-00000000000a', root: second.root, store: join(second.root, 'none') }]);
  // The second row has no store, so it is gone and does not count.
  const living = JSON.parse(readFileSync(machinePath(), 'utf8')) as { projects: object[] };
  living.projects[1] = { id: second.projectId, root: second.root, store: second.storeDir };
  writeFileSync(machinePath(), JSON.stringify(living), { mode: 0o600 });
  const before = readFileSync(settings, 'utf8');
  expect(await runUninstall({ ...context, env: withCodex().env }, { purge: false })).toMatchObject({ stdout: ['uninstalled'] });
  expect(readFileSync(settings, 'utf8')).toBe(before);
  expect(machine().projects).toHaveLength(1);
  expect(machine().entries).toHaveLength(2);
});

it('names each entry that was changed and each backup that stays', async () => {
  const { root, context } = await initializedWith(process.execPath);
  const { settings, config } = plantMachine(root);
  writeFileSync(settings, '{"mcpServers":{"archive":{"command":"mine"}}}');
  const run = await runUninstall({ ...context, env: withCodex().env }, { purge: false });
  expect(run.stdout).toEqual([
    'uninstalled', `The MCP entry of Kimi Code in ${settings} was changed, so it stays.`,
    `A backup stays: ${settings}.archive-backup`,
  ]);
  expect([readFileSync(config, 'utf8'), readFileSync(settings, 'utf8')]).toEqual(['', '{"mcpServers":{"archive":{"command":"mine"}}}']);
});

it('removes the entries of other agents when the store is gone', async () => {
  const { root, context } = await initializedWith(process.execPath);
  const { settings, store } = plantMachine(root);
  rmSync(store, { recursive: true });
  const run = await runUninstall({ ...context, env: withCodex().env }, { purge: false });
  expect(run).toMatchObject({ exitCode: 0, stdout: [NO_STORE_REMOVED, 'The MCP entry is removed.'] });
  expect(readFileSync(settings, 'utf8')).toBe('{"theme":"dark","mcpServers":{}}');
  expect(machine()).toMatchObject({ projects: [], entries: [] });
});

it('stops before the data goes when a removal fails, and a new run finishes it', async () => {
  const { root, context } = await initializedWith(process.execPath);
  plantMachine(root);
  const { codex, env } = withCodex();
  codex.mode({ removeFails: true });
  const failed = await runUninstall({ ...context, env }, { purge: true });
  expect(failed).toMatchObject({ exitCode: 1, stderr: [expect.stringMatching(/^IO_ERROR: /u)] });
  expect(existsSync(join(root, NAMES.dataDir, NAMES.project))).toBe(true);
  codex.mode({});
  expect(await runUninstall({ ...context, env }, { purge: true })).toMatchObject({ exitCode: 0 });
  expect(existsSync(join(root, NAMES.dataDir))).toBe(false);
  expect(machine()).toMatchObject({ projects: [], entries: [] });
});

it('gives one note for an unsafe machine file and goes on', async () => {
  const { root, context } = await initializedWith(process.execPath);
  const { settings } = plantMachine(root);
  chmodSync(machinePath(), 0o644);
  const before = readFileSync(settings, 'utf8');
  const run = await runUninstall(context, { purge: false });
  expect(run).toMatchObject({ exitCode: 0, stdout: [
    'uninstalled', 'The machine file is not safe to use, so no entry of another agent is changed.',
  ] });
  expect([readFileSync(settings, 'utf8'), hookCommands(root)]).toEqual([before, []]);
});

it('makes no machine folder where there is none', async () => {
  const { context } = await initializedWith(process.execPath);
  expect(await runUninstall(context, { purge: true })).toMatchObject({ stdout: ['uninstalled and purged'] });
  expect(existsSync(machineFolder())).toBe(false);
});
