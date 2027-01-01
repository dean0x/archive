import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fixedTable } from '../../../tests/helpers/agent-table.js';
import { emptyRoot } from '../../../tests/helpers/archive-project.js';
import { installFakeAgents } from '../../../tests/helpers/fake-agent.js';
import type { FakeAgents } from '../../../tests/helpers/fake-agent.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { runInit } from '../src/commands/init.js';
import { runLifecycleCommand } from '../src/commands/run.js';
import { registry } from '../src/registry.js';

// `uninstall` in two projects that other agents joined. Every agent program is a stand-in in a scratch home.

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const TABLE = fixedTable('codex', 'pi');
const claude = useFakeClaude();

const made: string[] = [];
let home: string;
let fakes: FakeAgents;
let one: string;
let two: string;

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(homedir(), 'agent-home-')));
  [one, two] = [emptyRoot(true), emptyRoot(true)];
  made.push(home, one, two);
  fakes = installFakeAgents(['codex', 'pi']);
  claude().mode({});
  for (const folder of ['.codex/sessions', '.pi/agent/sessions']) mkdirSync(join(home, folder), { recursive: true, mode: 0o755 });
  expect((await runInit(context(one))).exitCode).toBe(0);
  expect((await runInit(context(two))).exitCode).toBe(0);
});
afterEach(() => {
  fakes.dispose();
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

const context = (cwd: string) => ({
  cwd, node: process.execPath, entry: bin, registry, agents: TABLE,
  env: { HOME: home, PATH: [fakes.dir, claude().dir, '/usr/bin', '/bin'].join(delimiter) },
});
const uninstall = (root: string, ...args: string[]) => runLifecycleCommand('uninstall', args, context(root));

const codexConfig = (): string => join(home, '.codex', 'config.toml');
const piConfig = (): string => join(home, '.pi', 'agent', 'mcp.json');
const read = (path: string): string => (existsSync(path) ? readFileSync(path, 'utf8') : '');
const hasEntry = (): readonly boolean[] =>
  [read(codexConfig()).includes('[mcp_servers.archive]'), read(piConfig()).includes('"archive"')];
const machine = () => JSON.parse(readFileSync(join(home, NAMES.machineDir, NAMES.machineFile), 'utf8')) as
  { projects: { root: string }[]; entries: { agent: string }[] };
const listed = (): readonly string[] => machine().projects.map(row => row.root).sort();

describe('uninstall in one of two projects', () => {
  it('keeps each entry of another agent for the second one', async () => {
    const before = [read(codexConfig()), read(piConfig())];

    expect((await uninstall(one)).exitCode).toBe(0);

    expect([read(codexConfig()), read(piConfig())]).toEqual(before);
    expect(listed()).toEqual([two]);
  });

  it('removes in the last one the entries that are exactly ours, and names a changed one that stays', async () => {
    await uninstall(one);
    const changed = '{"mcpServers":{"archive":{"command":"other"}}}';
    writeFileSync(piConfig(), changed);

    const result = await uninstall(two);

    expect(result.exitCode).toBe(0);
    expect(hasEntry()).toEqual([false, true]);
    expect(read(piConfig())).toBe(changed);
    expect([...result.stdout, ...result.stderr].filter(line => line.includes('Pi'))).toHaveLength(1);
    expect(listed()).toEqual([]);
    expect(machine().entries.map(row => row.agent)).not.toContain('codex');
  });

  it('lets a later init list the project again and add the entry again', async () => {
    await uninstall(one);
    await uninstall(two);
    expect(hasEntry()).toEqual([false, false]);

    expect((await runInit(context(two))).exitCode).toBe(0);

    expect(listed()).toEqual([two]);
    expect(hasEntry()).toEqual([true, true]);
  });

  it('leaves no row of the project in the machine file after --purge', async () => {
    expect((await uninstall(one, '--purge')).exitCode).toBe(0);

    expect(listed()).toEqual([two]);
    expect(read(join(home, NAMES.machineDir, NAMES.machineFile))).not.toContain(one);
  });

  it('ends with --purge when a settings file can not be opened, and names it', async () => {
    await uninstall(one);
    chmodSync(piConfig(), 0o000);

    const result = await uninstall(two, '--purge');
    chmodSync(piConfig(), 0o600);

    expect(result.exitCode).toBe(0);
    expect([...result.stdout, ...result.stderr].join('\n')).toContain(`${piConfig()} can not be removed now, so it stays.`);
    expect(hasEntry()).toEqual([false, true]);
  });
});
