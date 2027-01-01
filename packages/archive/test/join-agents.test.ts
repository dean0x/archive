import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { NAMES, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAUDE_ONLY, fixedTable as table } from '../../../tests/helpers/agent-table.js';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { installFakeAgents } from '../../../tests/helpers/fake-agent.js';
import type { FakeAgents } from '../../../tests/helpers/fake-agent.js';
import { writeCache } from '../src/agents/cache.js';
import { coverNewAgents } from '../src/agents/decision.js';
import { coverText, readDecision } from '../src/agents/decision-read.js';
import { agentFound } from '../src/agents/found.js';
import { AGENT_TABLE, hasOtherAgent } from '../src/agents/table.js';
import type { AgentRow } from '../src/agents/table.js';
import { archivePath } from '../src/guards.js';
import { install } from '../src/install/install.js';
import { joinAgents, otherAgentHere } from '../src/install/join-agents.js';
import type { JoinOptions } from '../src/install/join-agents.js';
import { listProject, readMachineFile } from '../src/install/machine-file.js';
import { writeProjectMode } from '../src/install/project-mode.js';
import { withLock } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';

// Each call goes to the real function, and its path stays on record.
vi.mock('node:fs', { spy: true });
const forgetOpened = (): void => { vi.mocked(openSync).mockClear(); vi.mocked(readFileSync).mockClear(); };
/** The paths that were opened or read since the last `forgetOpened`. */
const opened = (): readonly string[] =>
  [...vi.mocked(openSync).mock.calls, ...vi.mocked(readFileSync).mock.calls].map(call => String(call[0]));

let home: string;
let entry: string;
let node: string;
let project: ProjectRef;
let fakes: FakeAgents;
const made: string[] = [];

const scratch = (prefix: string): string => {
  const path = realpathSync(mkdtempSync(join(homedir(), prefix)));
  made.push(path);
  return path;
};
const newProject = (): ProjectRef => {
  const root = initializedRoot(false);
  made.push(root);
  const p = unwrap(checkActiveProject(root));
  unwrap(install(p));
  return p;
};

const TABLE = table('codex', 'pi');
const present = (...folders: string[]): void => {
  for (const folder of folders) mkdirSync(join(home, folder), { recursive: true, mode: 0o755 });
};
/** The session folders of both agents. An agent is found by them, and its entry goes into the folder above. */
const CODEX = '.codex/sessions';
const PI = '.pi/agent/sessions';
const options = (over: Partial<JoinOptions> = {}): JoinOptions =>
  ({ env: { HOME: home, PATH: fakes.dir }, source: { node, entry }, table: TABLE, ...over });
const joined = (over: Partial<JoinOptions> = {}, p = project) => joinAgents(p, options(over));

const agentsFile = (p = project): string => join(p.root, archivePath(NAMES.agentsFile));
const machinePath = (): string => join(home, NAMES.machineDir, NAMES.machineFile);
const listedRoots = (): readonly string[] => {
  const machine = unwrap(readMachineFile(home));
  return machine.state === 'valid' ? machine.file.projects.map(row => row.root) : [];
};
/** Every file below the scratch home, with its bytes. */
const snapshot = (): Record<string, string> => Object.fromEntries(
  readdirSync(home, { recursive: true, encoding: 'utf8', withFileTypes: true }).filter(found => !found.isDirectory())
    .map(found => join(found.parentPath, found.name))
    .map(path => [path.slice(home.length), readFileSync(path, 'base64')]),
);

/** The counts of the last scan, with the entry of the agent as it is now. */
function scanned(waiting: number): void {
  const decision = readDecision(project);
  if (decision.state !== 'valid') throw new Error('no decision');
  const counts = {
    cover: coverText(decision.decision.agents['codex']), stored: 2, waiting, folderGone: 0, noAnswer: 0, held: 0,
    overLimit: 0, tooLarge: 0, unknownRows: 0,
  };
  unwrap(writeCache(project, { sessions: new Map(), folders: [], stamp: null, listed: new Set(), counts: { codex: counts } }));
}

