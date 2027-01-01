import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES, err, ok } from '@internal/contract';
import type { MachineEntry, ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OTHER_ID, initializedRoot, projectBytes, unwrap } from '../../../tests/helpers/archive-project.js';
import { BARRIER_CHILD_KILL_MS, makeBarrier, release, waitForReach } from '../../../tests/helpers/barrier.js';
import { spawnReadyChild } from '../../../tests/helpers/spawn.js';
import { runGit } from '../../../tests/helpers/git.js';
import { writeCline } from '../../../tests/helpers/agent-cline.js';
import { CLAUDE_ONLY, fixedTable } from '../../../tests/helpers/agent-table.js';
import { installFakeAgents } from '../../../tests/helpers/fake-agent.js';
import type { FakeAgents } from '../../../tests/helpers/fake-agent.js';
import { coverNewAgents } from '../src/agents/decision.js';
import { AGENT_TABLE } from '../src/agents/table.js';
import {
  addableEntry, entryNotes, entryReport, hasEntryFolder, leaveMachine, setUpEntries,
} from '../src/install/agent-entries.js';
import type { EntryOutcome, SetupOptions } from '../src/install/agent-entries.js';
import { install, uninstall } from '../src/install/install.js';
import { joinAgents } from '../src/install/join-agents.js';
import * as gitModule from '../src/git.js';
import * as textModule from '../src/install/text-insert.js';
import { listProject, readMachineFile, setEntry, unlistProject } from '../src/install/machine-file.js';
import { checkActiveProject } from '../src/project.js';

let home: string;
let entry: string;
let node: string;
let project: ProjectRef;
let fakes: FakeAgents;
let empty: string;
const made: string[] = [];

const scratch = (prefix: string): string => {
  const path = realpathSync(mkdtempSync(join(homedir(), prefix)));
  made.push(path);
  return path;
};
const file = (path: string, content = ''): string => {
  writeFileSync(path, content, { mode: 0o755 });
  return path;
};
const newProject = (): ProjectRef => {
  const root = initializedRoot(false);
  made.push(root);
  const p = unwrap(checkActiveProject(root));
  unwrap(install(p));
  return p;
};

const ALL = fixedTable('codex', 'pi', 'kimi-code', 'qwen-code', 'gemini-cli');

/** Each file of the scratch home counts as long unchanged, because the clock of the call is an hour ahead. */
const LATER = () => Date.now() + 3_600_000;

const options = (over: Partial<SetupOptions> & { readonly path?: string; readonly vars?: NodeJS.ProcessEnv } = {}): SetupOptions => {
  const { path = fakes.dir, vars, ...rest } = over;
  return { env: { HOME: home, PATH: path, ...vars }, source: { node, entry }, table: ALL, now: LATER, ...rest };
};

