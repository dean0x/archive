import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES, parseAgentKey } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLAUDE_ONLY, fixedTable } from '../../../tests/helpers/agent-table.js';
import { emptyRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { thread, writeRollout } from '../../../tests/helpers/codex-rollout.js';
import { installFakeAgents } from '../../../tests/helpers/fake-agent.js';
import type { FakeAgents } from '../../../tests/helpers/fake-agent.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { runGit } from '../../../tests/helpers/git.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { runWorker } from '../../../tests/helpers/worker-fixture.js';
import { writeCache } from '../../archive/src/agents/cache.js';
import { coverText, readDecision } from '../../archive/src/agents/decision-read.js';
import { sessionIdFor } from '../../archive/src/agents/identity.js';
import { checkActiveProject } from '../../archive/src/project.js';
import { findHeader } from '../../archive/src/store/headers.js';
import { runDoctor } from '../src/commands/doctor.js';
import { runInit } from '../src/commands/init.js';
import { runLifecycleCommand } from '../src/commands/run.js';
import { registry } from '../src/registry.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const lockChild = fileURLToPath(new URL('../../../tests/helpers/lock-child.ts', import.meta.url));
const TABLE = fixedTable('codex', 'pi');
// The curation install needs a trusted `claude` file on the search path. The tests use the fake one.
const claude = useFakeClaude();

const COMPANY = 'Claude Code (Anthropic) writes the lessons. It gets excerpts of the sessions of this project.';
const LATER = 'Older sessions of these agents are added in the background.';
const ASK_DOCTOR = 'Run archive doctor to see which agent has no entry yet.';

const made: string[] = [];
let home: string;
let fakes: FakeAgents;

const scratch = (prefix: string): string => {
  const path = realpathSync(mkdtempSync(join(homedir(), prefix)));
  made.push(path);
  return path;
};

beforeEach(() => {
  home = scratch('agent-home-');
  fakes = installFakeAgents(['codex', 'pi']);
  claude().mode({});
});
afterEach(() => {
  fakes.dispose();
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

const project = (git = true): string => {
  const root = emptyRoot(git);
  made.push(root);
  return root;
};
/** The programs of this run: the fakes, the fake `claude` and Git. No real agent program is on it. */
const env = (): NodeJS.ProcessEnv => ({ HOME: home, PATH: [fakes.dir, claude().dir, '/usr/bin', '/bin'].join(delimiter) });
const context = (cwd: string) => ({ cwd, node: process.execPath, entry: bin, registry, env: env(), agents: TABLE });
const present = (...folders: string[]): void => {
  for (const folder of folders) mkdirSync(join(home, folder), { recursive: true, mode: 0o755 });
};
const active = (root: string) => unwrap(checkActiveProject(root));
const agentsFile = (root: string): string => join(active(root).storeDir, NAMES.archiveDir, NAMES.agentsFile);
const machineFolder = (): string => join(home, NAMES.machineDir);
const machinePath = (): string => join(machineFolder(), NAMES.machineFile);
const machine = () => JSON.parse(readFileSync(machinePath(), 'utf8')) as
  { projects: { root: string }[]; entries: { agent: string }[] };
const listed = (): readonly string[] => (existsSync(machinePath()) ? machine().projects.map(row => row.root) : []);
const settingsPath = (root: string): string => join(root, NAMES.claudeDir, NAMES.settingsLocal);
const codexConfig = (): string => join(home, '.codex', 'config.toml');
const writeDecision = (root: string, text: string): void => writeFileSync(agentsFile(root), text, { mode: 0o600 });
const fromUpdate = JSON.stringify({ v: 1, agents: { codex: { since: '2026-12-29T00:00:00.000Z', scope: 'from-update' } }, off: [] });

/** The counts that the last scan left for Codex, under its present entry. */
function scanned(root: string, waiting: number, startedElsewhere?: number): void {
  writeDecision(root, fromUpdate);
  const p = active(root);
  const decision = readDecision(p);
  if (decision.state !== 'valid') throw new Error('no decision');
  const codex = {
    cover: coverText(decision.decision.agents['codex']), stored: 0, waiting, folderGone: 0, noAnswer: 0, held: 0,
    overLimit: 0, tooLarge: 0, unknownRows: 0,
  };
  unwrap(writeCache(p, {
    sessions: new Map(), folders: [], stamp: null, listed: new Set(), counts: { codex },
    ...(startedElsewhere === undefined ? {} : { startedElsewhere: { codex: startedElsewhere } }),
  }));
}

describe('init with other active agents', () => {
  it('lets them join, names them and the company of the lessons, and changes nothing the second time', async () => {
    present('.codex/sessions');
    const root = project();

    expect(await runInit(context(root))).toEqual(
      { exitCode: 0, stdout: ['initialized', 'Agent found: Codex.', COMPANY, LATER], stderr: [] });

    expect(JSON.parse(readFileSync(agentsFile(root), 'utf8'))).toMatchObject({ agents: { codex: { scope: 'all' } } });
    expect(listed()).toEqual([root]);
    expect(readFileSync(codexConfig(), 'utf8')).toContain('[mcp_servers.archive]');
    const before = [readFileSync(machinePath(), 'utf8'), readFileSync(codexConfig(), 'utf8'), readFileSync(agentsFile(root), 'utf8')];
    expect(await runInit(context(root))).toEqual(
      { exitCode: 0, stdout: ['already initialized', 'Agent found: Codex.', COMPANY], stderr: [] });
    expect([readFileSync(machinePath(), 'utf8'), readFileSync(codexConfig(), 'utf8'), readFileSync(agentsFile(root), 'utf8')])
      .toEqual(before);
  });

  it.each([
    [1, 'Older session of other agents that is added in the background: 1.'],
    [40, 'Older sessions of other agents that are added in the background: 40.'],
  ])('gives the count of the older sessions that waited: %i', async (waiting, line) => {
    present('.codex/sessions', '.pi/agent/sessions');
    const root = project();
    await runInit({ ...context(root), agents: CLAUDE_ONLY });
    scanned(root, waiting);

    expect((await runInit(context(root))).stdout).toEqual(['initialized', 'Agents found: Codex, Pi.', COMPANY, line]);
  });

  it('gives no line of the other agents, and writes nothing into the home folder, with none on the machine', async () => {
    const root = project();
    const before = snapshot(home);

    expect((await runInit(context(root))).stdout).toEqual(['initialized']);

    // The project records the yes, so an agent that comes later is covered.
    expect([snapshot(home), existsSync(agentsFile(root)), fakes.calls()]).toEqual([before, true, []]);
    expect((await runInit(context(root))).stdout).toEqual(['already initialized']);
  });

  it.each([
    ['opencode', 'OpenCode', 'opencode.db'],
    ['crush', 'Crush', 'projects.json'],
  ])('names the missing settings folder of %s only when it finds sessions', async (key, product, file) => {
    const ctx = { ...context(project()), agents: fixedTable(key) };
    const settings = join(home, '.config', key);
    const note = `${product} has no settings folder, so it gets no entry. ` +
      `Start ${product} once or make the folder ~/.config/${key}. Then run archive init again.`;

    expect((await runInit(ctx)).stdout).toEqual(['initialized']);
    present(`.local/share/${key}`);
    writeFileSync(join(home, '.local/share', key, file), '{}');

    const { stdout } = await runInit(ctx);
    expect(stdout).toContain(`Agent found: ${product}.`);
    expect(stdout.filter(line => line.startsWith(`${product} has no settings folder`))).toEqual([note]);
    expect(existsSync(settings)).toBe(false);
  });

  it('names two agents of the machine, and the company that gets the excerpts', async () => {
    present('.codex/sessions', '.pi/agent/sessions');
    const root = project();

    expect((await runInit(context(root))).stdout).toEqual(['initialized', 'Agents found: Codex, Pi.', COMPANY, LATER]);
  });

  it('prints initialized for a run that changed only an entry', async () => {
    present('.codex/sessions');
    const root = project();
    await runInit(context(root));
    writeFileSync(codexConfig(), '');

    expect((await runInit(context(root))).stdout).toEqual(['initialized', 'Agent found: Codex.', COMPANY]);

    expect(readFileSync(codexConfig(), 'utf8')).toContain('[mcp_servers.archive]');
  });

  it('shows in doctor the sessions that began in another folder, from the counts of the last scan', async () => {
    present('.codex/sessions');
    const root = project();
    await runInit(context(root));
    scanned(root, 0, 2);

    const { stdout } = await runDoctor(context(root));

    expect(stdout).toContain('2 Codex sessions began in another folder and are not stored.');
    expect(stdout.join('\n')).toContain('"startedElsewhere": 2');
  });

  it('asks for doctor when an entry needs the person', async () => {
    present('.codex/sessions');
    writeFileSync(codexConfig(), '[mcp_servers.archive]\ncommand = "mine"\nargs = []\n');
    const root = project();

    expect((await runInit(context(root))).stdout).toEqual(['initialized', 'Agent found: Codex.', COMPANY, LATER, ASK_DOCTOR]);
  });

  it('does not say that recall works through the CLI only when another agent has our entry', async () => {
    present('.codex/sessions');
    claude().mode({ getFails: true, addFails: true });
    const root = project();

    const { stdout } = await runInit(context(root));

    expect(stdout.filter(line => line.startsWith('The MCP entry'))).toEqual([
      'The MCP entry is not confirmed: the claude command is not on PATH, or it failed. ' +
        'Check that claude runs, then run the same command again.',
    ]);
  });

  it.each([
    ['does not say', ['.codex/sessions'], 'An MCP entry with the name of this tool exists and is not ours. It stays as it is.'],
    ['says', [], 'An MCP entry with the name of this tool exists and is not ours. It stays as it is. ' +
      'Recall works through the CLI only.'],
  ])('%s that recall works through the CLI only for an entry that is not ours', async (_, folders, line) => {
    present(...folders);
    const root = project();
    claude().seed(root, NAMES.mcpServer, { command: '/usr/bin/true', args: [] });

    const { stdout } = await runInit(context(root));

    expect(stdout.filter(one => one.startsWith('An MCP entry'))).toEqual([line]);
  });

  it('keeps that sentence when no other agent has our entry', async () => {
    claude().mode({ getFails: true, addFails: true });
    const root = project();

    const { stdout } = await runInit(context(root));

    expect(stdout.filter(line => line.startsWith('The MCP entry'))).toEqual([expect.stringContaining('CLI only.')]);
  });

  // TP-49
  it('covers all older sessions, so that the next scan stores one from before the decision', async () => {
    present('.codex/sessions');
    const root = project();
    runGit(root, ['commit', '--allow-empty', '-m', 'first']);
    await runInit({ ...context(root), agents: CLAUDE_ONLY });
    writeDecision(root, fromUpdate);
    const codexHome = join(home, '.codex');
    writeRollout(codexHome, thread(1), { cwd: root, at: '2026-12-28T09:00:00.000Z' });

    await runInit(context(root));

    expect(JSON.parse(readFileSync(agentsFile(root), 'utf8'))).toMatchObject({ agents: { codex: { scope: 'all' } } });
    const p = active(root);
    unwrap(await runWorker(p, { table: TABLE }, {
      [NAMES.internalEnv]: '1', [NAMES.projectRootEnv]: root, [NAMES.claudeProjectDirEnv]: root, HOME: home,
      CODEX_HOME: codexHome,
    }));
    const id = unwrap(sessionIdFor('reader', unwrap(parseAgentKey('codex')), thread(1)));
    expect(findHeader(p, id).ok).toBe(true);
  });
});

describe('init that gives the other agents nothing', () => {
  // TP-48
  it('leaves the home folder of a managed project as it was, and makes no decision file', async () => {
    present('.codex/sessions');
    const root = project();
    const managed = { ...context(root), env: { ...env(), [NAMES.consentFileEnv]: join(root, 'consent.json') } };
    const before = snapshot(home);

    expect((await runInit(managed)).stdout).toEqual(['initialized']);

    expect([snapshot(home), existsSync(agentsFile(root)), fakes.calls()]).toEqual([before, false, []]);
  });

  it('prints, reads and writes what it did before with no other agent active', async () => {
    present('.codex/sessions');
    const root = project();
    const before = snapshot(home);

    expect(await runInit({ ...context(root), agents: CLAUDE_ONLY })).toEqual({ exitCode: 0, stdout: ['initialized'], stderr: [] });

    expect([snapshot(home), existsSync(agentsFile(root)), fakes.calls()]).toEqual([before, false, []]);
  });

  it('lists a managed project only after init --stand-alone changed its mode', async () => {
    present('.codex/sessions');
    const root = project();
    await runInit({ ...context(root), env: { ...env(), [NAMES.consentFileEnv]: join(root, 'consent.json') } });
    expect(listed()).toEqual([]);

    const run = await runInit({ ...context(root), terminal: true }, { standAlone: true });

    expect(run).toMatchObject({ exitCode: 0, stderr: [] });
    expect(run.stdout).toContain('Agent found: Codex.');
    expect(listed()).toEqual([root]);
  });
});

/** A table with Goose as the one other agent that is active. */
const GOOSE = fixedTable('goose');
const gooseEntry = (): string => join(home, '.agents/plugins/archive/.mcp.json');
const gooseSettings = (): string => join(home, '.config/goose/config.yaml');
const gooseHere = (): void => {
  present('.local/share/goose/sessions', '.config/goose');
  writeFileSync(join(home, '.local/share/goose/sessions/sessions.db'), '');
};
const gooseInit = (root: string, args: readonly string[] = [], vars: NodeJS.ProcessEnv = {}) =>
  runLifecycleCommand('init', args, { ...context(root), env: { ...env(), ...vars }, agents: GOOSE });
const atRisk = (why: string): string => `Goose has no search entry: Goose would write its config.yaml new, ${why}. ` +
  'To add the entry anyway, make a copy of that file first, then run: archive init --add-entry goose';
const COMMENTS_LOST = 'and the comments in it would be lost, and if Goose can not read the file, all settings in it too';

describe('init with Goose, whose settings file is at risk', () => {
  it('gives one line in each run, makes nothing and does not ask for doctor', async () => {
    gooseHere();
    writeFileSync(gooseSettings(), '# mine\n');
    const root = project();
    const line = atRisk(COMMENTS_LOST);

    for (const first of ['initialized', 'already initialized']) {
      const run = await gooseInit(root);
      expect(run).toMatchObject({ exitCode: 0, stderr: [] });
      expect([run.stdout[0], run.stdout.filter(one => one === line).length, run.stdout.includes(ASK_DOCTOR)])
        .toEqual([first, 1, false]);
    }
    expect([existsSync(join(home, '.agents')), readFileSync(gooseSettings(), 'utf8')]).toEqual([false, '# mine\n']);
  });

  it.each([
    ['# mine\n', COMMENTS_LOST],
    ['a: [x]\n', 'and this tool can not be sure that all settings stay'],
  ])('adds the entry with --add-entry goose, also over %j', async (text, why) => {
    gooseHere();
    writeFileSync(gooseSettings(), text);
    const root = project();

    const run = await gooseInit(root, ['--add-entry', 'goose', '--curator', 'claude-code']);

    expect(run).toMatchObject({ exitCode: 0, stderr: [] });
    expect(run.stdout).not.toContain(atRisk(why));
    expect([existsSync(gooseEntry()), readFileSync(gooseSettings(), 'utf8')]).toEqual([true, text]);
  });

  it('says in one line that Goose is not on this machine', async () => {
    const root = project();

    const run = await gooseInit(root, ['--add-entry', 'goose']);

    expect(run).toMatchObject({ exitCode: 0, stderr: [] });
    expect(run.stdout.filter(one => one.includes('Goose'))).toEqual(
      ['Goose is not on this machine, so it gets no entry.']);
    expect(existsSync(join(home, '.agents'))).toBe(false);
  });

  it.each<[string, readonly string[]]>([
    ['another agent', ['--add-entry', 'codex']],
    ['an unknown name', ['--add-entry', 'nothing']],
    ['no name', ['--add-entry']],
    ['the flag two times', ['--add-entry', 'goose', '--add-entry', 'goose']],
    ['--stand-alone with it', ['--stand-alone', '--add-entry', 'goose']],
    ['--stand-alone after it', ['--add-entry', 'goose', '--stand-alone']],
  ])('refuses %s before the first write', async (_name, args) => {
    gooseHere();
    const root = project();
    const before = [snapshot(home), snapshot(root)];

    expect(await gooseInit(root, args)).toMatchObject({ exitCode: 1, stdout: [] });

    expect([snapshot(home), snapshot(root)]).toEqual(before);
  });

  it('refuses --add-entry in a managed run, and for an agent that is not active', async () => {
    gooseHere();
    const root = project();
    const before = [snapshot(home), snapshot(root)];
    const managed = { [NAMES.consentFileEnv]: join(root, 'consent.json') };

    expect(await gooseInit(root, ['--add-entry', 'goose'], managed)).toMatchObject({ exitCode: 1, stdout: [] });
    const withoutGoose = { ...context(root), agents: fixedTable('codex') };
    expect(await runLifecycleCommand('init', ['--add-entry', 'goose'], withoutGoose)).toMatchObject({ exitCode: 1, stdout: [] });

    expect([snapshot(home), snapshot(root)]).toEqual(before);
  });
});

describe('a step of the other agents that fails', () => {
  const notYet = (code: string): string => `The other agents are not set up yet: ${code}. Run archive init again.`;

  /** A project that is installed, with no other agent active yet. */
  async function installed(): Promise<string> {
    present('.codex/sessions');
    const root = project();
    await runInit({ ...context(root), agents: CLAUDE_ONLY });
    return root;
  }

  async function failsAndFinishes(root: string, line: string, repair: () => void | Promise<void>): Promise<void> {
    const run = await runInit(context(root));
    expect(run).toMatchObject({ exitCode: 0, stderr: [] });
    expect(run.stdout.at(-1)).toBe(line);
    expect(readFileSync(settingsPath(root), 'utf8')).toContain('hook SessionStart');
    await repair();
    expect((await runInit(context(root))).stdout[0]).toBe('initialized');
    expect(listed()).toEqual([root]);
    expect(readFileSync(codexConfig(), 'utf8')).toContain('[mcp_servers.archive]');
  }

  it('is named for a busy main lock', async () => {
    const root = await installed();
    const child = spawn(process.execPath, [lockChild, 'hold-main'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await once(child.stdout, 'data');
      await failsAndFinishes(root, notYet('LOCK_BUSY'), async () => {
        writeFileSync(join(root, 'release-lock-fixture'), '');
        await once(child, 'close');
      });
    } finally {
      child.kill();
    }
  });

  it('is named for a damaged decision file, which stays byte for byte', async () => {
    const root = await installed();
    writeDecision(root, '{"off":');

    await failsAndFinishes(root, notYet('UNTRUSTED_FILE'), () => {
      expect([readFileSync(agentsFile(root), 'utf8'), listed(), existsSync(codexConfig())]).toEqual(['{"off":', [], false]);
      rmSync(agentsFile(root));
    });
  });

  it('is named for an unsafe machine file', async () => {
    const root = await installed();
    mkdirSync(machineFolder(), { mode: 0o700 });
    writeFileSync(machinePath(), '{"v":1,"projects":[],"entries":[]}\n');
    chmodSync(machinePath(), 0o644);

    await failsAndFinishes(root, notYet('UNTRUSTED_FILE'), () => {
      expect(existsSync(codexConfig())).toBe(false);
      chmodSync(machinePath(), 0o600);
    });
  });

  it('names a project on the list with the same place', async () => {
    const root = await installed();
    const copy = project(false);
    const { projectId } = active(root);
    mkdirSync(join(copy, NAMES.dataDir), { mode: 0o700 });
    writeFileSync(join(copy, NAMES.dataDir, NAMES.project),
      readFileSync(join(active(root).storeDir, NAMES.project)), { mode: 0o600 });
    mkdirSync(machineFolder(), { mode: 0o700 });
    const row = { id: projectId, root: copy, store: join(copy, NAMES.dataDir) };
    writeFileSync(machinePath(), `${JSON.stringify({ v: 1, projects: [row], entries: [] })}\n`, { mode: 0o600 });

    await failsAndFinishes(root, 'The other agents are not set up yet: another project on the list of this machine has the same place.',
      () => {
        expect([listed(), existsSync(codexConfig())]).toEqual([[copy], false]);
        rmSync(copy, { recursive: true });
      });
  });
});