beforeEach(() => {
  home = scratch('home-');
  const tool = scratch('tool-');
  entry = join(tool, 'bin.js');
  node = join(tool, 'node');
  for (const path of [entry, node]) writeFileSync(path, '', { mode: 0o755 });
  fakes = installFakeAgents(['codex', 'pi']);
  project = newProject();
});
afterEach(() => {
  fakes.dispose();
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('the gate', () => {
  it('holds only with an active agent other than Claude Code', () => {
    expect([hasOtherAgent(CLAUDE_ONLY), hasOtherAgent(TABLE), hasOtherAgent([])]).toEqual([false, true, false]);
  });

  it('records the yes in the project, and writes nothing else, with no other agent on the machine', () => {
    const before = snapshot();

    expect(joined()).toBeUndefined();

    expect([existsSync(agentsFile()), fakes.calls(), snapshot()]).toEqual([true, [], before]);
  });

  it.each([['beside an agent that is not here', table('codex', 'aider')], ['alone', table('aider')]])(
    'does not count an agent with no place as one on the machine, %s', (_how, rows) => {
      const before = snapshot();

      expect(joined({ table: rows })).toBeUndefined();

      expect([existsSync(agentsFile()), otherAgentHere(rows, { HOME: home }, home), snapshot()]).toEqual([true, false, before]);
    });

  it('takes an agent whose settings folder is there as on the machine, also before its first session', () => {
    present('.codex');

    expect(joined()).toMatchObject(
      { found: [], changed: true, entries: [{ agent: 'codex', state: 'added' }, { agent: 'pi', state: 'no-folder' }] });

    expect(listedRoots()).toEqual([project.root]);
  });

  it('does nothing with a table that has no other agent', () => {
    present('.codex');
    const before = snapshot();

    expect(joinAgents(project, options({ table: CLAUDE_ONLY }))).toBeUndefined();

    expect([existsSync(agentsFile()), fakes.calls(), snapshot()]).toEqual([false, [], before]);
  });

  it('does nothing in a managed project', () => {
    present('.codex');
    unwrap(withLock(project, 0, 2_000, () => writeProjectMode(project, true)));
    const before = snapshot();

    expect(joined({}, unwrap(checkActiveProject(project.root)))).toBeUndefined();

    expect([existsSync(agentsFile()), fakes.calls(), snapshot()]).toEqual([false, [], before]);
  });
});

describe('a run that lets the other agents join', () => {
  it('covers all their sessions, lists the project, adds the entries, and says what it did', () => {
    present(CODEX);

    expect(joined()).toEqual({
      found: ['Codex'], waiting: null, decision: 'written', changed: true,
      entries: [{ agent: 'codex', kind: 'mcp', state: 'added' }, { agent: 'pi', kind: 'mcp', state: 'no-folder' }],
    });

    expect(JSON.parse(readFileSync(agentsFile(), 'utf8'))).toMatchObject({ agents: { codex: { scope: 'all' } } });
    expect(listedRoots()).toEqual([project.root]);
  });

  it('changes nothing the second time', () => {
    present(CODEX, PI);
    joined();
    const before = [snapshot(), readFileSync(agentsFile(), 'utf8')];

    expect(joined()).toMatchObject({ found: ['Codex', 'Pi'], decision: 'unchanged', changed: false });

    expect([snapshot(), readFileSync(agentsFile(), 'utf8')]).toEqual(before);
  });

  it('gives the count of the older sessions that waited before its own write', () => {
    present(CODEX);
    unwrap(coverNewAgents(project, 'hook', { table: TABLE }));
    scanned(40);

    expect(joined()).toMatchObject({ waiting: 40, decision: 'written' });
  });

  it('names no agent that is off in the project', () => {
    present(CODEX, PI);
    writeFileSync(agentsFile(), JSON.stringify({ v: 1, agents: {}, off: ['pi'] }), { mode: 0o600 });

    expect(joined()).toMatchObject({ found: ['Codex'], entries: [{ agent: 'codex', state: 'added' }] });
  });
});

describe('a step that fails stops the steps after it', () => {
  beforeEach(() => present(CODEX));

  it('stops at a busy main lock', () => {
    const report = unwrap(withLock(project, 0, 2_000, () => ok(joined())));

    expect(report).toEqual({ found: ['Codex'], waiting: null, entries: [], failed: 'LOCK_BUSY', changed: false });
    expect([existsSync(agentsFile()), existsSync(machinePath()), fakes.calls()]).toEqual([false, false, []]);
    expect(joined()).toMatchObject({ decision: 'written', entries: [{ state: 'added' }, { state: 'no-folder' }] });
  });

  it('keeps a damaged decision file byte for byte, and lists and adds nothing', () => {
    writeFileSync(agentsFile(), '{"off":', { mode: 0o600 });

    expect(joined()).toEqual({ found: [], waiting: null, entries: [], failed: 'UNTRUSTED_FILE', changed: false });

    expect([readFileSync(agentsFile(), 'utf8'), existsSync(machinePath()), fakes.calls()]).toEqual(['{"off":', false, []]);
  });

  it('adds no entry with an unsafe machine file', () => {
    unwrap(listProject(project, home));
    chmodSync(machinePath(), 0o644);

    expect(joined()).toMatchObject({ decision: 'written', entries: [], failed: 'UNTRUSTED_FILE', changed: true });

    expect(fakes.calls()).toEqual([]);
  });

  it('adds no entry when another project on the list has the same place', () => {
    // Both test projects have the same id, so the second one can not go on the list.
    unwrap(listProject(newProject(), home));

    expect(joined()).toMatchObject({ entries: [], failed: 'taken' });

    expect(fakes.calls()).toEqual([]);
  });
});

describe('an agent is found by its place', () => {
  const row = (key: string): AgentRow => AGENT_TABLE.find(found => found.key === key) as AgentRow;
  const found = (key: string, env: NodeJS.ProcessEnv = {}) => agentFound(row(key), { HOME: home, ...env });

  it('is found when one of its places is there, and reads no content', () => {
    expect(found('codex')).toBe('not-found');
    present('.codex/archived_sessions');
    // A settings file and a session that a reader of content would open.
    for (const file of ['.codex/config.toml', '.codex/archived_sessions/rollout.jsonl']) {
      writeFileSync(join(home, file), 'x');
    }
    unwrap(listProject(project, home));
    forgetOpened();

    expect(found('codex')).toBe('found');

    const codex = join(home, '.codex');
    expect(opened().filter(path => path === codex || path.startsWith(codex + sep))).toEqual([]);
    // The record does see what the sources open.
    unwrap(readMachineFile(home));
    expect(opened()).toContain(machinePath());
  });

  it('looks only at the part before the first name of any folder', () => {
    expect(found('gemini-cli')).toBe('not-found');
    present('.gemini/tmp');
    expect(found('gemini-cli')).toBe('found');
  });

  it('follows the variable of the agent', () => {
    present('moved/sessions');
    expect([found('codex', { CODEX_HOME: join(home, 'moved') }), found('codex')]).toEqual(['found', 'not-found']);
  });

  it.each<readonly [string, string, NodeJS.ProcessEnv]>([
    ['a bad value of the variable', 'codex', { CODEX_HOME: 'relative' }],
    ['an agent with no place outside a project', 'aider', {}],
  ])('is unknown with %s', (_name, key, env) => {
    expect(found(key, env)).toBe('unknown');
  });
});