beforeEach(() => {
  home = scratch('home-');
  const tool = scratch('tool-');
  entry = file(join(tool, 'bin.js'));
  node = file(join(tool, 'node'));
  empty = scratch('empty-');
  fakes = installFakeAgents(['codex', 'pi', 'qwen', 'gemini']);
  project = newProject();
  unwrap(coverNewAgents(project, 'hook', { table: ALL }));
  unwrap(listProject(project, home));
});
afterEach(() => {
  fakes.dispose();
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

const PLACES = {
  codex: ['.codex', 'config.toml'],
  pi: ['.pi/agent', 'mcp.json'],
  'kimi-code': ['.kimi-code', 'mcp.json'],
  'qwen-code': ['.qwen', 'settings.json'],
  'gemini-cli': ['.gemini', 'settings.json'],
} as const;
type Key = keyof typeof PLACES;

const folderOf = (key: Key) => join(home, PLACES[key][0]);
const fileOf = (key: Key) => join(folderOf(key), PLACES[key][1]);
const backupOf = (key: Key) => `${fileOf(key)}.archive-backup`;
const present = (...keys: Key[]): void => {
  for (const key of keys) mkdirSync(folderOf(key), { recursive: true, mode: 0o755 });
};
const read = (key: Key) => readFileSync(fileOf(key), 'utf8');
const json = (key: Key) => JSON.parse(read(key)) as Record<string, any>;
const rows = (): readonly MachineEntry[] => {
  const machine = unwrap(readMachineFile(home));
  return machine.state === 'valid' ? machine.file.entries : [];
};
const states = (outcomes: readonly EntryOutcome[]) =>
  Object.fromEntries(outcomes.map(outcome => [`${outcome.agent}:${outcome.kind}`, outcome.state]));
const setUp = (over: Parameters<typeof options>[0] = {}, p = project) => states(unwrap(setUpEntries(p, options(over))));

const mcpValue = (key: string, nodePath = node) => ({ command: nodePath, args: [entry, 'mcp', '--agent', key] });
const mcpText = (key: string, nodePath = node) => JSON.stringify(mcpValue(key, nodePath));
/** The agents read `timeout` in milliseconds here, and we give a start hook five seconds. */
const hookValue = (key: string, nodePath = node) =>
  ({ hooks: [{ type: 'command', command: `'${nodePath}' '${entry}' hook SessionStart --agent ${key}`, timeout: 5_000 }] });
/** Every file below the scratch home, with its bytes. */
const snapshot = (): Record<string, string> => Object.fromEntries(
  readdirSync(home, { recursive: true, encoding: 'utf8', withFileTypes: true }).filter(found => !found.isDirectory())
    .map(found => join(found.parentPath, found.name))
    .map(path => [path.slice(home.length), readFileSync(path, 'base64')]),
);
const codexEntry = (nodePath = node, extra = ''): string =>
  `[mcp_servers.archive]\ncommand = ${JSON.stringify(nodePath)}\nargs = ${JSON.stringify(mcpValue('codex').args)}\n${extra}`;

describe('an entry for an agent with a folder', () => {
  it('is inserted for an agent that has no command, in a new private file', () => {
    present('kimi-code');
    expect(setUp()).toEqual({ 'kimi-code:mcp': 'added', 'codex:mcp': 'no-folder', 'pi:mcp': 'no-folder',
      'qwen-code:mcp': 'no-folder', 'qwen-code:hook': 'no-folder', 'gemini-cli:mcp': 'no-folder', 'gemini-cli:hook': 'no-folder' });
    expect(json('kimi-code')).toEqual({ mcpServers: { archive: mcpValue('kimi-code') } });
    expect(statSync(fileOf('kimi-code')).mode & 0o777).toBe(0o600);
    expect(rows()).toEqual([{ agent: 'kimi-code', kind: 'mcp', way: 'insert', file: fileOf('kimi-code'),
      text: mcpText('kimi-code'), backup: null }]);
    expect(fakes.calls()).toEqual([]);
  });

  it('keeps each other byte of a file that is there, and keeps a backup', () => {
    present('kimi-code');
    const before = '{\n  "theme": "dark",\n  "mcpServers": {\n    "other": {"command": "x"}\n  }\n}\n';
    writeFileSync(fileOf('kimi-code'), before);
    expect(setUp()['kimi-code:mcp']).toBe('added');
    expect(read('kimi-code')).toBe(before.replace('{"command": "x"}', `{"command": "x"},\n    "archive": ${mcpText('kimi-code')}`));
    expect(readFileSync(backupOf('kimi-code'), 'utf8')).toBe(before);
    expect(rows()[0]?.backup).toBe(backupOf('kimi-code'));
  });

  it('is added by the command of Codex, after a look, and read again', () => {
    present('codex');
    const before = 'model = "x"\n\n[mcp_servers.other]\ncommand = "o"\n';
    writeFileSync(fileOf('codex'), before);
    let started = 0;
    expect(setUp({ onProgram: () => { started += 1; } })['codex:mcp']).toBe('added');
    expect(read('codex')).toBe(before + codexEntry());
    expect(fakes.calls().map(call => call.argv)).toEqual([
      ['mcp', 'get', 'archive', '--json'],
      ['mcp', 'add', 'archive', '--', node, entry, 'mcp', '--agent', 'codex'],
      ['mcp', 'get', 'archive', '--json'],
    ]);
    expect(fakes.calls()[1]).toMatchObject({ cwd: home, internal: '1', variables: {} });
    expect(started).toBe(3);
    expect(rows()).toEqual([{ agent: 'codex', kind: 'mcp', way: 'command', file: fileOf('codex'),
      text: mcpText('codex'), backup: null }]);
    expect(existsSync(backupOf('codex'))).toBe(false);
  });

  it('is added where the variable of the agent points', () => {
    const elsewhere = scratch('codex-home-');
    expect(setUp({ vars: { CODEX_HOME: elsewhere } })['codex:mcp']).toBe('added');
    expect(fakes.calls()[0]?.variables).toEqual({ CODEX_HOME: elsewhere });
    expect(rows()[0]?.file).toBe(join(elsewhere, 'config.toml'));
  });

  it('is inserted for each agent with a JSON file, and no program of theirs starts', () => {
    present('pi', 'qwen-code', 'gemini-cli');
    expect(setUp()).toMatchObject({ 'pi:mcp': 'added', 'qwen-code:mcp': 'added', 'qwen-code:hook': 'added',
      'gemini-cli:mcp': 'added', 'gemini-cli:hook': 'added' });
    expect(json('pi')).toEqual({ mcpServers: { archive: mcpValue('pi') } });
    expect(json('qwen-code')).toEqual({ mcpServers: { archive: mcpValue('qwen-code') },
      hooks: { SessionStart: [hookValue('qwen-code')] } });
    expect(json('gemini-cli').hooks.SessionStart).toEqual([hookValue('gemini-cli')]);
    expect(rows().map(row => `${row.agent} ${row.kind} ${row.way}`)).toEqual([
      'pi mcp insert', 'qwen-code mcp insert', 'qwen-code hook insert', 'gemini-cli mcp insert', 'gemini-cli hook insert',
    ]);
    expect(rows()[2]?.text).toBe(JSON.stringify(hookValue('qwen-code')));
    expect(fakes.calls()).toEqual([]);
    const inserted = AGENT_TABLE.filter(row => ['pi', 'qwen-code', 'gemini-cli'].includes(row.key));
    expect(inserted.map(row => row.mcp)).toEqual(['insert', 'insert', 'insert']);
  });

  it('is inserted for both places of one file, with one backup of the first state', () => {
    present('qwen-code');
    writeFileSync(fileOf('qwen-code'), '{"theme":"dark"}\n');
    expect(setUp({ path: empty })).toMatchObject({ 'qwen-code:mcp': 'added', 'qwen-code:hook': 'added' });
    expect(json('qwen-code')).toEqual({ theme: 'dark', mcpServers: { archive: mcpValue('qwen-code') },
      hooks: { SessionStart: [hookValue('qwen-code')] } });
    expect(readFileSync(backupOf('qwen-code'), 'utf8')).toBe('{"theme":"dark"}\n');
    expect(rows().map(row => [row.kind, row.way, row.backup])).toEqual([
      ['mcp', 'insert', backupOf('qwen-code')], ['hook', 'insert', backupOf('qwen-code')],
    ]);
  });

  it('is not made for Codex without its program, and nothing changes', () => {
    present('codex');
    writeFileSync(fileOf('codex'), 'model = "x"\n');
    const before = snapshot();
    expect(setUp({ path: empty })['codex:mcp']).toBe('no-way');
    expect(snapshot()).toEqual(before);
    expect(entryNotes(project, options({ path: empty }))).toEqual([
      `Codex has no entry of this tool. To add it, run: codex mcp add archive -- '${node}' '${entry}' mcp --agent codex`,
    ]);
  });

  it('does not come from a program inside the project', () => {
    present('codex');
    const inside = join(project.root, 'bin');
    mkdirSync(inside);
    file(join(inside, 'codex'), '#!/bin/sh\nexit 0\n');
    expect(setUp({ path: inside })['codex:mcp']).toBe('no-way');
  });
});

describe('an entry named archive that is there', () => {
  it('stays as it is when it is not ours, and doctor names it with the product', () => {
    present('codex', 'kimi-code', 'pi');
    writeFileSync(fileOf('codex'), '[mcp_servers.archive]\ncommand = "other"\nargs = []\n');
    writeFileSync(fileOf('kimi-code'), '{"mcpServers":{"archive":{"command":"other"}}}');
    writeFileSync(fileOf('pi'), JSON.stringify({ mcpServers: { archive: { ...mcpValue('pi'), trust: true } } }));
    const before = snapshot();
    expect(setUp()).toMatchObject({ 'codex:mcp': 'not-ours', 'kimi-code:mcp': 'not-ours', 'pi:mcp': 'not-ours' });
    expect(snapshot()).toEqual(before);
    expect(rows()).toEqual([]);
    expect(fakes.calls().filter(call => call.argv[1] === 'add')).toEqual([]);
    expect(entryNotes(project, options())).toEqual(['Codex', 'Pi', 'Kimi Code'].map(product =>
      `${product} has an MCP entry named archive that is not ours. It stays as it is.`));
  });

  it.each([
    ['an environment', 'env = {"A":"b"}\n'],
    ['a switch that is off', 'enabled = false\n'],
    ['a list of tools', 'enabled_tools = ["search"]\n'],
    ['a trust field', 'trust = true\n'],
  ])('is not ours in Codex with %s', (_name, line) => {
    present('codex');
    writeFileSync(fileOf('codex'), codexEntry(node, line));
    expect(setUp()['codex:mcp']).toBe('not-ours');
    expect(rows()).toEqual([]);
  });

  it('gets its row and no other write when it is what we would write', () => {
    present('codex', 'kimi-code', 'qwen-code');
    writeFileSync(fileOf('codex'), codexEntry());
    writeFileSync(fileOf('kimi-code'), JSON.stringify({ mcpServers: { archive: { type: 'stdio', ...mcpValue('kimi-code'), env: {} } } }));
    writeFileSync(fileOf('qwen-code'),
      JSON.stringify({ mcpServers: { archive: mcpValue('qwen-code') }, hooks: { SessionStart: [hookValue('qwen-code')] } }));
    const before = ['codex', 'kimi-code', 'qwen-code'].map(key => read(key as Key));
    expect(setUp({ now: () => Date.now() })).toMatchObject({ 'codex:mcp': 'recent', 'kimi-code:mcp': 'recent' });
    expect(setUp()).toMatchObject({ 'codex:mcp': 'adopted', 'kimi-code:mcp': 'adopted', 'qwen-code:mcp': 'adopted',
      'qwen-code:hook': 'adopted' });
    expect(['codex', 'kimi-code', 'qwen-code'].map(key => read(key as Key))).toEqual(before);
    expect(rows().map(row => row.text)).toEqual([
      mcpText('codex'), JSON.stringify({ type: 'stdio', ...mcpValue('kimi-code'), env: {} }), mcpText('qwen-code'),
      JSON.stringify(hookValue('qwen-code')),
    ]);
  });

  it('takes over the backup of a run that stopped before its row', () => {
    present('kimi-code');
    writeFileSync(fileOf('kimi-code'), '{}\n');
    expect(setUp()['kimi-code:mcp']).toBe('added');
    rmSync(join(home, NAMES.machineDir), { recursive: true });
    unwrap(listProject(project, home));
    const old = Date.now() / 1_000 - 3_600;
    utimesSync(backupOf('kimi-code'), old, old);
    expect(setUp()['kimi-code:mcp']).toBe('adopted');
    expect(rows()[0]).toMatchObject({ way: 'insert', backup: backupOf('kimi-code') });
  });

  it('is not ours when the program adds a field to it, and no row is made', () => {
    present('codex');
    fakes.mode({ extra: { trust: true } });
    expect(setUp()['codex:mcp']).toBe('failed');
    expect(rows()).toEqual([]);
  });

  it.each([
    ['get fails', { getFails: true }],
    ['add fails', { addFails: true }],
  ])('is not made when %s', (_name, mode) => {
    present('codex');
    fakes.mode(mode);
    expect(unwrap(setUpEntries(project, options()))[0]).toMatchObject({ state: 'failed', code: 'IO_ERROR' });
    expect(rows()).toEqual([]);
    expect(existsSync(fileOf('codex'))).toBe(false);
  });

  it('stops a program that does not answer', () => {
    present('codex');
    fakes.mode({ hang: true });
    expect(setUp({ timeoutMs: 300 })['codex:mcp']).toBe('failed');
  });
});

describe('a settings file that changed just now', () => {
  it.each([
    ['now', 0],
    ['nine minutes ago', -540],
    ['in the future', 7_200],
  ])('stays as it is, changed %s', (_name, seconds) => {
    present('codex', 'kimi-code');
    for (const [path, content] of [[fileOf('codex'), 'a = 1\n'], [fileOf('kimi-code'), '{}\n']] as const) {
      writeFileSync(path, content);
      const time = Date.now() / 1_000 + seconds;
      utimesSync(path, time, time);
    }
    const before = snapshot();
    expect(setUp({ now: () => Date.now() })).toMatchObject({ 'codex:mcp': 'recent', 'kimi-code:mcp': 'recent' });
    expect(snapshot()).toEqual(before);
    expect(fakes.calls()).toEqual([]);
  });

  it('is changed when the caller does not wait, and an absent file passes', () => {
    present('codex', 'kimi-code');
    writeFileSync(fileOf('kimi-code'), '{}\n');
    expect(setUp({ now: () => Date.now(), noWait: true })).toMatchObject({ 'codex:mcp': 'added', 'kimi-code:mcp': 'added' });
  });

  it('counts the first change of ours in a run as no change of the person', () => {
    present('qwen-code');
    writeFileSync(fileOf('qwen-code'), '{}\n');
    const old = Date.now() / 1_000 - 3_600;
    utimesSync(fileOf('qwen-code'), old, old);
    expect(setUp({ now: () => Date.now(), path: empty })).toMatchObject({ 'qwen-code:mcp': 'added', 'qwen-code:hook': 'added' });
  });
});

describe('the conditions of a set up', () => {
  const nothing = (over: Parameters<typeof options>[0] = {}, p = project): void => {
    const before = snapshot();
    expect(unwrap(setUpEntries(p, options(over)))).toEqual([]);
    expect(snapshot()).toEqual(before);
    expect(fakes.calls()).toEqual([]);
  };
  beforeEach(() => present('codex', 'kimi-code'));

  it('does nothing with a table that has no other agent', () => {
    nothing({ table: CLAUDE_ONLY });
  });

  it('does nothing for a project that is not on the list', () => {
    const other = newProject();
    writeFileSync(join(other.root, NAMES.dataDir, NAMES.project), projectBytes(OTHER_ID));
    const renewed = unwrap(checkActiveProject(other.root));
    unwrap(coverNewAgents(renewed, 'hook', { table: ALL }));
    nothing({}, renewed);
  });

  it('does nothing for a project that was uninstalled, also while its row is on the list', () => {
    unwrap(uninstall(project));
    nothing();
  });

  it('does nothing for a managed project, also one that was listed', () => {
    const record = JSON.parse(readFileSync(join(project.root, NAMES.dataDir, NAMES.project), 'utf8')) as object;
    writeFileSync(join(project.root, NAMES.dataDir, NAMES.project),
      JSON.stringify({ ...record, managed: true, consent_file: join(project.root, 'consent.json') }));
    nothing();
  });

  it('does nothing for an agent that the project turns off', () => {
    const path = join(project.storeDir, 'archive', NAMES.agentsFile);
    const decision = JSON.parse(readFileSync(path, 'utf8')) as object;
    writeFileSync(path, JSON.stringify({ ...decision, off: ['codex', 'kimi-code'] }), { mode: 0o600 });
    expect(Object.keys(setUp())).not.toContain('codex:mcp');
    expect(rows()).toEqual([]);
  });

  it('does nothing with a damaged decision file', () => {
    writeFileSync(join(project.storeDir, 'archive', NAMES.agentsFile), 'damaged', { mode: 0o600 });
    nothing();
  });

  it('changes nothing with an unsafe machine file, and doctor says so', () => {
    chmodSync(join(home, NAMES.machineDir, NAMES.machineFile), 0o644);
    const before = snapshot();
    expect(setUpEntries(project, options())).toEqual(err('UNTRUSTED_FILE'));
    expect(snapshot()).toEqual(before);
    expect(entryNotes(project, options())).toEqual([
      'The machine file is not safe to use, so no entry of another agent is changed.',
    ]);
  });

  it.each([
    ['no HOME', undefined], ['a relative HOME', 'home'], ['a HOME that is not there', '/invented/none'],
    ['the root folder as HOME', '/'],
  ])('does nothing with %s', (_name, value) => {
    const env = { PATH: fakes.dir, ...(value === undefined ? {} : { HOME: value }) };
    expect(unwrap(setUpEntries(project, { env, source: { node, entry }, table: ALL, now: LATER }))).toEqual([]);
    expect(leaveMachine(project, { env, source: { node, entry } })).toEqual(ok([]));
    expect(fakes.calls()).toEqual([]);
  });

  it('gives no command to add an entry when Codex does not say what is there, because its add replaces', () => {
    rmSync(folderOf('kimi-code'), { recursive: true });
    fakes.mode({ getFails: true });
    expect(entryNotes(project, options())).toEqual([]);
  });

  it('adds the entries of Gemini CLI in `.gemini` below the home folder that GEMINI_CLI_HOME names', () => {
    const moved = join(home, 'moved');
    mkdirSync(join(moved, '.gemini'), { recursive: true });
    present('gemini-cli');

    expect(setUp({ vars: { GEMINI_CLI_HOME: moved } })).toMatchObject({ 'gemini-cli:hook': 'added' });
    expect(JSON.parse(readFileSync(join(moved, '.gemini', 'settings.json'), 'utf8')).hooks.SessionStart)
      .toEqual([hookValue('gemini-cli')]);
    expect(existsSync(join(folderOf('gemini-cli'), 'settings.json'))).toBe(false);
  });

  it('reads an empty GEMINI_CLI_HOME as not set', () => {
    present('gemini-cli');

    expect(setUp({ vars: { GEMINI_CLI_HOME: '' } })).toMatchObject({ 'gemini-cli:hook': 'added' });
    expect(existsSync(join(folderOf('gemini-cli'), 'settings.json'))).toBe(true);
  });

  it('knows no place for a variable that is not proven, and none for a bad value', () => {
    present('pi', 'gemini-cli');
    expect(setUp({ vars: { PI_CODING_AGENT_DIR: 'relative', GEMINI_CLI_HOME: 'relative', CODEX_HOME: 'relative', KIMI_CODE_HOME: '' } }))
      .toMatchObject({ 'pi:mcp': 'no-place', 'gemini-cli:mcp': 'no-place', 'gemini-cli:hook': 'no-place',
        'codex:mcp': 'no-place', 'kimi-code:mcp': 'no-place' });
    expect(fakes.calls()).toEqual([]);
    expect(entryNotes(project, options({ vars: { PI_CODING_AGENT_DIR: 'relative' } }))[0]).toBe(
      `Pi has no known settings place, so it gets no entry. To add it, add this to its mcp.json: {"mcpServers":{"archive":${mcpText('pi')}}}`,
    );
  });

  it('adds the entry of Pi in the folder that PI_CODING_AGENT_DIR names', () => {
    const moved = join(home, 'moved');
    mkdirSync(moved, { mode: 0o755 });

    expect(setUp({ vars: { PI_CODING_AGENT_DIR: moved } })).toMatchObject({ 'pi:mcp': 'added' });
    expect(JSON.parse(readFileSync(join(moved, 'mcp.json'), 'utf8'))).toEqual({ mcpServers: { archive: mcpValue('pi') } });
    expect(existsSync(folderOf('pi'))).toBe(false);
  });

  it('names no tool that is inside the project', () => {
    const inside = file(join(project.root, 'tool.js'));
    nothing({ source: { node, entry: inside } });
  });

  it('asks one time before it tries an agent with no row, and not when there is none', () => {
    let asked = 0;
    const mayAdd = () => { asked += 1; return false; };
    expect(setUp({ mayAdd })).toMatchObject({ 'codex:mcp': 'later', 'kimi-code:mcp': 'later' });
    expect(asked).toBe(1);
    expect(fakes.calls()).toEqual([]);
    rmSync(folderOf('codex'), { recursive: true });
    rmSync(folderOf('kimi-code'), { recursive: true });
    setUp({ mayAdd });
    expect(asked).toBe(1);
  });
});

/** The entries of Codex, Kimi Code and Qwen Code, made with a Node that the test can take away. */
const setUpOld = (): string => {
  present('codex', 'kimi-code', 'qwen-code');
  const old = file(join(scratch('old-'), 'node'));
  expect(setUp({ source: { node: old, entry }, path: fakes.dir })).toMatchObject(
    { 'codex:mcp': 'added', 'kimi-code:mcp': 'added', 'qwen-code:mcp': 'added', 'qwen-code:hook': 'added' });
  return old;
};

describe('a row', () => {
  it('with a path that is there costs no program start and no read of the settings file', () => {
    setUpOld();
    for (const key of ['codex', 'kimi-code', 'qwen-code'] as const) writeFileSync(fileOf(key), 'not ours and not JSON');
    const starts = fakes.calls().length;
    expect(setUp()).toMatchObject({ 'codex:mcp': 'kept', 'kimi-code:mcp': 'kept', 'qwen-code:hook': 'kept' });
    expect(fakes.calls()).toHaveLength(starts);
    expect(read('kimi-code')).toBe('not ours and not JSON');
  });

  it('with a Node that is gone is repaired, in the file and in the machine file', () => {
    const old = setUpOld();
    rmSync(old);
    expect(setUp()).toMatchObject({ 'codex:mcp': 'repaired', 'kimi-code:mcp': 'repaired', 'qwen-code:mcp': 'repaired',
      'qwen-code:hook': 'repaired' });
    expect(read('codex')).toBe(codexEntry());
    expect(json('kimi-code').mcpServers.archive).toEqual(mcpValue('kimi-code'));
    expect(json('qwen-code')).toEqual({ mcpServers: { archive: mcpValue('qwen-code') },
      hooks: { SessionStart: [hookValue('qwen-code')] } });
    expect(rows().map(row => row.text)).toEqual([
      mcpText('codex'), mcpText('kimi-code'), mcpText('qwen-code'), JSON.stringify(hookValue('qwen-code')),
    ]);
  });

  it('with a gone entry file is repaired, and the variable comes from the folder of the file', () => {
    const elsewhere = scratch('codex-home-');
    const oldEntry = file(join(scratch('old-'), 'bin.js'));
    expect(setUp({ source: { node, entry: oldEntry }, vars: { CODEX_HOME: elsewhere } })['codex:mcp']).toBe('added');
    rmSync(oldEntry);
    expect(setUp()['codex:mcp']).toBe('repaired');
    expect(fakes.calls().at(-1)?.variables).toEqual({ CODEX_HOME: elsewhere });
    expect(rows()[0]?.text).toBe(JSON.stringify({ ...mcpValue('codex'), env: { CODEX_HOME: elsewhere } }));
  });

  it('keeps a changed value also with a gone path', () => {
    const old = setUpOld();
    rmSync(old);
    writeFileSync(fileOf('codex'), codexEntry(old, 'enabled = false\n'));
    writeFileSync(fileOf('kimi-code'), '{"mcpServers":{"archive":{"command":"mine"}}}');
    const before = [read('codex'), read('kimi-code')];
    expect(setUp()).toMatchObject({ 'codex:mcp': 'not-ours', 'kimi-code:mcp': 'not-ours' });
    expect([read('codex'), read('kimi-code')]).toEqual(before);
  });

  it('whose entry the person took out does not put it back', () => {
    const old = setUpOld();
    writeFileSync(fileOf('codex'), 'a = 1\n');
    writeFileSync(fileOf('kimi-code'), '{"mcpServers":{}}');
    const notes = () => entryNotes(project, options());
    expect(notes()).toEqual(['Codex', 'Kimi Code'].map(product =>
      `The MCP entry of ${product} was taken out. To add it again, run: archive init`));
    rmSync(old);
    expect(setUp()).toMatchObject({ 'codex:mcp': 'taken-out', 'kimi-code:mcp': 'taken-out' });
    expect([read('codex'), read('kimi-code')]).toEqual(['a = 1\n', '{"mcpServers":{}}']);
    expect(rows()).toHaveLength(4);
  });

  it('gets the new text when a repair stopped after the file', () => {
    const old = setUpOld();
    rmSync(old);
    writeFileSync(fileOf('kimi-code'), JSON.stringify({ mcpServers: { archive: mcpValue('kimi-code') } }));
    writeFileSync(fileOf('codex'), codexEntry());
    const before = [read('codex'), read('kimi-code')];
    expect(setUp()).toMatchObject({ 'codex:mcp': 'repaired', 'kimi-code:mcp': 'repaired' });
    expect([read('codex'), read('kimi-code')]).toEqual(before);
    expect(rows()[1]?.text).toBe(mcpText('kimi-code'));
  });

  it('with a gone path waits while its file changed just now', () => {
    const old = setUpOld();
    rmSync(old);
    expect(setUp({ now: () => Date.now() })).toMatchObject({ 'codex:mcp': 'recent', 'kimi-code:mcp': 'recent' });
  });

  it('with a gone path is named by doctor, with no path of a project', () => {
    const old = setUpOld();
    rmSync(old);
    const notes = entryNotes(project, options());
    expect(notes).toContain('The MCP entry of Kimi Code names a program that is gone. The next capture repairs it.');
    expect(notes).toContain('The start hook of Qwen Code names a program that is gone. The next capture repairs it.');
    expect(notes.join('\n').includes(project.root)).toBe(false);
  });
});

describe('an entry that carries the home folder of its agent', () => {
  let moved: string;
  beforeEach(() => { moved = scratch('codex-home-'); });
  const there = () => ({ vars: { CODEX_HOME: moved } });
  const movedConfig = () => join(moved, 'config.toml');
  const config = () => readFileSync(movedConfig(), 'utf8');
  const envLine = (env: object) => `env = ${JSON.stringify(env)}\n`;
  const carrying = (nodePath = node) => codexEntry(nodePath, envLine({ CODEX_HOME: moved }));
  const carryingText = (nodePath = node) => JSON.stringify({ ...mcpValue('codex', nodePath), env: { CODEX_HOME: moved } });

  it('is added with the variable of Codex, which does not give it to our server', () => {
    expect(setUp(there())['codex:mcp']).toBe('added');
    expect(fakes.calls()[1]?.argv).toEqual(
      ['mcp', 'add', 'archive', '--env', `CODEX_HOME=${moved}`, '--', node, entry, 'mcp', '--agent', 'codex']);
    expect(config()).toBe(carrying());
    expect(rows()[0]).toMatchObject({ file: movedConfig(), text: carryingText() });
  });

  it('holds no variable of an agent that gives it to our server, and no variable of another agent', () => {
    const named = (name: string) => scratch(`${name}-home-`);
    const vars = {
      CODEX_HOME: moved, QWEN_HOME: named('qwen'), KIMI_CODE_HOME: named('kimi'), PI_CODING_AGENT_DIR: named('pi'),
      GEMINI_CLI_HOME: named('gemini'),
    };
    mkdirSync(join(vars.GEMINI_CLI_HOME, '.gemini'));
    expect(Object.values(setUp({ vars })).every(state => state === 'added')).toBe(true);
    expect(rows().map(row => [row.agent, row.kind, (JSON.parse(row.text) as { env?: object }).env])).toEqual([
      ['codex', 'mcp', { CODEX_HOME: moved }], ['pi', 'mcp', undefined], ['kimi-code', 'mcp', undefined],
      ['qwen-code', 'mcp', undefined], ['qwen-code', 'hook', undefined], ['gemini-cli', 'mcp', undefined],
      ['gemini-cli', 'hook', undefined],
    ]);
  });

  it.each<[string, () => string]>([
    ['no variable', () => codexEntry()],
    ['another value', () => codexEntry(node, envLine({ CODEX_HOME: home }))],
    ['another variable', () => codexEntry(node, envLine({ OTHER_HOME: moved }))],
    ['a second variable', () => codexEntry(node, envLine({ CODEX_HOME: moved, OTHER_HOME: moved }))],
  ])('is not ours, with %s, where this environment gives one', (_name, content) => {
    writeFileSync(movedConfig(), content());
    expect(setUp(there())['codex:mcp']).toBe('not-ours');
    expect([config(), rows()]).toEqual([content(), []]);
  });

  it('is not ours with a variable that this environment does not give', () => {
    present('codex');
    writeFileSync(fileOf('codex'), codexEntry(node, envLine({ CODEX_HOME: moved })));
    expect(setUp()['codex:mcp']).toBe('not-ours');
    expect(rows()).toEqual([]);
  });

  it('gets its row and no other write when it is what we would write', () => {
    writeFileSync(movedConfig(), carrying());
    expect(setUp(there())['codex:mcp']).toBe('adopted');
    expect([config(), rows()[0]?.text]).toEqual([carrying(), carryingText()]);
  });

  it('is repaired after a gone path by a run with no variable, and keeps the variable', () => {
    const old = file(join(scratch('old-'), 'node'));
    expect(setUp({ ...there(), source: { node: old, entry } })['codex:mcp']).toBe('added');
    rmSync(old);
    expect(setUp()['codex:mcp']).toBe('repaired');
    expect([config(), rows()[0]?.text]).toEqual([carrying(), carryingText()]);
  });

  it('gets the new text when a repair stopped after the file', () => {
    const old = file(join(scratch('old-'), 'node'));
    expect(setUp({ ...there(), source: { node: old, entry } })['codex:mcp']).toBe('added');
    rmSync(old);
    writeFileSync(movedConfig(), carrying());
    expect(setUp()['codex:mcp']).toBe('repaired');
    expect([config(), rows()[0]?.text]).toEqual([carrying(), carryingText()]);
  });

  it('is removed by a run with no variable', () => {
    setUp(there());
    expect(config()).toBe(carrying());
    expect(unwrap(leaveMachine(project, options()))).toEqual([]);
    expect([config().includes('mcp_servers'), rows()]).toEqual([false, []]);
  });

  it('stays at a removal and at a repair when its value was changed', () => {
    const old = file(join(scratch('old-'), 'node'));
    expect(setUp({ ...there(), source: { node: old, entry } })['codex:mcp']).toBe('added');
    const changed = codexEntry(old, envLine({ CODEX_HOME: home }));
    writeFileSync(movedConfig(), changed);
    rmSync(old);
    expect(setUp()['codex:mcp']).toBe('not-ours');
    expect(unwrap(leaveMachine(project, options()))).toEqual(
      [`The MCP entry of Codex in ${movedConfig()} was changed, so it stays.`]);
    expect(config()).toBe(changed);
  });

  it('is put back at init with the variable', () => {
    setUp(there());
    writeFileSync(movedConfig(), 'a = 1\n');
    expect(setUp({ ...there(), putBack: true, noWait: true })['codex:mcp']).toBe('added');
    expect(config()).toBe(`a = 1\n${carrying()}`);
  });

  it('is known by doctor, which names the variable in the command to add it by hand', () => {
    const report = () => entryReport(project, options(there()));
    expect(entryNotes(project, options({ ...there(), path: empty }))).toEqual([
      `Codex has no entry of this tool. To add it, run: codex mcp add archive --env CODEX_HOME='${moved}' -- ` +
      `'${node}' '${entry}' mcp --agent codex`,
    ]);
    writeFileSync(movedConfig(), carrying());
    expect(report().words['codex']).toEqual({ mcp: 'ours' });
    setUp(there());
    expect(report().words['codex']).toEqual({ mcp: 'ours' });
  });
});

describe('a backup that no row names', () => {
  it('is named by doctor with its path', () => {
    present('kimi-code');
    writeFileSync(backupOf('kimi-code'), 'old', { mode: 0o600 });
    expect(entryNotes(project, options())).toEqual([
      `A backup that no entry names stays, and it can stop a new entry. If you do not need it, move it away: ${
        backupOf('kimi-code')}`,
    ]);
  });

  it.each(['pi', 'qwen-code', 'gemini-cli'] as const)('stops a new entry of %s, and no byte changes', key => {
    present(key);
    writeFileSync(fileOf(key), '{}\n');
    writeFileSync(backupOf(key), '{"theme":"older"}\n', { mode: 0o600 });
    const before = snapshot();
    expect(setUp()[`${key}:mcp`]).toBe('no-way');
    expect(snapshot()).toEqual(before);
    expect([rows(), fakes.calls()]).toEqual([[], []]);
  });

  it('gives no line for an agent that is not active', () => {
    present('kimi-code');
    writeFileSync(backupOf('kimi-code'), 'old', { mode: 0o600 });
    expect(entryNotes(project, options({ table: CLAUDE_ONLY }))).toEqual([]);
  });
});

describe('a settings file with a comment', () => {
  it.each([
    ['pi', 'Pi', ['mcp']], ['kimi-code', 'Kimi Code', ['mcp']],
    ['qwen-code', 'Qwen Code', ['mcp', 'hook']], ['gemini-cli', 'Gemini CLI', ['mcp', 'hook']],
  ] as const)('gets no entry of %s, keeps each byte, and the person is told to add it', (key, product, kinds) => {
    present(key);
    writeFileSync(fileOf(key), '// Mine.\n{\n  "theme": "dark"\n}\n');
    const before = snapshot();

    const outcomes = setUp();

    expect.soft(outcomes).toMatchObject(Object.fromEntries(kinds.map(kind => [`${key}:${kind}`, 'no-way'])));
    // The snapshot holds each file of the home with its bytes, so a backup would be one more.
    expect.soft([snapshot(), rows(), fakes.calls()]).toEqual([before, [], []]);
    expect.soft(entryNotes(project, options())).toEqual(kinds.map(kind => (kind === 'mcp'
      ? `${product} has no entry of this tool. To add it, add this to ${fileOf(key)}: {"mcpServers":{"archive":${mcpText(key)}}}`
      : `${product} has no start hook of this tool. To add it, add this to hooks.SessionStart in ${fileOf(key)}: ${
        JSON.stringify(hookValue(key))}`)));
  });
});

describe('an entry that the person took out, at init', () => {
  const putBack = (over: Parameters<typeof options>[0] = {}) => setUp({ putBack: true, ...over });
  const kimiBefore = '{\n  "theme": "dark"\n}\n';
  /** An entry in Codex, in Kimi Code and both of Qwen Code. */
  const made = (): void => {
    present('codex', 'kimi-code', 'qwen-code');
    writeFileSync(fileOf('codex'), 'a = 1\n');
    writeFileSync(fileOf('kimi-code'), kimiBefore);
    putBack();
  };

  it('is put back in a file and by a program, with one row for each, and the name of the backup stays', () => {
    made();
    const before = rows();
    writeFileSync(fileOf('codex'), 'a = 1\n');
    writeFileSync(fileOf('kimi-code'), kimiBefore);

    expect(putBack()).toMatchObject({ 'codex:mcp': 'added', 'kimi-code:mcp': 'added', 'qwen-code:mcp': 'kept' });

    expect(read('codex')).toBe(`a = 1\n${codexEntry()}`);
    expect(json('kimi-code')).toEqual({ theme: 'dark', mcpServers: { archive: mcpValue('kimi-code') } });
    expect(rows()).toEqual(before);
    expect(rows().find(row => row.agent === 'kimi-code')?.backup).toBe(backupOf('kimi-code'));
  });

  it('is put back in a settings file that was deleted, and the name of the backup stays', () => {
    made();
    rmSync(fileOf('kimi-code'));

    expect(putBack()['kimi-code:mcp']).toBe('added');

    expect(rows().filter(row => row.agent === 'kimi-code')).toEqual([expect.objectContaining({ backup: backupOf('kimi-code') })]);
  });

  it('puts the start hook back next to an MCP entry that was changed, which stays byte for byte', () => {
    made();
    writeFileSync(fileOf('qwen-code'), '{"mcpServers":{"archive":{"command":"mine"}}}');

    expect(putBack()).toMatchObject({ 'qwen-code:mcp': 'not-ours', 'qwen-code:hook': 'added' });

    expect(read('qwen-code').startsWith('{"mcpServers":{"archive":{"command":"mine"}}')).toBe(true);
    expect(json('qwen-code').hooks.SessionStart).toEqual([hookValue('qwen-code')]);
    expect(rows().filter(row => row.agent === 'qwen-code')).toHaveLength(2);
  });

  it('puts the MCP entry back next to a start hook that was changed, which stays byte for byte', () => {
    made();
    const settings = json('qwen-code');
    settings.hooks.SessionStart[0].hooks[0].timeout = 5;
    delete settings.mcpServers.archive;
    writeFileSync(fileOf('qwen-code'), JSON.stringify(settings));

    expect(putBack()).toMatchObject({ 'qwen-code:mcp': 'added', 'qwen-code:hook': 'not-ours' });

    expect(json('qwen-code').hooks).toEqual(settings.hooks);
    expect(json('qwen-code').mcpServers.archive).toEqual(mcpValue('qwen-code'));
  });

  it('leaves a changed entry of the program as it is', () => {
    made();
    writeFileSync(fileOf('codex'), codexEntry(node, 'enabled = false\n'));
    const before = read('codex');

    expect(putBack()['codex:mcp']).toBe('not-ours');

    expect(read('codex')).toBe(before);
  });

  it('is put back with the paths of now when a path of the old entry is gone', () => {
    const old = file(join(scratch('old-'), 'node'));
    present('kimi-code');
    putBack({ source: { node: old, entry } });
    rmSync(old);
    writeFileSync(fileOf('kimi-code'), '{"mcpServers":{}}');

    expect(putBack()['kimi-code:mcp']).toBe('added');

    expect(rows().map(row => row.text)).toEqual([mcpText('kimi-code')]);
  });

  it('keeps each entry that is there, with no byte changed', () => {
    made();
    const before = [snapshot(), rows()];

    expect(putBack()).toMatchObject(
      { 'codex:mcp': 'kept', 'kimi-code:mcp': 'kept', 'qwen-code:mcp': 'kept', 'qwen-code:hook': 'kept' });

    expect([snapshot(), rows()]).toEqual(before);
  });

  it('keeps the old row and puts nothing back when the settings folder is another one now', () => {
    made();
    writeFileSync(fileOf('codex'), 'a = 1\n');
    const elsewhere = scratch('codex-home-');
    const before = rows();

    expect(putBack({ vars: { CODEX_HOME: elsewhere } })['codex:mcp']).toBe('kept');

    expect([read('codex'), existsSync(join(elsewhere, 'config.toml')), rows()]).toEqual(['a = 1\n', false, before]);
  });

  it('asks the person for the agent whose program is gone', () => {
    made();
    writeFileSync(fileOf('codex'), 'a = 1\n');

    expect(putBack({ path: empty })['codex:mcp']).toBe('no-way');

    expect(read('codex')).toBe('a = 1\n');
  });

  it('is not put back by a worker, which does not set the option', () => {
    made();
    writeFileSync(fileOf('codex'), 'a = 1\n');
    writeFileSync(fileOf('kimi-code'), kimiBefore);
    const before = snapshot();

    expect(setUp()).toMatchObject({ 'codex:mcp': 'kept', 'kimi-code:mcp': 'kept' });

    expect(snapshot()).toEqual(before);
  });
});

describe('two runs of two projects at the same time', () => {
  const child = fileURLToPath(new URL('../../../tests/helpers/entries-child.ts', import.meta.url));
  /** The second run gets this long to finish while the first one is in its change. It is below the wait for the lock. */
  const HELD_MS = 1_000;

  it('hold no lock of the machine file while a program of an agent runs', () => {
    present('codex');
    const other = { agent: 'kimi-code', kind: 'mcp', way: 'insert', file: '/invented/a.json', text: '{}', backup: null } as const;
    const writes: boolean[] = [];
    // A write of another row needs the lock, so it fails when the run holds it.
    expect(setUp({ onProgram: () => writes.push(setEntry(other, home).ok) })['codex:mcp']).toBe('added');
    expect(writes).toEqual([true, true, true]);
  });

  it.each<[string, string | undefined]>([
    ['a settings file that is there', '{"theme":"dark"}\n'],
    ['no settings file', undefined],
  ])('leave the MCP entry, the start hook and both rows, with %s', async (_name, before) => {
    present('qwen-code');
    if (before !== undefined) writeFileSync(fileOf('qwen-code'), before);
    const other = newProject();
    writeFileSync(join(other.root, NAMES.dataDir, NAMES.project), projectBytes(OTHER_ID));
    const second = unwrap(checkActiveProject(other.root));
    unwrap(coverNewAgents(second, 'hook', { table: ALL }));
    unwrap(listProject(second, home));
    const barrier = makeBarrier();
    made.push(barrier);
    const start = (name: string, root: string) => spawnReadyChild(
      process.execPath, [child, home, root, node, entry, barrier, name], 'ready\n', home, BARRIER_CHILD_KILL_MS);

    const one = start('first', project.root);
    await waitForReach(barrier, 'first');
    const two = start('second', other.root);
    expect(await two.ready).toBe(true);
    await Promise.race([two.exit, new Promise(done => setTimeout(done, HELD_MS))]);
    release(barrier, 'first');
    expect([await one.exit, await two.exit]).toEqual([0, 0]);

    const outcomes = ['first', 'second']
      .flatMap(name => JSON.parse(readFileSync(join(barrier, `${name}.json`), 'utf8')) as EntryOutcome[]);
    expect(outcomes.filter(outcome => outcome.state !== 'added' && outcome.state !== 'kept')).toEqual([]);
    expect(json('qwen-code')).toEqual({
      ...(before === undefined ? {} : { theme: 'dark' }),
      mcpServers: { archive: mcpValue('qwen-code') }, hooks: { SessionStart: [hookValue('qwen-code')] },
    });
    expect(rows().map(row => `${row.kind} ${row.text}`).sort()).toEqual(
      [`hook ${JSON.stringify(hookValue('qwen-code'))}`, `mcp ${mcpText('qwen-code')}`]);
    if (before !== undefined) {
      expect(readFileSync(backupOf('qwen-code'), 'utf8')).toBe(before);
      expect(rows().map(row => row.backup)).toEqual([backupOf('qwen-code'), backupOf('qwen-code')]);
    }
  });
});

describe('the removal of the last project', () => {
  const leave =(p = project, over: Parameters<typeof options>[0] = {}) => unwrap(leaveMachine(p, options(over)));
  const full = (): void => {
    present('codex', 'kimi-code', 'qwen-code');
    writeFileSync(fileOf('codex'), 'a = 1\n');
    writeFileSync(fileOf('kimi-code'), '{"theme":"dark"}\n');
    writeFileSync(fileOf('qwen-code'), '{\n  "theme": "dark"\n}\n');
    expect(setUp({ path: fakes.dir })).toMatchObject(
      { 'codex:mcp': 'added', 'kimi-code:mcp': 'added', 'qwen-code:hook': 'added' });
  };
  const second = (): ProjectRef => {
    const other = newProject();
    writeFileSync(join(other.root, NAMES.dataDir, NAMES.project), projectBytes(OTHER_ID));
    return unwrap(checkActiveProject(other.root));
  };

  it('keeps each entry while another project is listed', () => {
    full();
    const other = second();
    unwrap(listProject(other, home));
    const before = [read('codex'), read('kimi-code'), read('qwen-code')];
    expect(leave()).toEqual([]);
    expect([read('codex'), read('kimi-code'), read('qwen-code')]).toEqual(before);
    expect(rows()).toHaveLength(4);
    expect(leave(other)).toEqual([]);
    expect(rows()).toEqual([]);
  });

  it('removes each entry that is ours, then the backups and the rows', () => {
    full();
    expect(leave()).toEqual([]);
    expect(read('codex')).toBe('a = 1\n');
    expect(json('kimi-code')).toEqual({ theme: 'dark', mcpServers: {} });
    expect(json('qwen-code')).toEqual({ theme: 'dark', mcpServers: {}, hooks: { SessionStart: [] } });
    expect(rows()).toEqual([]);
    expect([existsSync(backupOf('kimi-code')), existsSync(backupOf('qwen-code'))]).toEqual([false, false]);
    expect(fakes.calls().slice(-3).map(call => call.argv[1])).toEqual(['get', 'remove', 'get']);
  });

  it('keeps a changed entry and its backup, names both and drops the row', () => {
    full();
    writeFileSync(fileOf('codex'), codexEntry(node, 'enabled = false\n'));
    writeFileSync(fileOf('kimi-code'), '{"mcpServers":{"archive":{"command":"mine"}}}');
    const settings = json('qwen-code');
    settings.hooks.SessionStart[0].hooks[0].timeout = 5;
    writeFileSync(fileOf('qwen-code'), JSON.stringify(settings));
    const codex = read('codex');
    expect(leave()).toEqual([
      `The MCP entry of Codex in ${fileOf('codex')} was changed, so it stays.`,
      `The MCP entry of Kimi Code in ${fileOf('kimi-code')} was changed, so it stays.`,
      `A backup stays: ${backupOf('kimi-code')}`,
      `The start hook of Qwen Code in ${fileOf('qwen-code')} was changed, so it stays.`,
      `A backup stays: ${backupOf('qwen-code')}`,
    ]);
    expect(read('codex')).toBe(codex);
    expect(json('kimi-code')).toEqual({ mcpServers: { archive: { command: 'mine' } } });
    expect(rows()).toEqual([]);
  });

  it('keeps the backup of a settings file that is gone or does not parse', () => {
    full();
    rmSync(fileOf('kimi-code'));
    writeFileSync(fileOf('qwen-code'), '{ // mine\n}');
    expect(leave()).toEqual([
      `A backup stays: ${backupOf('kimi-code')}`,
      `The MCP entry of Qwen Code in ${fileOf('qwen-code')} can not be removed now, so it stays.`,
      `The start hook of Qwen Code in ${fileOf('qwen-code')} can not be removed now, so it stays.`,
      `A backup stays: ${backupOf('qwen-code')}`,
    ]);
    expect(rows().map(row => row.agent)).toEqual(['qwen-code', 'qwen-code']);
    expect(existsSync(backupOf('kimi-code'))).toBe(true);
  });

  it('keeps the entry and the row of Codex without its program', () => {
    full();
    expect(leave(project, { path: empty })).toEqual([
      `The MCP entry of Codex in ${fileOf('codex')} can not be removed now, so it stays.`,
    ]);
    expect(rows().map(row => row.agent)).toEqual(['codex']);
  });

  it('stops at a failed removal, keeps the row and finishes in a second run', () => {
    full();
    fakes.mode({ removeFails: true });
    expect(leaveMachine(project, options())).toEqual(err('IO_ERROR'));
    expect(rows().map(row => row.agent)).toContain('codex');
    fakes.mode({});
    expect(leave()).toEqual([]);
    expect(rows()).toEqual([]);
  });

  it('stops when a project is listed again before a removal', () => {
    full();
    const other = second();
    expect(leave(project, { onProgram: () => { unwrap(listProject(other, home)); } })).toEqual([]);
    expect(read('codex')).toBe(`a = 1\n${codexEntry()}`);
    expect(rows()).toHaveLength(4);
    expect(json('kimi-code').mcpServers.archive).toEqual(mcpValue('kimi-code'));
  });

  it('removes the entries of an agent that is not active any more', () => {
    full();
    expect(leave(project, { table: CLAUDE_ONLY })).toEqual([]);
    expect(rows()).toEqual([]);
  });

  it('gives one note for an unsafe machine file, and changes nothing', () => {
    full();
    chmodSync(join(home, NAMES.machineDir, NAMES.machineFile), 0o644);
    const before = snapshot();
    expect(leave()).toEqual(['The machine file is not safe to use, so no entry of another agent is changed.']);
    expect(snapshot()).toEqual(before);
  });

  it('makes no folder with no machine file', () => {
    rmSync(join(home, NAMES.machineDir), { recursive: true });
    expect(leaveMachine(project, options())).toEqual(ok([]));
    expect(readdirSync(home)).toEqual([]);
  });

  it('keeps a row of a file that is a link', () => {
    present('kimi-code');
    expect(setUp()['kimi-code:mcp']).toBe('added');
    renameSync(fileOf('kimi-code'), join(home, 'target.json'));
    symlinkSync(join(home, 'target.json'), fileOf('kimi-code'));
    expect(leave()).toEqual([`The MCP entry of Kimi Code in ${fileOf('kimi-code')} can not be removed now, so it stays.`]);
    expect(rows()).toHaveLength(1);
  });

  it('keeps a row that another version wrote in a way that this one does not know', () => {
    unwrap(setEntry({ agent: 'copilot-cli', kind: 'hook', way: 'file', file: join(home, 'own.json'), text: '{}', backup: null }, home));
    expect(leave()).toEqual([`The start hook of Copilot CLI in ${join(home, 'own.json')} can not be removed now, so it stays.`]);
    expect(rows()).toHaveLength(1);
  });
});

describe('a linked worktree of the project', () => {
  let repo: ProjectRef;
  let linked: string;
  let tool: string;
  beforeEach(() => {
    const root = initializedRoot(true);
    runGit(root, ['commit', '--allow-empty', '-m', 'first']);
    linked = `${root}-linked`;
    made.push(root, linked);
    runGit(root, ['worktree', 'add', linked]);
    repo = unwrap(checkActiveProject(root));
    unwrap(install(repo));
    unwrap(coverNewAgents(repo, 'hook', { table: ALL }));
    unwrap(unlistProject(project, home));
    unwrap(listProject(repo, home));
    tool = file(join(linked, 'tool.js'));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  const noGit = (): void => { vi.stubEnv('PATH', ''); };
  const MOVED = { PI_CODING_AGENT_DIR: 'invented/pi' };

  it('gives no program, also when its folder is at the front of the search path', () => {
    present('codex');
    const bin = join(linked, 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    const marker = join(home, 'started');
    file(join(bin, 'codex'), `#!/bin/sh\n: > '${marker}'\nexit 1\n`);
    expect(setUp({ path: `${bin}:${fakes.dir}` }, repo)['codex:mcp']).toBe('added');
    expect([existsSync(marker), fakes.calls().length > 0]).toEqual([false, true]);
  });

  it.each<[string, () => SetupOptions['source']]>([
    ['the cli entry', () => ({ node, entry: tool })],
    ['the node binary', () => ({ node: tool, entry })],
  ])('gives no entry when %s is in it', (_name, source) => {
    present('codex', 'kimi-code');
    expect(setUp({ source: source() }, repo)).toMatchObject({ 'codex:mcp': 'no-way', 'kimi-code:mcp': 'no-way' });
    expect([fakes.calls(), existsSync(fileOf('codex')), existsSync(fileOf('kimi-code')), rows()]).toEqual([[], false, false, []]);
    expect(entryNotes(repo, options({ source: source(), vars: MOVED }))).toEqual([]);
  });

  it('asks Git one time in a run, and not at all when each row is complete', () => {
    present('codex', 'kimi-code', 'qwen-code');
    const asked = vi.spyOn(gitModule, 'workFoldersOf');
    expect(setUp({}, repo)).toMatchObject({ 'codex:mcp': 'added', 'kimi-code:mcp': 'added', 'qwen-code:hook': 'added' });
    expect(asked).toHaveBeenCalledTimes(1);
    expect(setUp({}, repo)).toMatchObject({ 'codex:mcp': 'kept', 'kimi-code:mcp': 'kept', 'qwen-code:hook': 'kept' });
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('gives no entry and starts no program when Git gives no answer', () => {
    present('codex', 'kimi-code');
    const outcomes = unwrap(setUpEntries(repo, options({ mayAdd: () => { noGit(); return true; } })));
    expect(outcomes.filter(outcome => outcome.agent === 'codex' || outcome.agent === 'kimi-code'))
      .toEqual(['codex', 'kimi-code'].map(agent => ({ agent, kind: 'mcp', state: 'failed', code: 'GIT_FAILED' })));
    expect([fakes.calls(), existsSync(fileOf('codex')), existsSync(fileOf('kimi-code'))]).toEqual([[], false, false]);
  });

  it('keeps the entry of a program at a removal when Git gives no answer, and names no line that it can not prove', () => {
    present('codex', 'kimi-code');
    expect(setUp({}, repo)).toMatchObject({ 'codex:mcp': 'added', 'kimi-code:mcp': 'added' });
    // A bad value of the variable of Pi asks for a line that names our paths.
    expect(entryNotes(repo, options({ vars: MOVED }))).toEqual([expect.stringContaining('To add it')]);
    const starts = fakes.calls().length;
    noGit();
    expect(entryNotes(repo, options({ vars: MOVED }))).toEqual([]);
    expect(unwrap(leaveMachine(repo, options()))).toEqual([
      `The MCP entry of Codex in ${fileOf('codex')} can not be removed now, so it stays.`,
    ]);
    expect([fakes.calls().length, rows().map(one => one.agent)]).toEqual([starts, ['codex']]);
  });
});

describe('a project that stops being served during a set up', () => {
  /** Run `act` one time, before the program start with this number. */
  const atStart = (number: number, act: () => void) => {
    let started = 0;
    return (): void => { if (++started === number) act(); };
  };
  const goes = (): void => { unwrap(uninstall(project)); };
  const listedRoots = (): readonly string[] => {
    const machine = unwrap(readMachineFile(home));
    return machine.state === 'valid' ? machine.file.projects.map(listed => listed.root) : [];
  };
  const turnOff = (...off: string[]): void => {
    const path = join(project.storeDir, 'archive', NAMES.agentsFile);
    const decision = JSON.parse(readFileSync(path, 'utf8')) as object;
    writeFileSync(path, JSON.stringify({ ...decision, off }), { mode: 0o600 });
  };

  it.each<[Key, () => Partial<SetupOptions>]>([
    // Codex looks with its program first. Qwen Code has no such look, so the uninstall runs before its file is read.
    ['codex', () => ({ onProgram: atStart(1, goes) })],
    ['qwen-code', () => ({ mayAdd: () => { goes(); return true; } })],
  ])('starts no add of %s after an uninstall that runs during its work', (key, during) => {
    present(key);
    expect(setUp(during())[`${key}:mcp`]).toBe('later');
    expect(fakes.calls().filter(call => call.argv[1] === 'add')).toEqual([]);
    expect([existsSync(fileOf(key)), rows()]).toEqual([false, []]);
  });

  /** A person edits the machine file. Our own writers wait for the set up, so only such an edit can come here. */
  const takenOffByHand = (): void => {
    const path = join(home, NAMES.machineDir, NAMES.machineFile);
    const machine = JSON.parse(readFileSync(path, 'utf8')) as object;
    writeFileSync(path, `${JSON.stringify({ ...machine, projects: [] })}\n`, { mode: 0o600 });
  };

  it.each([
    ['is uninstalled', (): void => { unwrap(uninstall(project)); }],
    ['is taken off the list by hand', takenOffByHand],
  ])('writes no insert when the project %s before the rename, and keeps no backup', (_name, act) => {
    present('kimi-code');
    writeFileSync(fileOf('kimi-code'), '{"theme":"dark"}\n');
    expect(setUp({ afterParse: act })['kimi-code:mcp']).toBe('later');
    expect([read('kimi-code'), existsSync(backupOf('kimi-code')), rows()]).toEqual(['{"theme":"dark"}\n', false, []]);
  });

  it('makes no new settings file after an uninstall', () => {
    present('kimi-code');
    expect(setUp({ afterParse: goes })['kimi-code:mcp']).toBe('later');
    expect([readdirSync(folderOf('kimi-code')), rows()]).toEqual([[], []]);
  });

  it('writes no repair in a file after an uninstall', () => {
    present('kimi-code');
    const old = file(join(scratch('old-'), 'node'));
    expect(setUp({ source: { node: old, entry } })['kimi-code:mcp']).toBe('added');
    rmSync(old);
    const before = read('kimi-code');
    const row = rows();
    expect(setUp({ afterParse: goes })['kimi-code:mcp']).toBe('later');
    expect([read('kimi-code'), rows()]).toEqual([before, row]);
  });

  it('starts no repair by a program after an uninstall', () => {
    present('codex');
    const old = file(join(scratch('old-'), 'node'));
    expect(setUp({ source: { node: old, entry } })['codex:mcp']).toBe('added');
    rmSync(old);
    const before = read('codex');
    expect(setUp({ onProgram: atStart(1, goes) })['codex:mcp']).toBe('later');
    expect(read('codex')).toBe(before);
    expect(fakes.calls().filter(call => call.argv[1] === 'add')).toHaveLength(1);
  });

  it('writes nothing for an agent that is turned off during the work on an earlier one', () => {
    present('codex', 'kimi-code');
    expect(setUp({ onProgram: atStart(1, () => turnOff('kimi-code')) }))
      .toMatchObject({ 'codex:mcp': 'added', 'kimi-code:mcp': 'later' });
    expect([existsSync(fileOf('kimi-code')), rows().map(row => row.agent)]).toEqual([false, ['codex']]);
  });

  it('takes its new entry out again when the project is uninstalled during the add', () => {
    present('codex');
    writeFileSync(fileOf('codex'), 'a = 1\n');
    // The second start is the add.
    setUp({ onProgram: atStart(2, goes) });
    expect([read('codex').includes('mcp_servers'), rows(), listedRoots()]).toEqual([false, [], []]);
  });

  it('takes its repaired entry out again when the project is uninstalled during the repair', () => {
    present('codex');
    const old = file(join(scratch('old-'), 'node'));
    expect(setUp({ source: { node: old, entry } })['codex:mcp']).toBe('added');
    rmSync(old);
    setUp({ onProgram: atStart(2, goes) });
    expect([read('codex').includes('mcp_servers'), rows(), listedRoots()]).toEqual([false, [], []]);
  });

  it('keeps the new entry while another project is listed', () => {
    present('codex');
    const other = newProject();
    writeFileSync(join(other.root, NAMES.dataDir, NAMES.project), projectBytes(OTHER_ID));
    unwrap(listProject(unwrap(checkActiveProject(other.root)), home));
    setUp({ onProgram: atStart(2, goes) });
    expect([read('codex'), rows().length, listedRoots()]).toEqual([codexEntry(), 1, [other.root]]);
  });
});

const OPENCODE_ONLY = fixedTable('opencode');
const ocDir = (): string => join(home, '.config/opencode');
const ocFile = (name = 'opencode.json'): string => join(ocDir(), name);
const ocValue = (nodePath = node) =>
  ({ type: 'local', command: [nodePath, entry, 'mcp', '--agent', 'opencode'], enabled: true });
const ocText = (nodePath = node): string => JSON.stringify(ocValue(nodePath));
const ocLine = (file: string): string => `add this to ${file}: {"mcp":{"archive":${ocText()}}}`;
const ocRun = (over: Parameters<typeof options>[0] = {}) => setUp({ table: OPENCODE_ONLY, ...over });
const ocReport = (over: Parameters<typeof options>[0] = {}) => entryReport(project, options({ table: OPENCODE_ONLY, ...over }));
const ocWrite = (text: string, name = 'opencode.json'): void => {
  mkdirSync(ocDir(), { recursive: true, mode: 0o755 });
  writeFileSync(ocFile(name), text);
};
const ocRead = (name = 'opencode.json'): string => readFileSync(ocFile(name), 'utf8');
const leaveAll = (over: Parameters<typeof options>[0] = {}, p = project) => unwrap(leaveMachine(p, options(over)));
const goneNode = (): string => file(join(scratch('old-'), 'node'));
const NOT_OURS = 'OpenCode has an MCP entry named archive that is not ours. It stays as it is.';

/** A file of a person with comments and commas after last items, and the same file with our entry. */
const PERSONAL = [
  '// My settings.',
  '{',
  '  "$schema": "https://opencode.ai/config.json", // keep',
  '  "mcp": {',
  '    /* my server */',
  '    "other": { "type": "local", "command": ["x"], },',
  '  },',
  '  "theme": "dark",',
  '}',
  '',
].join('\n');
const withOurs = (): string => PERSONAL.replace('["x"], },\n', `["x"], },\n    "archive": ${ocText()},\n`);

describe('the entry of OpenCode', () => {
  it('is inserted in a new private opencode.json', () => {
    mkdirSync(ocDir(), { recursive: true });
    expect(ocRun()).toEqual({ 'opencode:mcp': 'added' });
    expect(JSON.parse(ocRead())).toEqual({ mcp: { archive: ocValue() } });
    expect(statSync(ocFile()).mode & 0o777).toBe(0o600);
    expect(rows()).toEqual([
      { agent: 'opencode', kind: 'mcp', way: 'insert', file: ocFile(), text: ocText(), backup: null },
    ]);
    expect(fakes.calls()).toEqual([]);
  });

  it('keeps the comments, the order and the form of the file, and the removal gives each byte back', () => {
    ocWrite(PERSONAL);
    expect(ocRun()).toEqual({ 'opencode:mcp': 'added' });
    expect(ocRead()).toBe(withOurs());
    expect(readFileSync(`${ocFile()}.archive-backup`, 'utf8')).toBe(PERSONAL);
    expect(ocReport().words).toEqual({ opencode: { mcp: 'ours' } });

    expect(leaveAll({ table: OPENCODE_ONLY })).toEqual([]);
    expect([ocRead(), existsSync(`${ocFile()}.archive-backup`), rows()]).toEqual([PERSONAL, false, []]);
  });

  it('goes into opencode.jsonc when there is no opencode.json, and its row keeps that file', () => {
    ocWrite('{ /* mine */ }\n', 'opencode.jsonc');
    expect(ocRun()).toEqual({ 'opencode:mcp': 'added' });
    expect(rows()[0]?.file).toBe(ocFile('opencode.jsonc'));
    expect(existsSync(ocFile())).toBe(false);

    writeFileSync(ocFile(), '{}\n');
    expect(ocRun({ putBack: true })).toEqual({ 'opencode:mcp': 'kept' });
    expect([ocRead(), rows().length]).toEqual(['{}\n', 1]);
  });

  it('is put back in the file of its row, and in no second file when the person moved it', () => {
    ocWrite('{}\n', 'opencode.jsonc');
    ocRun();
    writeFileSync(ocFile('opencode.jsonc'), '{}\n');
    writeFileSync(ocFile(), '{}\n');
    expect(ocRun({ putBack: true })).toEqual({ 'opencode:mcp': 'added' });
    expect([ocRead(), rows().map(row => row.file)]).toEqual(['{}\n', [ocFile('opencode.jsonc')]]);

    writeFileSync(ocFile(), ocRead('opencode.jsonc'));
    rmSync(ocFile('opencode.jsonc'));
    const before = snapshot();
    expect(ocRun({ putBack: true })).toEqual({ 'opencode:mcp': 'kept' });
    expect(snapshot()).toEqual(before);
  });

  it.each<[string, () => NodeJS.ProcessEnv, () => string]>([
    ['OPENCODE_CONFIG_DIR', () => ({ OPENCODE_CONFIG_DIR: join(home, 'own'), XDG_CONFIG_HOME: join(home, 'xdg') }),
      () => join(home, 'own')],
    ['XDG_CONFIG_HOME', () => ({ OPENCODE_CONFIG_DIR: '', XDG_CONFIG_HOME: join(home, 'xdg') }),
      () => join(home, 'xdg/opencode')],
    ['neither, when both are empty', () => ({ OPENCODE_CONFIG_DIR: '', XDG_CONFIG_HOME: '' }), ocDir],
  ])('goes into the folder that %s names', (_name, vars, folder) => {
    mkdirSync(folder(), { recursive: true });
    expect(ocRun({ vars: vars() })).toEqual({ 'opencode:mcp': 'added' });
    expect(rows()[0]?.file).toBe(join(folder(), 'opencode.json'));
  });

  it.each(['OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME'])('has no place with a bad value of %s', name => {
    mkdirSync(ocDir(), { recursive: true });
    expect(ocRun({ vars: { [name]: 'not/absolute' } })).toEqual({ 'opencode:mcp': 'no-place' });
    expect([readdirSync(ocDir()), rows()]).toEqual([[], []]);
    expect(ocReport({ vars: { [name]: 'not/absolute' } }).notes).toEqual([
      `OpenCode has no known settings place, so it gets no entry. To add it, ${ocLine('its opencode.json')}`,
    ]);
  });

  const OTHERS = '{"mcp":{"archive":{"type":"local","command":["mine"]}}}';
  const SERVERS = '{"mcp":{"servers":{"archive":{"type":"local","command":["mine"]}}}}';

  it.each([
    ['config.json', OTHERS], ['opencode.json', OTHERS], ['opencode.jsonc', OTHERS],
    ['config.json', SERVERS], ['opencode.json', SERVERS], ['opencode.jsonc', SERVERS],
  ])('is not made when %s holds another server named archive: %s', (name, content) => {
    ocWrite(content, name);
    const before = snapshot();
    expect(ocRun()).toEqual({ 'opencode:mcp': 'not-ours' });
    expect([snapshot(), rows()]).toEqual([before, []]);
    expect(ocReport()).toEqual({ words: { opencode: { mcp: 'not-ours' } }, notes: [NOT_OURS] });
  });

  /** Our entry in the newer form, as a person adds it from the line of doctor. */
  const atServers = (nodePath = node): string => JSON.stringify(
    { mcp: { servers: { archive: { type: 'local', command: ocValue(nodePath).command } } } });
  const serversLine = (file: string): string =>
    `OpenCode has no entry of this tool. To add it, add this to ${file}: ${atServers()}`;
  const OTHER_SERVER = '{"mcp":{"servers":{"other":{"type":"local","command":["x"]}}}}';

  it.each([
    ['config.json', '{"mcp":{"servers":{}}}'], ['opencode.json', '{"mcp":{"servers":{}}}'],
    ['config.json', OTHER_SERVER], ['opencode.json', OTHER_SERVER], ['opencode.jsonc', OTHER_SERVER],
  ])('is not made when %s has servers of the newer form: %s, and doctor gives that form', (name, content) => {
    ocWrite(content, name);
    const before = snapshot();
    expect(ocRun({ putBack: true })).toEqual({ 'opencode:mcp': 'no-way' });
    expect([snapshot(), rows()]).toEqual([before, []]);
    expect(ocReport()).toEqual({ words: { opencode: { mcp: 'unknown' } }, notes: [serversLine(ocFile(name))] });
  });

  it('is ours in the newer form, as the line of doctor gives it, with no row and no line', () => {
    ocWrite(atServers());
    const before = snapshot();
    expect(ocRun({ putBack: true })).toEqual({ 'opencode:mcp': 'kept' });
    expect([snapshot(), rows()]).toEqual([before, []]);
    expect(ocReport()).toEqual({ words: { opencode: { mcp: 'ours' } }, notes: [] });
  });

  it('stays next to servers of the newer form, and its paths are still repaired', () => {
    mkdirSync(ocDir(), { recursive: true });
    const old = goneNode();
    expect(ocRun({ source: { node: old, entry } })).toEqual({ 'opencode:mcp': 'added' });
    ocWrite(ocRead().replace(/"mcp":\s*\{/u, '$&"servers":{},'));
    expect(JSON.parse(ocRead()).mcp.servers).toEqual({});
    expect(ocRun({ source: { node: old, entry } })).toEqual({ 'opencode:mcp': 'kept' });
    rmSync(old);
    expect(ocRun()).toEqual({ 'opencode:mcp': 'repaired' });
    expect(JSON.parse(ocRead()).mcp).toEqual({ servers: {}, archive: ocValue() });
  });

  it('takes the row of our entry next to servers of the newer form', () => {
    ocWrite(`{"mcp":{"servers":{},"archive":${ocText()}}}`);
    expect(ocRun()).toEqual({ 'opencode:mcp': 'adopted' });
  });

  it('gives the newer form in the line about an entry that was taken out, which init does not put back', () => {
    mkdirSync(ocDir(), { recursive: true });
    expect(ocRun()).toEqual({ 'opencode:mcp': 'added' });
    ocWrite(OTHER_SERVER);
    expect(ocRun({ putBack: true })).toEqual({ 'opencode:mcp': 'no-way' });
    expect(ocReport()).toEqual({ words: { opencode: { mcp: 'taken-out' } }, notes: [serversLine(ocFile())] });
  });

  it.each([
    ['config.json', '{'], ['opencode.json', '{"mcp":1}'], ['opencode.jsonc', '{"a":1} /* open'],
    ['config.json', '{"mcp":{},"mcp":{}}'],
  ])('is not made when %s can not be read as settings: %s, and doctor gives the line', (name, content) => {
    ocWrite(content, name);
    const before = snapshot();
    expect(ocRun()).toEqual({ 'opencode:mcp': 'no-way' });
    expect([snapshot(), rows()]).toEqual([before, []]);
    expect(ocReport()).toEqual({ words: { opencode: { mcp: 'unknown' } }, notes: [
      `OpenCode has no entry of this tool. To add it, ${ocLine(ocFile(name))}`,
    ] });
  });

  it.each<[string, Record<string, unknown>]>([
    ['enabled absent', { enabled: undefined }],
    ['an empty environment', { environment: {} }],
  ])('counts an entry with %s as ours', (_name, over) => {
    ocWrite(JSON.stringify({ mcp: { archive: { ...ocValue(), ...over } } }));
    const before = ocRead();
    expect(ocRun()).toEqual({ 'opencode:mcp': 'adopted' });
    expect(ocRead()).toBe(before);
  });

  it.each<[string, () => string]>([
    ['enabled false', () => JSON.stringify({ ...ocValue(), enabled: false })],
    ['a cwd', () => JSON.stringify({ ...ocValue(), cwd: '/x' })],
    ['a timeout', () => JSON.stringify({ ...ocValue(), timeout: 5 })],
    ['another type', () => JSON.stringify({ ...ocValue(), type: 'remote' })],
    ['a variable', () => JSON.stringify({ ...ocValue(), environment: { A: 'b' } })],
    ['a comment in it', () => ocText().replace('{', '{/* mine */')],
  ])('does not count an entry with %s as ours', (_name, value) => {
    ocWrite(`{"mcp":{"archive":${value()}}}`);
    const before = ocRead();
    expect(ocRun()).toEqual({ 'opencode:mcp': 'not-ours' });
    expect([ocRead(), rows()]).toEqual([before, []]);
  });

  it.each(['{env:HOME}', '{file:x}'])('is not made for a path that holds %s, which OpenCode would replace', mark => {
    mkdirSync(ocDir(), { recursive: true });
    const folder = join(scratch('tool-'), mark);
    mkdirSync(folder);
    const source = { node: file(join(folder, 'node')), entry };
    expect(ocRun({ source })).toEqual({ 'opencode:mcp': 'no-way' });
    expect([readdirSync(ocDir()), rows()]).toEqual([[], []]);
    ocWrite('{');
    expect(ocReport({ source }).notes).toEqual([expect.stringMatching(/, so OpenCode gets no entry of this tool\.$/u)]);
  });

  it('is repaired after its program is gone, and keeps the comments', () => {
    ocWrite(PERSONAL);
    const old = goneNode();
    ocRun({ source: { node: old, entry } });
    rmSync(old);
    expect(ocReport().words).toEqual({ opencode: { mcp: 'program-gone' } });
    expect(ocRun()).toEqual({ 'opencode:mcp': 'repaired' });
    expect(ocRead()).toBe(withOurs());
  });

  it('gets the line to add, and no promise of a repair, when its program is gone and the file can not be read', () => {
    mkdirSync(ocDir(), { recursive: true });
    const old = goneNode();
    ocRun({ source: { node: old, entry } });
    rmSync(old);
    writeFileSync(ocFile(), '{');
    expect(ocReport()).toEqual({ words: { opencode: { mcp: 'program-gone' } }, notes: [
      'The MCP entry of OpenCode names a program that is gone, and its file can not be changed. ' +
        `To repair it, ${ocLine(ocFile())}`,
    ] });
  });

  it('takes the row of our entry in config.json, and puts it back there', () => {
    ocWrite(`{"mcp":{"archive":${ocText()}}}\n`, 'config.json');
    ocWrite('{}\n');
    expect(ocRun()).toEqual({ 'opencode:mcp': 'adopted' });
    writeFileSync(ocFile('config.json'), '{}\n');
    expect(ocRun({ putBack: true })).toEqual({ 'opencode:mcp': 'added' });
    expect([JSON.parse(ocRead('config.json')).mcp.archive, ocRead(), rows().length]).toEqual([ocValue(), '{}\n', 1]);
  });

  it('takes over the backup of a run that stopped before its row, of a file with comments', () => {
    ocWrite(PERSONAL);
    ocRun();
    rmSync(join(home, NAMES.machineDir, NAMES.machineFile));
    unwrap(listProject(project, home));
    expect(ocRun()).toEqual({ 'opencode:mcp': 'adopted' });
    expect(rows()[0]?.backup).toBe(`${ocFile()}.archive-backup`);
  });

  it('puts no text of the settings into a result or a note', () => {
    const PRIVATE = 'invented-private-words';
    const content = `// ${PRIVATE}\n{ "note": "${PRIVATE}", }\n`;
    ocWrite(content);
    const seen: unknown[] = [ocRun(), ocReport()];
    writeFileSync(ocFile(), `{"mcp":{"archive":{"command":"${PRIVATE}"}}} // ${PRIVATE}`);
    seen.push(ocRun({ putBack: true }), ocReport(), leaveAll({ table: OPENCODE_ONLY }));
    expect(JSON.stringify(seen).includes(PRIVATE)).toBe(false);
  });
});

const GOOSE_ONLY = fixedTable('goose');
const gooseDir = (base = home): string => join(base, '.agents/plugins/archive');
const gooseFile = (base = home): string => join(gooseDir(base), '.mcp.json');
const gooseText = (nodePath = node): string => mcpText('goose', nodePath);
const gooseBytes = (nodePath = node): string => `{"mcpServers":{"archive":${gooseText(nodePath)}}}\n`;
/**
 * The session store of Goose, which proves that Goose is on the machine, and a settings file that Goose can write new
 * without a loss. `config` is the folder of that file.
 */
const gooseHere = (base = home, sessions = '.local/share/goose/sessions', config = '.config/goose'): void => {
  mkdirSync(join(base, sessions), { recursive: true });
  writeFileSync(join(base, sessions, 'sessions.db'), '');
  mkdirSync(join(base, config), { recursive: true, mode: 0o755 });
  writeFileSync(join(base, config, 'config.yaml'), 'GOOSE_MODE: auto\n');
};
/** A run of `init`, which alone makes a new file of Goose. With `putBack: false` it is a run of a worker. */
const gooseRun = (over: Parameters<typeof options>[0] = {}) => setUp({ table: GOOSE_ONLY, putBack: true, ...over });
const gooseReport = (over: Parameters<typeof options>[0] = {}) =>
  entryReport(project, options({ table: GOOSE_ONLY, ...over }));
const gooseLine = (file: string): string => `add this to ${file}: ${gooseBytes().trim()}`;
/** What a `doctor` line says before the text that a person adds by hand, when the settings of Goose are at risk. */
const BY_HAND = 'If you add it, Goose writes its config.yaml new, and comments or settings in it can be lost. ' +
  'Make a copy of that file first.';
const gooseWrite = (content: string, name = '.mcp.json'): void => {
  mkdirSync(gooseDir(), { recursive: true, mode: 0o755 });
  writeFileSync(join(gooseDir(), name), content);
};
const modeOf = (path: string): number => statSync(path).mode & 0o777;
const turnedOff = (...off: string[]): void => {
  const path = join(project.storeDir, 'archive', NAMES.agentsFile);
  const decision = JSON.parse(readFileSync(path, 'utf8')) as object;
  writeFileSync(path, JSON.stringify({ ...decision, off }), { mode: 0o600 });
};

describe('the entry of Goose, a file of our own', () => {
  it('never holds a `plugin.json` or an `mcp.json`, with which Cline would start our server in a wrong folder', () => {
    gooseHere();
    const old = goneNode();
    expect(gooseRun({ source: { node: old, entry } })).toEqual({ 'goose:mcp': 'added' });
    expect(readdirSync(gooseDir())).toEqual(['.mcp.json']);
    rmSync(old);
    expect(gooseRun({ putBack: false })).toEqual({ 'goose:mcp': 'repaired' });
    expect(readdirSync(gooseDir())).toEqual(['.mcp.json']);
  });

  it('is not made when Goose is not on the machine, also with a folder `.agents`', () => {
    mkdirSync(join(home, '.agents/plugins'), { recursive: true });
    const before = snapshot();
    expect(gooseRun()).toEqual({ 'goose:mcp': 'no-folder' });
    expect([snapshot(), readdirSync(join(home, '.agents/plugins')), rows()]).toEqual([before, [], []]);
    expect(gooseReport()).toEqual({ words: { goose: { mcp: 'none' } }, notes: [] });
    mkdirSync(gooseDir());
    expect(hasEntryFolder('goose', options().env, home)).toBe(false);
  });

  it('is made in private folders, and nothing else in a shared folder or in Goose changes', () => {
    gooseHere();
    mkdirSync(join(home, '.agents'));
    chmodSync(join(home, '.agents'), 0o755);
    mkdirSync(join(home, '.config/goose'), { recursive: true });
    writeFileSync(join(home, '.config/goose/config.yaml'), 'extensions: {}\n');
    writeFileSync(join(home, '.agents/notes.md'), 'mine');
    /** The files of Goose and of the shared folder, without ours. */
    const others = () => Object.entries(snapshot())
      .filter(([path]) => /^\/\.(?:agents|config)\//u.test(path) && !path.includes('/plugins/archive/'));
    const before = others();
    expect(before).toHaveLength(2);

    expect(gooseRun()).toEqual({ 'goose:mcp': 'added' });

    expect(others()).toEqual(before);
    expect(readdirSync(join(home, '.agents/plugins'))).toEqual(['archive']);
    expect([modeOf(join(home, '.agents')), modeOf(join(home, '.agents/plugins')), modeOf(gooseDir()), modeOf(gooseFile())])
      .toEqual([0o755, 0o700, 0o700, 0o600]);
    expect([readdirSync(gooseDir()), readFileSync(gooseFile(), 'utf8')]).toEqual([['.mcp.json'], gooseBytes()]);
    expect(rows()).toEqual([
      { agent: 'goose', kind: 'mcp', way: 'file', file: gooseFile(), text: gooseText(), backup: null },
    ]);
    expect(gooseReport()).toEqual({ words: { goose: { mcp: 'ours' } }, notes: [] });
  });

  it('is made below the folder that GOOSE_PATH_ROOT names, and below HOME when it is empty', () => {
    const root = scratch('goose-');
    gooseHere(root, 'data/sessions', 'config');
    expect(gooseRun({ vars: { GOOSE_PATH_ROOT: root } })).toEqual({ 'goose:mcp': 'added' });
    expect([readFileSync(gooseFile(root), 'utf8'), existsSync(join(home, '.agents'))]).toEqual([gooseBytes(), false]);

    rmSync(join(home, NAMES.machineDir, NAMES.machineFile));
    unwrap(listProject(project, home));
    gooseHere();
    expect(gooseRun({ vars: { GOOSE_PATH_ROOT: '' } })).toEqual({ 'goose:mcp': 'added' });
    expect(existsSync(gooseFile())).toBe(true);
  });

  it('has no place with a bad value of GOOSE_PATH_ROOT', () => {
    gooseHere();
    const vars = { GOOSE_PATH_ROOT: 'not/absolute' };
    expect(gooseRun({ vars })).toEqual({ 'goose:mcp': 'no-place' });
    expect(existsSync(join(home, '.agents'))).toBe(false);
    // With no place there is no settings file to check, so the line says what a new folder can cost.
    expect(gooseReport({ vars }).notes).toEqual([
      `Goose has no known settings place, so it gets no entry. ${BY_HAND} To add it, ${gooseLine('its .mcp.json')}`,
    ]);
  });

  it.each<[string, () => void]>([
    ['`.agents` is writable by others', () => {
      mkdirSync(join(home, '.agents'));
      chmodSync(join(home, '.agents'), 0o777);
    }],
    ['`plugins` is a file', () => {
      mkdirSync(join(home, '.agents'));
      writeFileSync(join(home, '.agents/plugins'), '');
    }],
    ['`archive` is a link', () => {
      mkdirSync(join(home, '.agents/plugins'), { recursive: true });
      symlinkSync(scratch('elsewhere-'), gooseDir());
    }],
    ['`archive` is writable by others', () => {
      mkdirSync(gooseDir(), { recursive: true });
      chmodSync(gooseDir(), 0o777);
    }],
  ])('is not made when %s, and doctor gives the line', (_name, spoil) => {
    gooseHere();
    spoil();
    const before = readdirSync(home, { recursive: true, encoding: 'utf8' }).sort();
    expect(gooseRun()).toEqual({ 'goose:mcp': 'no-way' });
    expect([readdirSync(home, { recursive: true, encoding: 'utf8' }).sort(), rows()]).toEqual([before, []]);
    expect(gooseReport()).toEqual({ words: { goose: { mcp: 'unknown' } }, notes: [
      `Goose has no entry of this tool. To add it, ${gooseLine(gooseFile())}`,
    ] });
  });

  it('is named by doctor when Goose came after init and nothing of ours is there', () => {
    gooseHere();
    expect(gooseReport()).toEqual({ words: { goose: { mcp: 'none' } },
      notes: ['Goose has no search entry. To add it, run: archive init'] });
    expect([existsSync(join(home, '.agents')), rows()]).toEqual([false, []]);
  });

  it('follows a link of a shared folder', () => {
    gooseHere();
    const target = scratch('dotfiles-');
    symlinkSync(target, join(home, '.agents'));
    expect(gooseRun()).toEqual({ 'goose:mcp': 'added' });
    expect(rows()[0]?.file).toBe(join(target, 'plugins/archive/.mcp.json'));
  });

  it.each<[string, () => void]>([
    ['another file', () => gooseWrite('{}', 'plugin.json')],
    ['a `.mcp.json` of the person', () => gooseWrite('{"mcpServers":{"archive":{"command":"mine"}}}\n')],
    ['our bytes and another file', () => { gooseWrite(gooseBytes()); gooseWrite('{}', 'plugin.json'); }],
    ['our server in another layout', () => gooseWrite(JSON.stringify(JSON.parse(gooseBytes()), null, 2))],
    ['a link with our name', () => {
      mkdirSync(gooseDir(), { recursive: true });
      symlinkSync(file(join(scratch('t-'), 'x'), gooseBytes()), gooseFile());
    }],
  ])('writes nothing when `archive` holds %s', (_name, plant) => {
    gooseHere();
    plant();
    const before = snapshot();
    expect(gooseRun()).toEqual({ 'goose:mcp': 'not-ours' });
    expect([snapshot(), rows()]).toEqual([before, []]);
    expect(gooseReport()).toEqual({ words: { goose: { mcp: 'not-ours' } },
      notes: ['Goose has an MCP entry named archive that is not ours. It stays as it is.'] });
  });

  it('uses an empty folder `archive`, and takes the row of a file that is exactly ours', () => {
    gooseHere();
    mkdirSync(gooseDir(), { recursive: true });
    expect(gooseRun()).toEqual({ 'goose:mcp': 'added' });

    rmSync(join(home, NAMES.machineDir, NAMES.machineFile));
    unwrap(listProject(project, home));
    expect(gooseRun()).toEqual({ 'goose:mcp': 'adopted' });
    expect(rows()).toHaveLength(1);
  });

  it('removes only the folders that it made when the write is refused', () => {
    gooseHere();
    mkdirSync(join(home, '.agents'));
    expect(gooseRun({ afterParse: () => turnedOff('goose') })).toEqual({ 'goose:mcp': 'later' });
    expect([readdirSync(join(home, '.agents')), rows()]).toEqual([[], []]);
  });

  it('writes nothing over a file that another program made in between', () => {
    gooseHere();
    expect(gooseRun({ afterParse: () => writeFileSync(gooseFile(), 'theirs') })).toEqual({ 'goose:mcp': 'failed' });
    expect([readFileSync(gooseFile(), 'utf8'), rows()]).toEqual(['theirs', []]);
  });

  /** An entry of a node that is gone now. */
  const gooseOld = (): string => {
    gooseHere();
    const old = goneNode();
    gooseRun({ source: { node: old, entry } });
    rmSync(old);
    return old;
  };

  it('is repaired after its program is gone, and keeps a server that the person added', () => {
    const old = gooseOld();
    const mine = (nodePath: string) => `{"mcpServers":{"mine":{"command":"x"},"archive":${gooseText(nodePath)}}}\n`;
    writeFileSync(gooseFile(), mine(old));
    expect(gooseReport().words).toEqual({ goose: { mcp: 'program-gone' } });
    expect(gooseRun()).toEqual({ 'goose:mcp': 'repaired' });
    expect(readFileSync(gooseFile(), 'utf8')).toBe(mine(node));
  });

  it.each<[string, () => void]>([
    ['file', () => rmSync(gooseFile())],
    ['folder', () => rmSync(join(home, '.agents'), { recursive: true })],
  ])('is not put back by a worker when the person took the %s out, only by init', (_name, take) => {
    gooseOld();
    take();
    const before = snapshot();
    expect(gooseRun({ putBack: false })).toEqual({ 'goose:mcp': 'taken-out' });
    expect(snapshot()).toEqual(before);
    expect(gooseReport().words).toEqual({ goose: { mcp: 'taken-out' } });

    expect(gooseRun()).toEqual({ 'goose:mcp': 'added' });
    expect([readFileSync(gooseFile(), 'utf8'), rows().length]).toEqual([gooseBytes(), 1]);
  });

  it('is removed with its folder at the last project, and the shared folders stay', () => {
    gooseHere();
    gooseRun();
    expect(leaveAll({ table: GOOSE_ONLY })).toEqual([]);
    expect([readdirSync(join(home, '.agents/plugins')), rows()]).toEqual([[], []]);
  });

  it('leaves the folder when it holds another file', () => {
    gooseHere();
    gooseRun();
    gooseWrite('{}', 'plugin.json');
    expect(leaveAll()).toEqual([]);
    expect([readdirSync(gooseDir()), rows()]).toEqual([['plugin.json'], []]);
  });

  it('takes out only our server when the person added one', () => {
    gooseHere();
    gooseRun();
    writeFileSync(gooseFile(), `{"mcpServers":{"archive":${gooseText()},"mine":{"command":"x"}}}\n`);
    expect(leaveAll()).toEqual([]);
    expect([readFileSync(gooseFile(), 'utf8'), rows()]).toEqual(['{"mcpServers":{"mine":{"command":"x"}}}\n', []]);
  });

  it('keeps a server of ours that was changed, and says so', () => {
    gooseHere();
    gooseRun();
    const changed = '{"mcpServers":{"archive":{"command":"mine"}}}\n';
    writeFileSync(gooseFile(), changed);
    expect(gooseReport().words).toEqual({ goose: { mcp: 'changed' } });
    expect(gooseRun({ putBack: true })).toEqual({ 'goose:mcp': 'not-ours' });
    expect(leaveAll()).toEqual([`The MCP entry of Goose in ${gooseFile()} was changed, so it stays.`]);
    expect(readFileSync(gooseFile(), 'utf8')).toBe(changed);
  });

  it('puts no text of its file into a result or a note', () => {
    const PRIVATE = 'invented-private-words';
    gooseHere();
    gooseWrite(`{"mcpServers":{"archive":{"command":"${PRIVATE}"}}}`);
    const seen: unknown[] = [gooseRun(), gooseReport()];
    rmSync(gooseFile());
    gooseRun();
    writeFileSync(gooseFile(), `{"mcpServers":{"archive":{"command":"${PRIVATE}"},"${PRIVATE}":{}}}`);
    seen.push(gooseRun({ putBack: true }), gooseReport(), leaveAll());
    expect(JSON.stringify(seen).includes(PRIVATE)).toBe(false);
  });
});

describe('the settings file that Goose writes new when it finds our folder', () => {
  const settingsAt = (): string => join(home, '.config/goose/config.yaml');
  const settings = (content: string): void => {
    mkdirSync(dirname(settingsAt()), { recursive: true, mode: 0o755 });
    writeFileSync(settingsAt(), content);
  };
  const COMMENT = '# mine\nGOOSE_MODE: auto\n';
  const RISKS = {
    comment: () => settings(COMMENT),
    unreadable: () => {
      rmSync(settingsAt(), { force: true });
      mkdirSync(dirname(settingsAt()), { recursive: true });
      symlinkSync(file(join(scratch('dotfiles-'), 'config.yaml'), 'a: 1\n'), settingsAt());
    },
    form: () => settings('GOOSE_MODE: [auto]\n'),
    absent: () => rmSync(settingsAt(), { force: true }),
  };
  type Reason = keyof typeof RISKS;
  const REASONS = Object.keys(RISKS) as Reason[];
  const WHY: Readonly<Record<Reason, string>> = {
    comment: 'and the comments in it would be lost, and if Goose can not read the file, all settings in it too',
    unreadable: 'and this tool can not read that file to check it',
    form: 'and this tool can not be sure that all settings stay',
    absent: 'and this tool did not find that file to check it',
  };
  const COPY = 'To add the entry anyway, make a copy of that file first, then run:';
  const riskLine = (reason: Reason): string =>
    `Goose has no search entry: Goose would write its config.yaml new, ${WHY[reason]}. ` +
    `${reason === 'absent' ? 'If you have that file, make a copy of it first. To add the entry anyway, run:' : COPY} ` +
    'archive init --add-entry goose';
  const atRisk = (reason: Reason) =>
    [{ agent: 'goose', kind: 'mcp', state: 'at-risk', reason, note: riskLine(reason) }];
  const ADDED = [{ agent: 'goose', kind: 'mcp', state: 'added' }];
  const go = (over: Parameters<typeof options>[0] = {}) =>
    unwrap(setUpEntries(project, options({ table: GOOSE_ONLY, ...over })));
  const init = (over: Parameters<typeof options>[0] = {}) => go({ putBack: true, ...over });
  const shared = (): boolean => existsSync(join(home, '.agents'));
  const joinedWith = (addEntry?: string) => joinAgents(project, {
    env: options().env, source: { node, entry }, table: GOOSE_ONLY, ...(addEntry === undefined ? {} : { addEntry }),
  });

  it.each(REASONS)('gets no entry, no folder and no row with the risk `%s`, also the second time', reason => {
    gooseHere();
    RISKS[reason]();
    const before = snapshot();

    expect(init()).toEqual(atRisk(reason));
    expect(init()).toEqual(atRisk(reason));
    // A worker makes no new file of Goose, and it has no code to log.
    expect(go()).toEqual([{ agent: 'goose', kind: 'mcp', state: 'later' }]);

    expect([snapshot(), shared(), rows()]).toEqual([before, false, []]);
    expect(gooseReport()).toEqual({ words: { goose: { mcp: 'none' } }, notes: [riskLine(reason)] });
    expect(snapshot()).toEqual(before);
  });

  it('is not made when this run finds no settings file, while Goose has one in another place', () => {
    gooseHere();
    rmSync(settingsAt());
    mkdirSync(join(home, 'xdg/goose'), { recursive: true });
    writeFileSync(join(home, 'xdg/goose/config.yaml'), COMMENT);
    expect(init()).toEqual(atRisk('absent'));
    expect(shared()).toBe(false);
  });

  it('names the loss of all settings for a file with a comment that Goose can also not read', () => {
    gooseHere();
    settings('# mine\nGOOSE_MODE: auto\nGOOSE_MODE: auto\n');
    expect(init()).toEqual(atRisk('comment'));
  });

  it('asks in a line to add by hand for a copy of a file that it did not find', () => {
    gooseHere();
    rmSync(settingsAt());
    mkdirSync(gooseDir(), { recursive: true });
    chmodSync(gooseDir(), 0o777);
    expect(gooseReport().notes).toEqual([
      `Goose has no entry of this tool. ${BY_HAND.replace('Make a copy of that file first.',
        'If you have that file, make a copy of it first.')} To add it, ${gooseLine(gooseFile())}`,
    ]);
  });

  it('gets the entry when the comment goes away', () => {
    gooseHere();
    settings(COMMENT);
    expect(init()).toEqual(atRisk('comment'));
    settings('GOOSE_MODE: auto\n');
    expect(init()).toEqual(ADDED);
    expect([readFileSync(gooseFile(), 'utf8'), readFileSync(settingsAt(), 'utf8')])
      .toEqual([gooseBytes(), 'GOOSE_MODE: auto\n']);
  });

  it.each(REASONS)('gets the entry with --add-entry goose, also with the risk `%s`', reason => {
    gooseHere();
    RISKS[reason]();
    const before = snapshot();

    expect(init({ addEntry: 'goose' })).toEqual(ADDED);

    expect([readFileSync(gooseFile(), 'utf8'), rows().length]).toEqual([gooseBytes(), 1]);
    expect(snapshot()).toMatchObject(Object.fromEntries(Object.entries(before).filter(([path]) => path.includes('config'))));
    expect(gooseReport()).toEqual({ words: { goose: { mcp: 'ours' } }, notes: [] });
  });

  it('skips only this check for --add-entry goose: off, not on the machine and a file of the person stay', () => {
    settings(COMMENT);
    expect(init({ addEntry: 'goose' })).toEqual([{ agent: 'goose', kind: 'mcp', state: 'no-folder' }]);
    gooseHere();
    turnedOff('goose');
    const before = snapshot();
    expect(init({ addEntry: 'goose' })).toEqual([]);
    expect([snapshot(), shared()]).toEqual([before, false]);
    turnedOff();
    gooseWrite('{}', 'plugin.json');
    expect(init({ addEntry: 'goose' })).toEqual([{ agent: 'goose', kind: 'mcp', state: 'not-ours' }]);
    rmSync(join(gooseDir(), 'plugin.json'));
    chmodSync(gooseDir(), 0o777);
    expect(init({ addEntry: 'goose' })).toEqual([{ agent: 'goose', kind: 'mcp', state: 'no-way' }]);
    expect([existsSync(gooseFile()), rows()]).toEqual([false, []]);
  });

  it('keeps the check for another name of --add-entry', () => {
    gooseHere();
    settings(COMMENT);
    expect(init({ addEntry: 'codex' })).toEqual(atRisk('comment'));
  });

  it.each<[string, () => void]>([
    ['with no shared folder', () => {}],
    ['and keeps a shared folder that was there', () => { mkdirSync(join(home, '.agents'), { mode: 0o755 }); }],
  ])('removes the folders of its run when a comment comes between the look and the write, %s', (_name, plant) => {
    gooseHere();
    plant();
    const there = shared();
    expect(init({ afterParse: () => settings(COMMENT) })).toEqual(atRisk('comment'));
    expect([shared(), there ? readdirSync(join(home, '.agents')) : [], rows()]).toEqual([there, [], []]);
  });

  it('repairs the paths in its file with no check, because the folder is there', () => {
    gooseHere();
    const old = goneNode();
    init({ source: { node: old, entry } });
    rmSync(old);
    settings(COMMENT);
    expect(go()).toEqual([{ agent: 'goose', kind: 'mcp', state: 'repaired' }]);
    expect(readFileSync(gooseFile(), 'utf8')).toBe(gooseBytes());
  });

  it('takes the row of a file that is there with our bytes, with no check', () => {
    gooseHere();
    gooseWrite(gooseBytes());
    settings(COMMENT);
    expect(init()).toEqual([{ agent: 'goose', kind: 'mcp', state: 'adopted' }]);
  });

  it('is not put back after the person took it out, and doctor says why', () => {
    gooseHere();
    init();
    rmSync(join(home, '.agents'), { recursive: true });
    settings(COMMENT);
    const before = snapshot();

    // A worker looks at the paths of the row only, and they are there.
    expect(go()).toEqual([{ agent: 'goose', kind: 'mcp', state: 'kept' }]);
    expect(init()).toEqual(atRisk('comment'));
    expect([snapshot(), shared()]).toEqual([before, false]);
    expect(gooseReport()).toEqual({ words: { goose: { mcp: 'taken-out' } }, notes: [riskLine('comment')] });

    settings('GOOSE_MODE: auto\n');
    expect(gooseReport().notes).toEqual(['The MCP entry of Goose was taken out. To add it again, run: archive init']);
  });

  it('says in a doctor line about a file to add by hand what that can cost', () => {
    gooseHere();
    mkdirSync(gooseDir(), { recursive: true });
    chmodSync(gooseDir(), 0o777);
    const line = (warning: string) => `Goose has no entry of this tool. ${warning}To add it, ${gooseLine(gooseFile())}`;
    expect(gooseReport().notes).toEqual([line('')]);
    settings(COMMENT);
    expect(gooseReport().notes).toEqual([line(`${BY_HAND} `)]);
  });

  it('says nothing of the file when Goose is not on the machine', () => {
    settings(COMMENT);
    expect(gooseReport()).toEqual({ words: { goose: { mcp: 'none' } }, notes: [] });
  });

  it('passes the name of --add-entry through the join of init', () => {
    gooseHere();
    settings(COMMENT);
    expect(joinedWith()).toMatchObject({ entries: atRisk('comment') });
    expect(shared()).toBe(false);
    expect(joinedWith('goose')).toMatchObject({ entries: ADDED, changed: true });
  });

  it('can be named to init only for an active agent with such a check', () => {
    const { env } = options();
    expect(addableEntry('goose', env, GOOSE_ONLY)).toEqual({ product: 'Goose', here: false });
    gooseHere();
    expect(addableEntry('goose', env, GOOSE_ONLY)).toEqual({ product: 'Goose', here: true });
    expect(addableEntry('goose', env)).toEqual({ product: 'Goose', here: true });
    expect([
      addableEntry('goose', env, ALL),
      ...['codex', 'claude-code', 'opencode', 'nothing', 'toString', ''].map(key => addableEntry(key, env, ALL)),
    ].filter(found => found !== undefined)).toEqual([]);
  });
});

const CRUSH_ONLY = fixedTable('crush');
const crDir = (): string => join(home, '.config/crush');
const crFile = (name = 'crush.json'): string => join(crDir(), name);
const crValue = (nodePath = node) => ({ type: 'stdio', command: nodePath, args: [entry, 'mcp', '--agent', 'crush'] });
const crText = (nodePath = node): string => JSON.stringify(crValue(nodePath));
const crLine = (file: string): string => `add this to ${file}: {"mcp":{"archive":${crText()}}}`;
const crRun = (over: Parameters<typeof options>[0] = {}) => setUp({ table: CRUSH_ONLY, ...over });
const crReport = (over: Parameters<typeof options>[0] = {}) =>
  entryReport(project, options({ table: CRUSH_ONLY, ...over }));
const crWrite = (text: string, name = 'crush.json'): void => {
  mkdirSync(crDir(), { recursive: true, mode: 0o755 });
  writeFileSync(crFile(name), text);
};
const crRead = (name = 'crush.json'): string => readFileSync(crFile(name), 'utf8');

/** What each agent needs on the machine, and the file that gets our entry. */
const CASES = {
  opencode: {
    product: 'OpenCode', table: OPENCODE_ONLY, there: () => { mkdirSync(ocDir(), { recursive: true }); },
    at: () => ocFile(),
  },
  goose: { product: 'Goose', table: GOOSE_ONLY, there: () => { gooseHere(); }, at: () => gooseFile() },
  crush: {
    product: 'Crush', table: CRUSH_ONLY, there: () => { mkdirSync(crDir(), { recursive: true }); }, at: () => crFile(),
  },
} as const;

describe.each(['opencode', 'goose', 'crush'] as const)('the conditions of a set up, for %s', key => {
  const { table, there, at } = CASES[key];
  const go = (over: Parameters<typeof options>[0] = {}, p = project) => setUp({ table, putBack: true, ...over }, p);
  const here = (state: string) => ({ [`${key}:mcp`]: state });
  const written = (): readonly unknown[] => [existsSync(at()), rows()];

  it('writes nothing for an agent that is off', () => {
    there();
    turnedOff(key);
    expect(go()).toEqual({});
    expect(written()).toEqual([false, []]);
  });

  it('writes nothing for a managed project', () => {
    there();
    const record = join(project.root, NAMES.dataDir, NAMES.project);
    writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf8')) as object, managed: true,
      consent_file: join(project.root, 'consent.json') }));
    expect(go()).toEqual({});
    expect(written()).toEqual([false, []]);
  });

  it('writes nothing when the project is uninstalled during the work', () => {
    there();
    expect(go({ afterParse: () => { unwrap(uninstall(project)); } })).toEqual(here('later'));
    expect([...written(), existsSync(join(home, '.agents'))]).toEqual([false, [], false]);
  });

  it('waits to repair a file that changed just now', () => {
    there();
    const old = goneNode();
    go({ source: { node: old, entry } });
    rmSync(old);
    const before = readFileSync(at(), 'utf8');
    expect(go({ now: Date.now })).toEqual(here('recent'));
    expect(readFileSync(at(), 'utf8')).toBe(before);
  });

  it('holds the lock of the machine file while it changes a file', () => {
    there();
    const other = { agent: 'kimi-code', kind: 'mcp', way: 'insert', file: '/invented/a.json', text: '{}', backup: null } as const;
    const writes: boolean[] = [];
    expect(go({ afterParse: () => writes.push(setEntry(other, home).ok) })).toEqual(here('added'));
    expect(writes).toEqual([false]);
  });

  it('keeps the change of another program that comes before the rename', () => {
    there();
    const old = goneNode();
    go({ source: { node: old, entry } });
    rmSync(old);
    expect(go({ afterParse: () => writeFileSync(at(), 'theirs') })).toEqual(here('failed'));
    expect(readFileSync(at(), 'utf8')).toBe('theirs');
  });

  it('has one entry for two projects, which stays until the last one leaves', () => {
    there();
    const other = newProject();
    writeFileSync(join(other.root, NAMES.dataDir, NAMES.project), projectBytes(OTHER_ID));
    const second = unwrap(checkActiveProject(other.root));
    unwrap(coverNewAgents(second, 'hook', { table }));
    unwrap(listProject(second, home));

    expect([go(), go({}, second), rows().length]).toEqual([here('added'), here('kept'), 1]);
    expect(leaveAll({ table })).toEqual([]);
    expect([existsSync(at()), rows().length]).toEqual([true, 1]);
    expect(leaveAll({ table }, second)).toEqual([]);
    expect(rows()).toEqual([]);
  });
});

const staysLine = (product: string, path: string): string =>
  `The MCP entry of ${product} in ${path} can not be removed now, so it stays.`;

describe.each(['opencode', 'goose', 'crush'] as const)('a removal of the %s entry that can not be done', key => {
  const { product, table, there, at } = CASES[key];
  const added = (): void => {
    there();
    // The settings file of the person, which gets a backup.
    if (key !== 'goose') writeFileSync(at(), '{}\n');
    expect(setUp({ table, putBack: true })).toEqual({ [`${key}:mcp`]: 'added' });
  };
  const lines = (): readonly string[] => key === 'goose' ? [staysLine(product, at())]
    : [staysLine(product, at()), `A backup stays: ${at()}.archive-backup`];
  const hasOurs = (): boolean => existsSync(at()) && readFileSync(at(), 'utf8').includes('"archive"');
  afterEach(() => { vi.restoreAllMocks(); });

  it.each<[string, () => () => void]>([
    ['its file can not be opened', () => {
      chmodSync(at(), 0o000);
      return () => chmodSync(at(), 0o600);
    }],
    ['the edit of its file fails its own check', () => {
      const own = vi.spyOn(textModule, 'removeMember').mockReturnValue(err('INTERNAL'));
      // The file of our own goes whole with no edit, so the person adds to it first.
      if (key === 'goose') writeFileSync(at(), `{"mcpServers":{"archive":${gooseText()},"mine":{"command":"x"}}}\n`);
      return () => own.mockRestore();
    }],
  ])('ends when %s, names the file and keeps the row, and a later run removes the entry', (_name, spoil) => {
    added();
    const mend = spoil();
    const notes = leaveAll({ table });
    mend();

    expect(notes).toEqual(lines());
    expect([rows().length, hasOurs()]).toEqual([1, true]);
    expect(leaveAll({ table })).toEqual([]);
    expect([rows(), hasOurs()]).toEqual([[], false]);
  });

  it('gives an error when a write fails, and keeps the row', () => {
    added();
    chmodSync(dirname(at()), 0o500);
    const left = leaveMachine(project, options({ table }));
    chmodSync(dirname(at()), 0o700);

    expect(left).toEqual(err('IO_ERROR'));
    expect([rows().length, hasOurs()]).toEqual([1, true]);
  });
});

describe('a removal with one file that can not be opened', () => {
  it('removes the entry of the next agent', () => {
    present('pi', 'kimi-code');
    expect(setUp()).toMatchObject({ 'pi:mcp': 'added', 'kimi-code:mcp': 'added' });
    expect(rows().map(row => row.agent)).toEqual(['pi', 'kimi-code']);
    chmodSync(fileOf('pi'), 0o000);
    const notes = leaveAll();
    chmodSync(fileOf('pi'), 0o600);

    expect(notes).toEqual([staysLine('Pi', fileOf('pi'))]);
    expect(rows().map(row => row.agent)).toEqual(['pi']);
    expect(read('kimi-code')).not.toContain('"archive"');
  });
});

const CR_NOT_OURS = 'Crush has an MCP entry named archive that is not ours. It stays as it is.';
const unreadScript = (): string =>
  `This tool can not read ${crFile('crushrc')}, so it can not tell if that file adds a server named archive.`;
const twoPlaces = (): string => `Crush has two places that name an MCP server archive: ${crFile()} and ` +
  `${crFile('crushrc')}. The one in crushrc wins.`;

describe('the entry of Crush', () => {
  it('is inserted in a new private crush.json, with its type and no other member', () => {
    mkdirSync(crDir(), { recursive: true });
    expect(crRun()).toEqual({ 'crush:mcp': 'added' });
    expect(JSON.parse(crRead())).toEqual({ mcp: { archive: crValue() } });
    expect([statSync(crFile()).mode & 0o777, readdirSync(crDir())]).toEqual([0o600, ['crush.json']]);
    expect(rows()).toEqual([
      { agent: 'crush', kind: 'mcp', way: 'insert', file: crFile(), text: crText(), backup: null },
    ]);
    expect(crReport()).toEqual({ words: { crush: { mcp: 'ours' } }, notes: [] });
    expect(fakes.calls()).toEqual([]);
  });

  it.each<[string, () => NodeJS.ProcessEnv, () => string]>([
    ['CRUSH_GLOBAL_CONFIG', () => ({ CRUSH_GLOBAL_CONFIG: join(home, 'own'), XDG_CONFIG_HOME: join(home, 'xdg') }),
      () => join(home, 'own')],
    ['XDG_CONFIG_HOME', () => ({ CRUSH_GLOBAL_CONFIG: '', XDG_CONFIG_HOME: join(home, 'xdg') }),
      () => join(home, 'xdg/crush')],
    ['neither, when both are empty', () => ({ CRUSH_GLOBAL_CONFIG: '', XDG_CONFIG_HOME: '' }), crDir],
  ])('goes into the folder that %s names', (_name, vars, folder) => {
    mkdirSync(folder(), { recursive: true });
    expect(crRun({ vars: vars() })).toEqual({ 'crush:mcp': 'added' });
    expect(rows()[0]?.file).toBe(join(folder(), 'crush.json'));
  });

  it.each(['CRUSH_GLOBAL_CONFIG', 'XDG_CONFIG_HOME'])('has no place with a bad value of %s', name => {
    mkdirSync(crDir(), { recursive: true });
    expect(crRun({ vars: { [name]: 'not/absolute' } })).toEqual({ 'crush:mcp': 'no-place' });
    expect([readdirSync(crDir()), rows()]).toEqual([[], []]);
    expect(crReport({ vars: { [name]: 'not/absolute' } }).notes).toEqual([
      `Crush has no known settings place, so it gets no entry. To add it, ${crLine('its crush.json')}`,
    ]);
  });

  /** A file of a person with members that only the person writes. */
  const SETTINGS = '{\n  "permissions": { "allowed_tools": ["view"] },\n  "mcp": {\n' +
    '    "other": { "type": "stdio", "command": "x" }\n  },\n  "options": { "debug": true }\n}\n';

  it('changes no other byte, no permission and no option, and the removal gives each byte back', () => {
    crWrite(SETTINGS);
    expect(crRun()).toEqual({ 'crush:mcp': 'added' });
    expect(crRead()).toBe(SETTINGS.replace('"x" }\n', `"x" },\n    "archive": ${crText()}\n`));
    expect(leaveAll({ table: CRUSH_ONLY })).toEqual([]);
    expect([crRead(), readdirSync(crDir()), rows()]).toEqual([SETTINGS, ['crush.json'], []]);
  });

  it('reads and changes no file of the data folder, also one that names a server archive', () => {
    const data = join(home, '.local/share/crush');
    mkdirSync(data, { recursive: true });
    mkdirSync(crDir(), { recursive: true });
    writeFileSync(join(data, 'crush.json'), '{"mcp":{"archive":{"type":"stdio","command":"mine"}}}');
    writeFileSync(join(data, 'projects.json'), '{"projects":[]}');
    const others = () => Object.entries(snapshot()).filter(([path]) => path.startsWith('/.local/share/crush/'));
    const before = others();
    expect(before).toHaveLength(2);
    const old = goneNode();
    expect(crRun({ source: { node: old, entry } })).toEqual({ 'crush:mcp': 'added' });
    rmSync(old);
    expect(crRun()).toEqual({ 'crush:mcp': 'repaired' });
    expect(leaveAll({ table: CRUSH_ONLY })).toEqual([]);
    expect(others()).toEqual(before);
  });

  it.each<[string, Record<string, unknown>]>([
    ['disabled true', { disabled: true }],
    ['a timeout', { timeout: 30 }],
    ['a cwd', { cwd: '/x' }],
    ['a variable', { env: { A: 'b' } }],
    ['no type', { type: undefined }],
    ['another type', { type: 'http' }],
  ])('does not count an entry with %s as ours', (_name, over) => {
    crWrite(JSON.stringify({ mcp: { archive: { ...crValue(), ...over } } }));
    const before = crRead();
    expect(crRun({ putBack: true })).toEqual({ 'crush:mcp': 'not-ours' });
    expect([crRead(), rows()]).toEqual([before, []]);
    expect(crReport()).toEqual({ words: { crush: { mcp: 'not-ours' } }, notes: [CR_NOT_OURS] });
  });

  it.each<[string, Record<string, unknown>]>([
    ['an empty env', { env: {} }],
    ['disabled false', { disabled: false }],
  ])('counts an entry with %s as ours', (_name, over) => {
    crWrite(JSON.stringify({ mcp: { archive: { ...crValue(), ...over } } }));
    const before = crRead();
    expect(crRun()).toEqual({ 'crush:mcp': 'adopted' });
    expect(crRead()).toBe(before);
  });

  it.each(['a$b', 'a`b', 'a\\b'])('is not made for a path with %s, which Crush would read as a shell does', name => {
    mkdirSync(crDir(), { recursive: true });
    const folder = join(scratch('tool-'), name);
    mkdirSync(folder);
    const source = { node: file(join(folder, 'node')), entry };
    expect(crRun({ source })).toEqual({ 'crush:mcp': 'no-way' });
    expect([readdirSync(crDir()), rows()]).toEqual([[], []]);
    expect(crReport({ source })).toEqual({
      words: { crush: { mcp: 'none' } }, notes: [expect.stringMatching(/, so Crush gets no entry of this tool\.$/u)],
    });
  });

  it.each([
    ['a comment','{\n  // mine\n  "options": {}\n}\n'],
    ['a comma after the last item', '{ "options": {}, }\n'],
  ])('is not made in a file with %s, which stays, and doctor gives the file and the JSON', (_name, content) => {
    crWrite(content);
    const before = snapshot();
    expect(crRun({ putBack: true })).toEqual({ 'crush:mcp': 'no-way' });
    expect([snapshot(), rows()]).toEqual([before, []]);
    expect(crReport()).toEqual({ words: { crush: { mcp: 'unknown' } }, notes: [
      `Crush has no entry of this tool. To add it, ${crLine(crFile())}`,
    ] });
  });

  /** As Crush writes a file new: one line, with the names of each object sorted. */
  const sorted = (nodePath: string): string => `{"mcp":{"archive":{"args":${JSON.stringify(crValue().args)},` +
    `"command":${JSON.stringify(nodePath)},"type":"stdio"},"other":{"command":"x","extra":1,"type":"stdio"}},` +
    '"options":{"debug":true},"unknown":[1]}';
  const KEPT = { mcp: { other: { command: 'x', extra: 1, type: 'stdio' } }, options: { debug: true }, unknown: [1] };

  it('stays ours after Crush writes the file new with sorted names, and is repaired and removed there', () => {
    mkdirSync(crDir(), { recursive: true });
    const old = goneNode();
    crRun({ source: { node: old, entry } });
    crWrite(sorted(old));
    expect(crReport()).toEqual({ words: { crush: { mcp: 'ours' } }, notes: [] });
    expect(crRun({ source: { node: old, entry }, putBack: true })).toEqual({ 'crush:mcp': 'kept' });

    rmSync(old);
    expect(crReport().words).toEqual({ crush: { mcp: 'program-gone' } });
    expect(crRun()).toEqual({ 'crush:mcp': 'repaired' });
    expect(JSON.parse(crRead())).toEqual({ ...KEPT, mcp: { ...KEPT.mcp, archive: crValue() } });

    crWrite(sorted(node));
    expect(leaveAll({ table: CRUSH_ONLY })).toEqual([]);
    expect([JSON.parse(crRead()), rows()]).toEqual([KEPT, []]);
  });

  it('stays when its value was changed, also with the names sorted, and the removal says so', () => {
    mkdirSync(crDir(), { recursive: true });
    crRun();
    const changed = sorted(join(home, 'mine'));
    crWrite(changed);
    expect(leaveAll({ table: CRUSH_ONLY })).toEqual([`The MCP entry of Crush in ${crFile()} was changed, so it stays.`]);
    expect(crRead()).toBe(changed);
  });

  it('is not put back by a worker after the person took it out, and init puts it back', () => {
    mkdirSync(crDir(), { recursive: true });
    crRun();
    writeFileSync(crFile(), '{}\n');
    expect(crRun()).toEqual({ 'crush:mcp': 'kept' });
    expect(crReport()).toEqual({ words: { crush: { mcp: 'taken-out' } },
      notes: ['The MCP entry of Crush was taken out. To add it again, run: archive init'] });
    expect(crRun({ putBack: true })).toEqual({ 'crush:mcp': 'added' });
    expect(JSON.parse(crRead())).toEqual({ mcp: { archive: crValue() } });
  });

  it('puts no text of the settings or of crushrc into a result or a note', () => {
    const PRIVATE = 'invented-private-words';
    crWrite(`{"note":"${PRIVATE}"}`);
    crWrite(`export KEY=${PRIVATE}\nmcp add archive --command ${PRIVATE}\n`, 'crushrc');
    const seen: unknown[] = [crRun({ putBack: true }), crReport()];
    crWrite(`# ${PRIVATE}\n`, 'crushrc');
    seen.push(crRun(), crReport());
    crWrite(`mcp add archive --command ${PRIVATE}\n`, 'crushrc');
    seen.push(crRun({ putBack: true }), crReport(), leaveAll({ table: CRUSH_ONLY }));
    crWrite(`{"mcp":{"archive":{"command":"${PRIVATE}"}}} // ${PRIVATE}`);
    seen.push(crRun({ putBack: true }), crReport());
    expect(JSON.stringify(seen).includes(PRIVATE)).toBe(false);
  });
});

describe('crushrc, the script that Crush runs and that wins over crush.json', () => {
  it.each([
    'mcp add archive --command /x --args mcp\n',
    'mcp add "archive" --command /x\n',
    "mcp add 'archive'\n",
    '  mcp  add\tarchive\n',
    'mcp add --type stdio archive --command /x\n',
    'mcp add --command /x archive\n',
    'mcp add --header "A: b c" archive\n',
    'mcp add --env=A=b -- archive\n',
    'mcp add \\\n  archive --command /x\n',
    'mcp add archive\r\n',
    'true && mcp add archive; echo\n',
    'if true; then mcp add archive; fi\n',
    "echo it's\nmcp add archive\n",
  ])('gets no entry next to it when a line adds a server archive: %j', script => {
    crWrite(script, 'crushrc');
    const before = snapshot();
    expect(crRun({ putBack: true })).toEqual({ 'crush:mcp': 'not-ours' });
    expect([snapshot(), rows()]).toEqual([before, []]);
    expect(crReport()).toEqual({ words: { crush: { mcp: 'not-ours' } }, notes: [CR_NOT_OURS] });
  });

  it('gives no row to our entry in crush.json while a line of it adds a server archive', () => {
    crWrite(`{"mcp":{"archive":${crText()}}}`);
    crWrite('mcp add archive --command /x\n', 'crushrc');
    const before = snapshot();
    expect(crRun()).toEqual({ 'crush:mcp': 'not-ours' });
    expect([snapshot(), rows()]).toEqual([before, []]);
  });

  it.each([
    '',
    '# mcp add archive\n',
    '  # mcp add archive \\\n',
    'mcp add other # mcp add archive\n',
    'mcp add other --args archive\n',
    'mcp add --type stdio other --args archive\n',
    'mcp add archives --command /x\n',
    'mcp add other; echo archive\n',
    'mcp rm archive\n',
    'lsp add archive\n',
  ])('gets the entry next to it when no line adds a server archive, and stays as it is: %j', script => {
    crWrite(script, 'crushrc');
    expect(crRun()).toEqual({ 'crush:mcp': 'added' });
    expect(crRead('crushrc')).toBe(script);
  });

  const UNREAD: readonly (readonly [string, () => void])[] = [
    ['can not be opened', () => { crWrite('', 'crushrc'); chmodSync(crFile('crushrc'), 0o000); }],
    ['is too large', () => { crWrite('#\n'.repeat(512 * 1024 + 1), 'crushrc'); }],
    ['is a link that leads nowhere', () => { symlinkSync(join(home, 'nothing'), crFile('crushrc')); }],
    ['is a link to a file', () => { symlinkSync(file(join(scratch('dotfiles-'), 'crushrc')), crFile('crushrc')); }],
    ['is a folder', () => { mkdirSync(crFile('crushrc')); }],
  ];

  it.each(UNREAD)('gives no entry when it %s, and doctor gives the file and the JSON', (_name, spoil) => {
    mkdirSync(crDir(), { recursive: true });
    spoil();
    expect(crRun({ putBack: true })).toEqual({ 'crush:mcp': 'no-way' });
    expect([existsSync(crFile()), rows()]).toEqual([false, []]);
    expect(crReport()).toEqual({ words: { crush: { mcp: 'unknown' } },
      notes: [`${unreadScript()} If it adds none, ${crLine(crFile())}`] });
  });

  it('that can not be read gives no row to our entry in crush.json, and doctor gives no JSON to add', () => {
    crWrite(`{"mcp":{"archive":${crText()}}}`);
    symlinkSync(join(home, 'nothing'), crFile('crushrc'));
    expect(crRun()).toEqual({ 'crush:mcp': 'no-way' });
    expect(rows()).toEqual([]);
    expect(crReport()).toEqual({ words: { crush: { mcp: 'unknown' } }, notes: [unreadScript()] });
  });

  it('that comes to name the server later changes nothing of our entry, and uninstall takes out only ours', () => {
    crWrite('{}\n');
    const old = goneNode();
    crRun({ source: { node: old, entry } });
    crWrite('mcp add archive --command /x\n', 'crushrc');
    expect(crReport({ source: { node: old, entry } }))
      .toEqual({ words: { crush: { mcp: 'not-ours' } }, notes: [twoPlaces()] });

    rmSync(old);
    const before = snapshot();
    expect(crReport()).toEqual({ words: { crush: { mcp: 'not-ours' } }, notes: [twoPlaces()] });
    expect([crRun(), crRun({ putBack: true })]).toEqual([{ 'crush:mcp': 'not-ours' }, { 'crush:mcp': 'not-ours' }]);
    expect(snapshot()).toEqual(before);

    expect(leaveAll({ table: CRUSH_ONLY })).toEqual([]);
    // A removal leaves the object that held our member.
    expect([crRead(), crRead('crushrc'), rows()]).toEqual(['{"mcp":{}}\n', 'mcp add archive --command /x\n', []]);
  });

  it('that can not be read later stops a repair, and doctor says why with the JSON', () => {
    mkdirSync(crDir(), { recursive: true });
    const old = goneNode();
    crRun({ source: { node: old, entry } });
    symlinkSync(join(home, 'nothing'), crFile('crushrc'));
    expect(crReport({ source: { node: old, entry } }))
      .toEqual({ words: { crush: { mcp: 'unknown' } }, notes: [unreadScript()] });

    rmSync(old);
    const before = crRead();
    expect(crRun()).toEqual({ 'crush:mcp': 'no-way' });
    expect(crRead()).toBe(before);
    expect(crReport()).toEqual({ words: { crush: { mcp: 'program-gone' } }, notes: [
      'The MCP entry of Crush names a program that is gone, and it is not repaired. ' +
        `${unreadScript()} If it adds none, ${crLine(crFile())}`,
    ] });
  });

  it('that names the server after our entry was taken out keeps init from putting it back', () => {
    mkdirSync(crDir(), { recursive: true });
    crRun();
    writeFileSync(crFile(), '{}\n');
    crWrite('mcp add archive --command /x\n', 'crushrc');
    expect(crRun({ putBack: true })).toEqual({ 'crush:mcp': 'not-ours' });
    expect(crRead()).toBe('{}\n');
    expect(crReport()).toEqual({ words: { crush: { mcp: 'taken-out' } }, notes: [CR_NOT_OURS] });
  });
});

describe('the release table', () => {
  it('adds an entry to OpenCode, Goose and Crush, which are on the machine, none to Cline, and starts no program', () => {
    writeCline(join(home, '.cline/data/sessions'), { cwd: project.root, messages: [] });
    mkdirSync(ocDir(), { recursive: true });
    mkdirSync(join(home, '.local/share/opencode'), { recursive: true });
    writeFileSync(join(home, '.local/share/opencode/opencode.db'), '');
    gooseHere();
    mkdirSync(join(home, '.local/share/crush'), { recursive: true });
    writeFileSync(join(home, '.local/share/crush/projects.json'), '{"projects":[]}');
    crWrite('mcp add other --command x\n', 'crushrc');
    const { '/.archive-machine/machine.json': _, ...before } = snapshot();

    const joined = joinAgents(project, { env: options().env, source: { node, entry }, table: AGENT_TABLE });

    expect(joined).toMatchObject({ found: ['OpenCode', 'Goose', 'Crush', 'Cline'], changed: true });
    const outcomes = Object.entries(states(joined?.entries ?? [])).filter(([name]) => /^(?:opencode|goose|crush|cline|aider):/u.test(name));
    expect(Object.fromEntries(outcomes)).toEqual({ 'opencode:mcp': 'added', 'goose:mcp': 'added', 'crush:mcp': 'added' });
    expect([JSON.parse(ocRead()), readFileSync(gooseFile(), 'utf8'), JSON.parse(crRead())])
      .toEqual([{ mcp: { archive: ocValue() } }, gooseBytes(), { mcp: { archive: crValue() } }]);
    expect(snapshot()).toMatchObject(before);
    expect(fakes.calls()).toEqual([]);
  });
});

describe.each([
  ['crush', 'Crush', 'a \\, a $ or a backtick', 'a$b'],
  ['opencode', 'OpenCode', '{env: or {file:', '{env:x}'],
] as const)('a program path that %s changes', (key, product, changed, mark) => {
  const table = fixedTable(key);
  const there = (): void => { CASES[key].there(); };
  const moved = (): { node: string; entry: string } => {
    const folder = join(scratch('tool-'), mark);
    mkdirSync(folder);
    return { node: file(join(folder, 'node')), entry };
  };
  const report = (source: { node: string; entry: string }) => entryReport(project, options({ table, source }));
  const why = `${product} changes ${changed} in a path of its settings, and the path of Node or of this tool holds one`;

  it('has one line that says why there is no entry, and no command', () => {
    there();
    expect(report(moved())).toEqual({
      words: { [key]: { mcp: 'none' } }, notes: [`${why}, so ${product} gets no entry of this tool.`],
    });
  });

  it('has that line also for a settings file that can not be read', () => {
    there();
    writeFileSync(CASES[key].at(), '{');
    expect(report(moved()).notes).toEqual([`${why}, so ${product} gets no entry of this tool.`]);
  });

  it('is not said to repair an entry whose program is gone', () => {
    there();
    const old = goneNode();
    expect(setUp({ table, source: { node: old, entry } })).toEqual({ [`${key}:mcp`]: 'added' });
    rmSync(old);
    const source = moved();

    expect(setUp({ table, source })).toEqual({ [`${key}:mcp`]: 'no-way' });
    expect(report(source)).toEqual({
      words: { [key]: { mcp: 'program-gone' } },
      notes: [`The MCP entry of ${product} names a program that is gone. It is not repaired: ${why}.`],
    });
  });

  it('is not sent to init for an entry that the person took out', () => {
    there();
    expect(setUp({ table })).toEqual({ [`${key}:mcp`]: 'added' });
    writeFileSync(CASES[key].at(), '{}\n');

    expect(report(moved()).notes).toEqual([`The MCP entry of ${product} was taken out. ${why}, so it gets no new one.`]);
  });
});
