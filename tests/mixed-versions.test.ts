// The released versions and this build share one store. Run `npm run build` first, then `npm run test:mixed`. These
// tests have a CI job of their own, because they download the released packages. All sessions hold invented text.
import { execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES } from '@internal/contract';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AgentRow } from '../packages/archive/src/agents/table.js';
import { activeBin } from './helpers/active-bin.js';
import { crushFinish, crushList, crushText, inventedCrush, inventedDatabase } from './helpers/agent-databases.js';
import { emptyRoot } from './helpers/archive-project.js';
import { loggedErrors, recordErrorsUrl, workersEnded, workersEndedWithin } from './helpers/built-bin.js';
import { rolloutLine, thread, writeRollout } from './helpers/codex-rollout.js';
import { installFakeAgents } from './helpers/fake-agent.js';
import { installFakeClaude } from './helpers/fake-claude.js';
import { inventedAgent } from './helpers/invented-agents.js';
import { initialize, line } from './helpers/mcp-wire.js';
import { OLD_ARCHIVES, OLD_CURATIONS, installReleased } from './helpers/released-package.js';
import type { OldArchive, Released } from './helpers/released-package.js';
import { BLOCKED_AGENTS_FOLDER, BLOCKED_CLAUDE_FOLDER } from './setup/inherited-env.js';

const INSTALL_LIMIT_MS = 600_000;
const CHILD_LIMIT_MS = 30_000;
/** A worker with the wake flag waits up to 60 s for the next scan of the other agents. */
const SCAN_WAIT_LIMIT_MS = 90_000;
const ROUNDS = 5;
/** The turns of the long session of each round, so that the first worker still runs when the second one starts. */
const LONG_TURNS = 200;
const AT = '2026-12-29T09:00:00.000Z';
const FAKE_MODEL = fileURLToPath(new URL('../packages/curation/test/fixtures/fake-claude.mjs', import.meta.url));
const THIS_CURATION = fileURLToPath(new URL('../packages/curation/dist/index.js', import.meta.url));

/** The folder of the sessions of each agent in a home. */
const AGENT_FOLDERS: Readonly<Partial<Record<AgentRow['key'], string>>> = {
  codex: '.codex/sessions', pi: '.pi/agent/sessions', 'kimi-code': '.kimi-code/sessions',
  'qwen-code': '.qwen/projects', 'gemini-cli': '.gemini/tmp',
};

const FOUR: readonly AgentRow['key'][] = ['pi', 'kimi-code', 'qwen-code', 'gemini-cli'];
const EVERY_AGENT: readonly AgentRow['key'][] = ['codex', ...FOUR];
/** The files of those agents in which this build writes an entry. */
const ENTRY_FILES: readonly string[] = [
  '.codex/config.toml', '.gemini/settings.json', '.kimi-code/mcp.json', '.pi/agent/mcp.json', '.qwen/settings.json',
];
/** Settings that the person made in other agents. */
const OWN_SETTINGS: Readonly<Record<string, string>> = {
  '.codex/config.toml': 'model = "invented-model"\n',
  '.gemini/settings.json': '{\n  "theme": "invented"\n}\n',
  '.pi/agent/mcp.json': '{\n  "mcpServers": {\n    "lantern": {\n      "command": "lantern",\n      "args": []\n    }\n  }\n}\n',
};

/** The copies of this build that meet a store of an old version, and the files that they make for their entries. */
const NEW_COPIES: readonly (readonly [string, readonly AgentRow['key'][], readonly string[]])[] = [
  ['Codex', ['codex'], ['.codex/config.toml']],
  ['Pi, Kimi Code, Qwen Code and Gemini CLI', FOUR, [
    '.gemini/settings.json', '.gemini/settings.json.archive-backup', '.kimi-code/mcp.json', '.pi/agent/mcp.json',
    '.qwen/settings.json', '.qwen/settings.json.archive-backup',
  ]],
];

// The first 8 digits differ, so that a citation of a session is not ambiguous.
const claudeId = (n: number): string => `${(0x11110000 + n).toString(16)}-1111-4111-8111-111111111111`;
const sha = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** What differs between the old versions. */
interface Differences {
  /** Its note store can use format 2 during doctor, forget and init. */
  readonly acceptsFormat2: boolean;
  /** Its worker removes the wake flag of a hook of another agent, and can wait up to 60 s for its scan. */
  readonly usesWakeFlag: boolean;
  /** Its answer to the MCP entry that this build wrote for Codex. */
  readonly agentServer: { readonly status: number; readonly stdout: string; readonly stderr: string };
  /** Two sessions can share a number while one of its workers runs next to a new one. */
  readonly sharesNumbers: boolean;
}
const EXPECTED: Readonly<Record<OldArchive, Differences>> = {
  '0.2.5': {
    acceptsFormat2: false, usesWakeFlag: false,
    agentServer: { status: 1, stdout: '', stderr: 'BAD_INPUT' }, sharesNumbers: false,
  },
  '0.3.0': {
    acceptsFormat2: false, usesWakeFlag: true,
    agentServer: { status: 0, stdout: '"capabilities":{"tools":{}}', stderr: '' }, sharesNumbers: true,
  },
  '0.4.0': {
    acceptsFormat2: true, usesWakeFlag: true,
    agentServer: { status: 0, stdout: '"capabilities":{"tools":{}}', stderr: '' }, sharesNumbers: false,
  },
};
const FORMAT_1_ARCHIVES = OLD_ARCHIVES.filter(version => !EXPECTED[version].acceptsFormat2);

interface Run {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface Started {
  readonly child: ChildProcess;
  readonly done: Promise<Run>;
}

/** A folder for one program at one path, as a global install of npm has it: an update keeps the path. */
interface Install {
  readonly bin: string;
  old(version: OldArchive): void;
  update(...active: readonly AgentRow['key'][]): void;
}

function makeInstall(released: Released): Install {
  const folder = realpathSync(mkdtempSync(join(homedir(), 'install-')));
  const clear = (): void => rmSync(join(folder, 'dist'), { recursive: true, force: true });
  return {
    bin: join(folder, 'dist', 'bin.js'),
    old: version => {
      clear();
      const from = dirname(dirname(released.bins[version]));
      cpSync(join(from, 'dist'), join(folder, 'dist'), { recursive: true });
      copyFileSync(join(from, 'package.json'), join(folder, 'package.json'));
    },
    update: (...active) => { activeBin(folder, ...active); },
  };
}

/** A git project, a home of its own and the fake programs. No real agent program is on the search path. */
function createWorld(agentEnv: Readonly<Record<string, string>> = {}, at = AT) {
  const home = realpathSync(mkdtempSync(join(homedir(), 'mixed-home-')));
  const root = emptyRoot(true);
  const claude = installFakeClaude();
  const fakes = installFakeAgents(['codex']);
  const blocked = [BLOCKED_CLAUDE_FOLDER, BLOCKED_AGENTS_FOLDER].map(name => join(homedir(), name));
  const system = [dirname(process.execPath), '/usr/bin', '/bin'];
  const env: NodeJS.ProcessEnv = {
    ...agentEnv, HOME: home, PATH: [fakes.dir, claude.dir, ...blocked, ...system].join(delimiter),
  };
  const store = join(root, NAMES.gitDir, NAMES.gitStoreDir);
  const archive = join(store, NAMES.archiveDir);
  const codexHome = join(home, '.codex');
  const sourceFolder = join(home, NAMES.claudeDir, NAMES.claudeProjectsDir, root.replace(/[^A-Za-z0-9]/gu, '-'));
  mkdirSync(sourceFolder, { recursive: true });

  /** One run of a program with a hard time limit. A worker that it starts is recorded for `workersEnded`. */
  const start = (args: readonly string[], input = '', more: NodeJS.ProcessEnv = {}, cwd = root): Started => {
    let child!: ChildProcess;
    const done = new Promise<Run>(resolve => {
      child = execFile(process.execPath, ['--import', recordErrorsUrl(), ...args],
        { cwd, env: { ...env, ...more }, timeout: CHILD_LIMIT_MS, killSignal: 'SIGKILL', maxBuffer: 1 << 22 },
        (failure, stdout, stderr) => resolve({
          status: failure === null ? 0 : typeof failure.code === 'number' ? failure.code : null, stdout,
          // Node says one time that SQLite is experimental. It is no output of the program.
          stderr: stderr.split('\n').filter(line => !/ExperimentalWarning|--trace-warnings/u.test(line)).join('\n'),
        }));
      child.stdin!.on('error', () => undefined);
      child.stdin!.end(input);
    });
    return { child, done };
  };
  const cli = (bin: string, ...args: string[]): Promise<Run> => start([bin, ...args]).done;
  /** A command that must succeed. */
  const ok = async (bin: string, ...args: string[]): Promise<string> => {
    const run = await cli(bin, ...args);
    expect({ args: args.join(' '), status: run.status, stderr: run.stderr }).toEqual(
      { args: args.join(' '), status: 0, stderr: '' });
    return run.stdout;
  };

  const sourcePath = (n: number): string => join(sourceFolder, `${claudeId(n)}${NAMES.jsonlSuffix}`);
  let entries = 0;
  const entry = (type: 'user' | 'assistant', content: unknown, more: object = {}): string => {
    entries += 1;
    return `${JSON.stringify({
      type, uuid: `00000000-0000-4000-8000-${entries.toString(16).padStart(12, '0')}`, parentUuid: null, timestamp: at,
      cwd: root, gitBranch: 'main', version: '2.0.14', message: { role: type, content }, ...more,
    })}\n`;
  };
  /** Add turns of the person to the session file of Claude Code. Each prompt gets one answer. */
  const write = (n: number, ...prompts: string[]): void => {
    const lines = prompts.map(text => entry('user', text, { origin: { kind: 'human' } }) +
      entry('assistant', [{ type: 'text', text: `answer to ${text}` }]));
    appendFileSync(sourcePath(n), lines.join(''));
  };
  /** Add one call of a search tool whose `include_pattern` can name a listed file, and its result. */
  const writeListedCall = (n: number, value: string): void => {
    appendFileSync(sourcePath(n), entry('assistant', [{
      type: 'tool_use', id: 'toolu_listed', name: 'Grep', input: { pattern: 'KEY', include_pattern: 'my config/.en?' },
    }]) + entry('user', [{ type: 'tool_result', tool_use_id: 'toolu_listed', content: value }]));
  };
  const hook = async (bin: string, n: number): Promise<void> => {
    const payload = JSON.stringify({
      hook_event_name: 'Stop', session_id: claudeId(n), agent_id: null, transcript_path: sourcePath(n),
    });
    const run = await start([bin, 'hook', 'Stop'], payload, { [NAMES.claudeProjectDirEnv]: root }).done;
    expect([run.status, run.stderr]).toEqual([0, '']);
  };
  /** Run the hook of each session, and wait until each worker has ended. */
  const capture = async (bin: string, ...sessions: number[]): Promise<void> => {
    for (const n of sessions) {
      await hook(bin, n);
      await workersEnded();
    }
  };
  const worker = (bin: string): Started => start([bin, NAMES.captureWorkerCommand], '', {
    [NAMES.internalEnv]: '1', [NAMES.projectRootEnv]: root, [NAMES.claudeProjectDirEnv]: root,
  });
  const add = (bin: string, id: string, ...prompts: string[]): Promise<Run> => start([bin, 'add'],
    [{ archive: 1, agent: 'my-agent', session: id, folder: root }, ...prompts.map(text => ({ kind: 'prompt', text }))]
      .map(row => `${JSON.stringify(row)}\n`).join('')).done;
  const rollout = (n: number, ...prompts: string[]): string => writeRollout(codexHome, thread(n), { cwd: root, prompts });
  /** The next worker scans the other agents at once, not after 60 s. The rest of the cache stays, for the other version. */
  const readAgentsAgain = (): void => {
    const cache = join(archive, NAMES.agentsCache);
    if (existsSync(cache)) writeFileSync(cache, JSON.stringify({ ...readJson<object>(cache), stamp: null }));
  };

  return {
    home, root, store, archive, codexHome, env, claude, start, cli, ok, sourcePath, write, writeListedCall, hook,
    capture, worker, add, rollout, readAgentsAgain,
  };
}

type World = ReturnType<typeof createWorld>;

const readLines = (path: string): string[] => readFileSync(path, 'utf8').split('\n').filter(line => line !== '');
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

interface Header {
  readonly session_id: string;
  readonly event_count: number;
  readonly capture_seq: number;
  readonly redaction_floor: number;
}

interface Side {
  readonly agent: string;
  readonly native_id: string;
  readonly copy_of: string | null;
  readonly tools?: string;
}

/** The files of the sessions of the store, by name, with their paths. */
function sessionFiles(w: World): ReadonlyMap<string, string> {
  const folder = join(w.archive, NAMES.sessionsDir);
  const names = (readdirSync(folder, { recursive: true }) as string[]).filter(name => name.includes('.'));
  return new Map(names.map(name => [name.slice(name.lastIndexOf('/') + 1), join(folder, name)]));
}

const sessionIds = (w: World): string[] => [...sessionFiles(w).keys()]
  .filter(name => name.endsWith(NAMES.jsonlSuffix)).map(name => name.slice(0, -NAMES.jsonlSuffix.length)).sort();

/** For each session, one digest for each event line, with its seq and its key. */
function storedEvents(w: World): Record<string, string[]> {
  const files = sessionFiles(w);
  return Object.fromEntries(sessionIds(w).map(id => [id, readLines(files.get(`${id}${NAMES.jsonlSuffix}`)!)
    .map(line => {
      const event = JSON.parse(line) as { seq: number; source_uid: string };
      return `${event.seq} ${event.source_uid} ${sha(line)}`;
    })]));
}

const without = <T>(record: Record<string, T>, ...ids: string[]): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([id]) => !ids.includes(id)));

const headerOf = (w: World, id: string): Header => readJson<Header>(sessionFiles(w).get(`${id}${NAMES.jsonSuffix}`)!);
const sideOf = (w: World, id: string): Side | undefined => {
  const path = sessionFiles(w).get(`${id}${NAMES.agentSuffix}`);
  return path === undefined ? undefined : readJson<Side>(path);
};

/** The id in the store of the session of a thread of Codex. */
function codexSession(w: World, n: number): string {
  const id = sessionIds(w).find(one => sideOf(w, one)?.native_id === thread(n));
  if (id === undefined) throw new Error(`Thread ${n} of Codex is not in the store`);
  return id;
}

/** The text of each event of each session. */
const storedTexts = (w: World): string[] => sessionIds(w).flatMap(id =>
  readLines(sessionFiles(w).get(`${id}${NAMES.jsonlSuffix}`)!).map(line => (JSON.parse(line) as { text: string }).text));

/** What is wrong in the files of the store: a damaged line, a seq that is used twice, a count that does not fit. */
function damage(w: World): string[] {
  const found: string[] = [];
  const captures = new Set<number>();
  try {
    for (const id of sessionIds(w)) {
      const header = headerOf(w, id);
      const events = readLines(sessionFiles(w).get(`${id}${NAMES.jsonlSuffix}`)!)
        .map(line => JSON.parse(line) as { seq: number; source_uid: string });
      if (events.some((event, at) => event.seq !== at + 1)) found.push(`${id}: seq`);
      if (new Set(events.map(event => event.source_uid)).size !== events.length) found.push(`${id}: key`);
      if (header.event_count !== events.length) found.push(`${id}: event_count`);
      if (captures.has(header.capture_seq)) found.push(`${id}: capture_seq`);
      captures.add(header.capture_seq);
      const src = sessionFiles(w).get(`${id}${NAMES.sourceSuffix}`);
      if (src !== undefined) readJson(src);
      sideOf(w, id);
    }
    for (const name of [NAMES.tombstones, NAMES.heldFile]) {
      if (existsSync(join(w.archive, name))) readLines(join(w.archive, name)).forEach(line => JSON.parse(line));
    }
  } catch (error) {
    found.push(String(error));
  }
  return found;
}

/** The report of one part in the output of `doctor`. */
function report(output: string, part: string): Record<string, any> {
  const start = output.indexOf(`${part}: {`);
  const end = output.indexOf('\n}', start);
  return JSON.parse(output.slice(start + part.length + 2, end + 2)) as Record<string, any>;
}

/** Each file below a folder with a digest of its bytes. */
function files(folder: string): Record<string, string> {
  return Object.fromEntries(readdirSync(folder, { recursive: true, withFileTypes: true }).filter(one => one.isFile())
    .map(one => join(one.parentPath, one.name)).sort()
    .map(path => [path.slice(folder.length + 1), sha(readFileSync(path, 'base64'))]));
}

/** The files that two looks at a folder do not have in common. */
function difference(before: Record<string, string>, after: Record<string, string>) {
  return {
    added: Object.keys(after).filter(name => !(name in before)),
    changed: Object.keys(before).filter(name => name in after && after[name] !== before[name]),
    removed: Object.keys(before).filter(name => !(name in after)),
  };
}

const PROMPTS = {
  first: ['alpha question', 'beta question', 'kappa question'],
  // A session with the same first two messages as a forgotten one is held.
  forgotten: ['epsilon secret plan for the invented lantern shop', 'lambda second step of the invented secret plan'],
  third: ['eta question', 'theta question', 'iota question'],
};

/**
 * A store that this build wrote: sessions of Claude Code, two threads of Codex of which one is a fork with a copied
 * turn, sessions from `add`, one forgotten session and one held session.
 */
async function newStore(w: World, bin: string): Promise<void> {
  w.write(1, ...PROMPTS.first);
  w.write(2, ...PROMPTS.forgotten);
  w.write(3, ...PROMPTS.third);
  mkdirSync(join(w.codexHome, 'sessions'), { recursive: true });
  w.rollout(1, 'gamma request');
  const fork = writeRollout(w.codexHome, thread(2), { cwd: w.root, fork: thread(1), prompts: [] });
  const turn = (id: string, message: string): string =>
    rolloutLine(AT, 'event_msg', { type: 'task_started', turn_id: id }) +
    rolloutLine(AT, 'event_msg', { type: 'user_message', message });
  // The first turn is older than the thread, so the fork copied it.
  appendFileSync(fork, turn('01a2c23a-0000-7000-8000-000000000001', 'gamma request') +
    turn('01a2c23b-3000-7000-8000-000000000001', 'zeta fork request'));
  await w.ok(bin, 'init');
  await w.capture(bin, 1, 2, 3);
  expect(await w.add(bin, 'run-42', 'delta added request')).toMatchObject({ status: 0, stderr: '' });
  await w.ok(bin, 'forget', claudeId(2));
  const held = await w.add(bin, 'run-43', ...PROMPTS.forgotten);
  expect(held.stdout + held.stderr).toContain('held');
  await workersEnded();
  // Two of Claude Code, two threads of Codex and one from `add`. The held one is not in the store.
  expect(sessionIds(w)).toHaveLength(5);
  expect(sideOf(w, codexSession(w, 2))?.copy_of).toBe(codexSession(w, 1));
}

/** A store that an old version wrote: the same sessions of Claude Code, and the same one forgotten. */
async function ownStore(w: World, bin: string): Promise<void> {
  w.write(1, ...PROMPTS.first);
  w.write(2, ...PROMPTS.forgotten);
  w.write(3, ...PROMPTS.third);
  await w.ok(bin, 'init');
  await w.capture(bin, 1, 2, 3);
  await w.ok(bin, 'forget', claudeId(2));
  await workersEnded();
}

/** Each command of the old versions. `show` cites the first event of `shown`. */
async function everyCommand(w: World, bin: string, shown: string, found: string): Promise<Record<string, Run>> {
  const commands: readonly (readonly [string, readonly string[]])[] = [
    ['list', ['forget', '--match', '.']],
    ['search', ['recall', 'search', found]],
    ['show', ['recall', 'show', `${shown.slice(0, 8)}#1`]],
    ['forget', ['forget', claudeId(1)]],
    ['rerun', ['redact', '--rerun']],
    ['reindex', ['reindex']],
    ['doctor', ['doctor']],
  ];
  const runs: Record<string, Run> = {};
  for (const [name, args] of commands) {
    runs[name] = await w.cli(bin, ...args);
    await workersEnded();
  }
  return runs;
}

const outcomes = (runs: Record<string, Run>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(runs).map(([name, { status, stderr }]) => [name, { status, stderr }]));

/** What `doctor` says of the hooks, the MCP entry, the error log and the note store. */
function health(runs: Record<string, Run>) {
  const output = runs['doctor']!.stdout;
  const { hooks, recall, errorLog } = report(output, NAMES.archiveDir);
  return { hooks, recall, errorLog, notes: report(output, NAMES.curationDir)['store'] };
}

const LESSON = {
  type: 'lesson', title: 'Keep the lantern list short', line: 'Keep the lantern list short.',
  body: 'A short list is easy to check.', why: 'The person asked twice.',
};

/**
 * Run a note worker with a stand-in for the model and return the text it got. `init` records the path of `claude`,
 * so the stand-in takes that place for the run of the worker.
 */
async function noteWorker(w: World, args: readonly string[], options: {
  readonly reply?: object; readonly modelRuns?: boolean;
} = {}): Promise<string | null> {
  const { modelRuns = true, reply = {
    deltas: [{ kind: 'add', citations: [`${claudeId(1)}#1`, `${claudeId(3)}#1`], fields: LESSON }],
  } } = options;
  const program = join(w.claude.dir, 'claude');
  const fake = readFileSync(program, 'utf8');
  const dump = join(w.claude.dir, 'dump.json');
  rmSync(dump, { force: true });
  writeFileSync(join(w.claude.dir, 'mode.json'), JSON.stringify({ mode: 'valid', reply: JSON.stringify(reply) }));
  copyFileSync(FAKE_MODEL, program);
  chmodSync(program, 0o755);
  const run = await w.start(args, '', {
    [NAMES.internalEnv]: '1', [NAMES.projectRootEnv]: w.root, [NAMES.claudeProjectDirEnv]: w.root,
  }, w.home).done;
  await workersEnded();
  writeFileSync(program, fake);
  writeFileSync(join(w.claude.dir, 'mode.json'), '{}');
  expect([run.status, run.stderr, existsSync(dump)]).toEqual([0, '', modelRuns]);
  return modelRuns ? readJson<{ stdin: string }>(dump).stdin : null;
}

/** A new note waits for a second look, at least 30 minutes later. Here the person accepts it. Returns the notes before and after. */
async function acceptNote(w: World, curation: readonly string[]): Promise<{ readonly waiting: Run; readonly accepted: Run }> {
  const waiting = await w.start([...curation, 'notes']).done;
  const listed = await w.start([...curation, 'list']).done;
  expect(listed).toMatchObject({ status: 0, stderr: '', stdout: expect.stringContaining(LESSON.title) });
  const code = /archive curation accept (\S+)/u.exec(listed.stdout)?.[1] ?? 'no code in the list';
  expect(await w.start([...curation, 'accept', code]).done).toMatchObject({ status: 0, stderr: '' });
  return { waiting, accepted: await w.start([...curation, 'notes']).done };
}

const NEW_AGENT_SETTINGS = {
  opencode: '.config/opencode/opencode.json', crush: '.config/crush/crush.json', goose: '.agents/plugins/archive/.mcp.json',
} as const;

/** Read the command and arguments from each agent's entry. */
function newAgentCommands(w: World): [string, readonly string[]][] {
  type OpenCodeEntry = { command: string[] };
  type StdioEntry = { command: string; args: string[] };
  const open = readJson<{ mcp: Record<string, OpenCodeEntry> }>(join(w.home, NEW_AGENT_SETTINGS.opencode));
  const crush = readJson<{ mcp: Record<string, StdioEntry> }>(join(w.home, NEW_AGENT_SETTINGS.crush));
  const goose = readJson<{ mcpServers: Record<string, StdioEntry> }>(join(w.home, NEW_AGENT_SETTINGS.goose));
  const stdio = (entry: StdioEntry): string[] => [entry.command, ...entry.args];
  return [
    ['opencode', open.mcp[NAMES.mcpServer]!.command],
    ['crush', stdio(crush.mcp[NAMES.mcpServer]!)],
    ['goose', stdio(goose.mcpServers[NAMES.mcpServer]!)],
  ];
}

describe('old and new versions on one store', () => {
  let released: Released;
  beforeAll(async () => {
    released = await installReleased();
  }, INSTALL_LIMIT_MS);
  afterAll(() => released?.close());
  // Also after a test that failed, no worker may still write when the next test starts. Only then can one still wait.
  afterEach(({ task }) => (task.result?.state === 'pass' ? workersEnded() : workersEndedWithin(SCAN_WAIT_LIMIT_MS)),
    SCAN_WAIT_LIMIT_MS + 10_000);

  async function readNewStore(version: OldArchive): Promise<void> {
    const own = createWorld();
    const ownInstall = makeInstall(released);
    ownInstall.old(version);
    await ownStore(own, ownInstall.bin);
    const expected = await everyCommand(own, ownInstall.bin, claudeId(3), 'alpha');

    const w = createWorld();
    const install = makeInstall(released);
    install.update('codex');
    await newStore(w, install.bin);
    const before = storedEvents(w);
    const stored = sessionIds(w);
    const codex = codexSession(w, 1);
    const held = readFileSync(join(w.archive, NAMES.heldFile), 'utf8');
    install.old(version);

    const runs = await everyCommand(w, install.bin, codex, 'gamma');

    const { acceptsFormat2 } = EXPECTED[version];
    expect(outcomes(runs)).toEqual(acceptsFormat2 ? outcomes(expected) : { ...outcomes(expected),
      list: { status: 1, stderr: 'not clean: the search did not finish\n' },
      forget: { status: 1, stderr: expect.stringContaining('UNTRUSTED_FILE') },
    });
    expect(health(runs)).toEqual(acceptsFormat2 ? health(expected)
      : { ...health(expected), notes: { state: 'refused', check: 'UNTRUSTED_FILE' } });
    for (const id of stored) expect(runs['list']!.stdout).toContain(id);
    expect(runs['search']!.stdout).toContain(codex.slice(0, 8));
    expect(runs['show']!.stdout).toContain('gamma request');
    expect(storedEvents(w)).toEqual(acceptsFormat2 ? without(before, claudeId(1)) : before);
    // The prompts of the forgotten session are too short for a line in this list.
    expect(readFileSync(join(w.archive, NAMES.heldFile), 'utf8')).toBe(held);
    expect(damage(w)).toEqual([]);

    install.update('codex');
    const listed = await w.ok(install.bin, 'forget', '--match', '.');
    for (const id of sessionIds(w)) expect(listed).toContain(id);
    expect(await w.ok(install.bin, 'recall', 'search', 'gamma')).toContain(codex.slice(0, 8));
    await w.ok(install.bin, 'doctor');
  }

  it.each(FORMAT_1_ARCHIVES)('reads the archive with %s and refuses forget with a format 2 note store',
    readNewStore, 120_000);

  it('reads the archive and forgets with a format 2 note store in 0.4.0',
    () => readNewStore('0.4.0'), 120_000);

  it.each(OLD_CURATIONS.filter(version => version !== '0.4.0'))('refuses format 2 in curation %s and lets this build write notes', async library => {
    const w = createWorld();
    const install = makeInstall(released);
    install.update('codex');
    await newStore(w, install.bin);
    const before = storedEvents(w);
    const old = released.curation[library];
    const { status, stderr } = await w.start([...old, 'status']).done;
    expect(status).toBe(1);
    expect(stderr).toContain('UNTRUSTED_FILE');
    await w.start([...old, 'worker'], '', {
      [NAMES.internalEnv]: '1', [NAMES.projectRootEnv]: w.root, [NAMES.claudeProjectDirEnv]: w.root,
    }, w.home).done;
    expect(await w.ok(install.bin, 'curation', 'status')).toContain('items: 0');

    const curation = [released.program, THIS_CURATION];
    await noteWorker(w, [...curation, 'worker']);
    await acceptNote(w, curation);

    expect(await w.ok(install.bin, 'notes', 'lantern')).toContain(LESSON.title);
    expect(await w.ok(install.bin, 'curation', 'status')).toContain('items: 1');
    expect(storedEvents(w)).toEqual(before);
    expect(damage(w)).toEqual([]);
  }, 120_000);

  it('reads format 2 and writes notes with curation 0.4.0', async () => {
    const w = createWorld();
    const install = makeInstall(released);
    install.update('codex');
    await newStore(w, install.bin);
    const before = storedEvents(w);
    const old = released.curation['0.4.0'];

    expect(await w.start([...old, 'status']).done).toMatchObject({
      status: 0, stderr: '', stdout: expect.stringContaining('items: 0'),
    });
    await noteWorker(w, [...old, 'worker']);
    const { waiting, accepted } = await acceptNote(w, old);
    expect([waiting.status, waiting.stderr, accepted.status, accepted.stderr]).toEqual([0, '', 0, '']);
    expect(waiting.stdout).not.toContain(LESSON.title);
    expect(accepted.stdout).toContain(LESSON.title);

    expect(await w.ok(install.bin, 'notes', 'lantern')).toContain(LESSON.title);
    expect(await w.ok(install.bin, 'curation', 'status')).toContain('items: 1');
    expect(storedEvents(w)).toEqual(before);
    expect(damage(w)).toEqual([]);
  }, 120_000);

  it.each(OLD_ARCHIVES)('runs status, the note worker and notes of the curation of this build on a store of %s', async version => {
    const w = createWorld();
    const install = makeInstall(released);
    install.old(version);
    w.write(1, ...PROMPTS.first);
    w.write(3, ...PROMPTS.third);
    await w.ok(install.bin, 'init');
    await w.capture(install.bin, 1, 3);
    // The same program as for an old library, with the library of this build.
    const curation = [released.program, THIS_CURATION];
    const status = () => w.start([...curation, 'status']).done;
    const first = await status();

    await noteWorker(w, [...curation, 'worker']);

    const after = await status();
    expect([first.status, first.stderr, after.status, after.stderr]).toEqual([0, '', 0, '']);
    expect([first.stdout, after.stdout]).toEqual([expect.stringContaining('items: 0'), expect.stringContaining('items: 1')]);
    const { waiting, accepted } = await acceptNote(w, curation);
    expect([waiting.status, waiting.stderr, accepted.status, accepted.stderr]).toEqual([0, '', 0, '']);
    expect(waiting.stdout).not.toContain(LESSON.title);
    expect(accepted.stdout).toContain(LESSON.title);
    expect(damage(w)).toEqual([]);
  }, 120_000);

  it.each(OLD_ARCHIVES)('lets a worker of %s and a new worker write at the same time, five times', async version => {
    const w = createWorld();
    const install = makeInstall(released);
    install.update('codex');
    const bins = [released.bins[version], install.bin] as const;
    const thread1 = w.rollout(1, 'codex request of round 0');
    await w.ok(install.bin, 'init');
    const workerPid = join(w.archive, NAMES.workerPid);
    const prompts: string[] = [];
    const codexPrompts = ['codex request of round 0'];
    const added: string[] = [];
    /** Wait until the file names this worker as the one that runs. */
    const runsAs = async ({ child }: Started): Promise<void> => {
      const taken = (): boolean => existsSync(workerPid) && readFileSync(workerPid, 'utf8').includes(`"pid":${child.pid},`);
      for (let step = 0; step < 5_000 && !taken(); step += 1) await sleep(2);
      expect(taken()).toBe(true);
    };

    for (let round = 1; round <= ROUNDS; round += 1) {
      // With a live process in this file, a hook queues its item and starts no worker.
      writeFileSync(workerPid, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }), { mode: 0o600 });
      const short = `short question of round ${round}`;
      const long = Array.from({ length: LONG_TURNS }, (_, at) => `question ${at} of round ${round}`);
      w.write(1, short);
      w.write(10 + round, ...long);
      prompts.push(short, ...long);
      appendFileSync(thread1, rolloutLine(AT, 'event_msg', { type: 'user_message', message: `codex request of round ${round}` }));
      codexPrompts.push(`codex request of round ${round}`);
      w.readAgentsAgain();
      await w.hook(bins[0], 1);
      await w.hook(bins[1], 10 + round);
      rmSync(workerPid);

      // The old worker goes first in one round, the new one in the next.
      const [first, second] = round % 2 === 1 ? bins : [bins[1], bins[0]] as const;
      const one = w.worker(first);
      await runsAs(one);
      // The second worker starts while the first one runs. With the file gone, only the lock of the store orders them.
      rmSync(workerPid);
      const two = w.worker(second);
      await runsAs(two);
      expect(one.child.exitCode).toBeNull();
      const sent = w.add(install.bin, `round-${round}`, `added request of round ${round}`);
      added.push(`added request of round ${round}`);
      for (const run of await Promise.all([one.done, two.done, sent])) {
        expect([run.status, run.stderr]).toEqual([0, '']);
      }
      await workersEnded();
      const shared = (one: string): boolean => EXPECTED[version].sharesNumbers && one.endsWith(': capture_seq');
      expect(damage(w).filter(one => !shared(one))).toEqual([]);
    }

    // One more capture of this build leaves each session with a number of its own.
    w.write(1, 'question after the rounds');
    prompts.push('question after the rounds');
    await w.capture(install.bin, 1);
    expect(damage(w)).toEqual([]);

    const texts = storedTexts(w);
    const times = new Map<string, number>();
    for (const text of texts) times.set(text, (times.get(text) ?? 0) + 1);
    const wanted = [...prompts, ...prompts.map(text => `answer to ${text}`), ...codexPrompts, ...added];
    expect(wanted.filter(text => times.get(text) !== 1)).toEqual([]);
    expect(texts).toHaveLength(wanted.length);
    expect(existsSync(join(w.archive, NAMES.tombstones))).toBe(false);
    // A worker that finds the writes of the other one gives way and keeps its item. No other error happens.
    const errorLog = join(w.archive, NAMES.errorLog);
    const codes = existsSync(errorLog) ? readLines(errorLog).map(line => (JSON.parse(line) as { code: string }).code) : [];
    // The old version alone also refuses a file that another process replaces at that moment, and keeps its item.
    const refusedByOld = loggedErrors().filter(one => one.log === errorLog && one.bin === bins[0] && one.code === 'UNTRUSTED_FILE');
    expect(codes.filter(code => code !== 'CONCURRENT_CHANGE' && code !== 'LOCK_BUSY')).toEqual(refusedByOld.map(one => one.code));
    expect(report(await w.ok(install.bin, 'doctor'), NAMES.archiveDir)['queue']).toEqual({ backlog: 0, overflow: false });
  }, 300_000);

  it.each(OLD_ARCHIVES)('keeps each event and each forgotten session through new, %s and new again', async version => {
    const w = createWorld();
    const install = makeInstall(released);
    install.update('codex');
    w.write(1, ...PROMPTS.first);
    w.write(2, ...PROMPTS.forgotten);
    w.write(3, ...PROMPTS.third);
    w.rollout(1, 'gamma request');
    const forgottenRollout = w.rollout(4, 'omicron rollout request of the invented shop', 'second rollout request of the shop');
    await w.ok(install.bin, 'init');
    await w.capture(install.bin, 1, 2, 3);
    expect(await w.add(install.bin, 'run-42', 'delta added request')).toMatchObject({ status: 0, stderr: '' });
    await w.ok(install.bin, 'forget', claudeId(2));
    await workersEnded();
    const before = storedEvents(w);
    const forgottenThread = codexSession(w, 4);

    const heldFile = join(w.archive, NAMES.heldFile);
    const held = readFileSync(heldFile, 'utf8');
    install.old(version);
    if (!EXPECTED[version].acceptsFormat2) {
      const refused = await w.cli(install.bin, 'forget', claudeId(3), forgottenThread);
      expect(refused).toMatchObject({ status: 1, stderr: expect.stringContaining('UNTRUSTED_FILE') });
      expect(storedEvents(w)).toEqual(before);
      install.update('codex');
    }
    await w.ok(install.bin, 'forget', claudeId(3), forgottenThread);
    if (!EXPECTED[version].acceptsFormat2) install.old(version);
    const heldNow = readFileSync(heldFile, 'utf8');
    expect(heldNow.startsWith(held)).toBe(true);
    // Only the thread has prompts that are long enough for a line.
    expect(heldNow.slice(held.length).split('\n').filter(line => line !== '')
      .map(line => (JSON.parse(line) as { session_id: string }).session_id))
      .toEqual([forgottenThread]);
    // The source files of the forgotten sessions are still there, and they grow.
    w.write(1, 'sigma question in the old version');
    w.write(3, 'tau question after the forget');
    appendFileSync(forgottenRollout, rolloutLine(AT, 'event_msg', { type: 'user_message', message: 'upsilon request after the forget' }));
    // A hook of another agent asks the next worker of this build for a read with this flag.
    const wake = join(w.archive, NAMES.wakeFlag);
    w.readAgentsAgain();
    writeFileSync(wake, '', { mode: 0o600 });
    await w.capture(install.bin, 1, 3);
    expect(existsSync(wake)).toBe(!EXPECTED[version].usesWakeFlag);
    await w.ok(install.bin, 'redact', '--rerun');
    await w.ok(install.bin, 'reindex');
    const sideFile = `${forgottenThread}${NAMES.agentSuffix}`;
    expect(sessionFiles(w).has(sideFile)).toBe(false);

    install.update('codex');
    w.write(1, 'phi question in the new version');
    w.write(2, 'chi question after the forget');
    w.rollout(5, 'psi request of a new thread');
    // A fork of the forgotten thread holds a copy of its first turn.
    const fork = writeRollout(w.codexHome, thread(6), { cwd: w.root, fork: thread(4), prompts: [] });
    appendFileSync(fork, rolloutLine(AT, 'event_msg', { type: 'task_started', turn_id: '01a2c23a-0000-7000-8000-000000000001' }) +
      rolloutLine(AT, 'event_msg', { type: 'user_message', message: 'omicron rollout request of the invented shop' }));
    w.readAgentsAgain();
    await w.capture(install.bin, 1, 2, 3);
    expect(existsSync(wake)).toBe(false);

    const after = storedEvents(w);
    // The new thread shows that the new worker read the files of Codex.
    const fresh = codexSession(w, 5);
    expect(Object.keys(after).sort()).toEqual(
      [...Object.keys(without(before, claudeId(3), forgottenThread)), fresh].sort());
    expect(without(after, claudeId(1), fresh)).toEqual(without(before, claudeId(1), claudeId(3), forgottenThread));
    expect(after[claudeId(1)]!.slice(0, before[claudeId(1)]!.length)).toEqual(before[claudeId(1)]);
    // The turns of the old version and of the new version, each with its answer.
    expect(after[claudeId(1)]).toHaveLength(before[claudeId(1)]!.length + 4);
    const gone = [claudeId(2), claudeId(3), forgottenThread];
    expect([...sessionFiles(w).keys()].filter(name => gone.some(id => name.startsWith(id)))).toEqual([]);
    for (const term of ['epsilon', 'eta', 'omicron', 'upsilon']) {
      expect(await w.ok(install.bin, 'recall', 'search', term)).toBe('No results.\n');
    }
    expect(damage(w)).toEqual([]);
    await w.ok(install.bin, 'doctor');
  }, 180_000);

  it.each(NEW_COPIES)('adds only its own lists on a store of 0.2.5, with %s active', async (_, active, settings) => {
    const w = createWorld();
    const install = makeInstall(released);
    install.old('0.2.5');
    w.write(1, ...PROMPTS.first);
    w.write(2, ...PROMPTS.forgotten);
    w.write(3, ...PROMPTS.third);
    await w.ok(install.bin, 'init');
    await w.capture(install.bin, 1, 2, 3);
    await w.ok(install.bin, 'forget', claudeId(2));
    await noteWorker(w, [install.bin, NAMES.curationWorkerCommand]);
    const notes = await w.ok(install.bin, 'notes', 'lantern');
    expect(notes).toContain(LESSON.title);
    for (const key of active) mkdirSync(join(w.home, AGENT_FOLDERS[key]!), { recursive: true });
    const before = storedEvents(w);
    const storeBefore = files(w.store);
    const homeBefore = files(w.home);

    install.update(...active);
    // The first hook of the new version starts its worker.
    await w.capture(install.bin, 1);

    // Each file of the old store keeps its bytes: ids, keys, events, offsets and notes. The new files are the list of
    // the agents and the cache of what the worker read.
    expect(difference(storeBefore, files(w.store))).toEqual({
      added: [join(NAMES.archiveDir, NAMES.agentsCache), join(NAMES.archiveDir, NAMES.agentsFile)].sort(),
      changed: [], removed: [],
    });
    const machine = [NAMES.nonGitInstallLock, NAMES.machineFile].map(name => join(NAMES.machineDir, name));
    expect(difference(homeBefore, files(w.home))).toEqual(
      { added: [...machine, ...settings].sort(), changed: [], removed: [] });
    const listed = readJson<{ projects: { root: string }[] }>(join(w.home, NAMES.machineDir, NAMES.machineFile));
    expect(listed.projects.map(row => row.root)).toEqual([w.root]);

    // Nor does a later hook of a session store a thing again, also not of the forgotten one.
    await w.capture(install.bin, 3, 2);
    expect(storedEvents(w)).toEqual(before);
    expect(await w.ok(install.bin, 'notes', 'lantern')).toBe(notes);
    const status = await w.ok(install.bin, 'curation', 'status');
    expect(status).toContain('items: 1');
    expect(status).not.toContain('failed');
    const doctor = await w.ok(install.bin, 'doctor');
    const archive = report(doctor, NAMES.archiveDir);
    expect(health({ doctor: { status: 0, stdout: doctor, stderr: '' } })).toEqual({
      hooks: { missing: [], foreign: [], unresolvable: false }, recall: { mcp: 'registered', cliOnly: false },
      errorLog: { lines: 0, last: null }, notes: { state: 'open', check: 'ok', upgradeNote: 'The store waits for the format 2 upgrade.' },
    });
    const agents = (archive['otherAgents'] as { agents: { agent: string; entry?: Record<string, string> }[] }).agents;
    const entries = agents.filter(one => one.entry !== undefined);
    expect(entries.map(one => one.agent)).toEqual(active);
    expect(entries.flatMap(one => Object.values(one.entry!)).filter(state => state !== 'ours')).toEqual([]);
    expect(damage(w)).toEqual([]);
  }, 180_000);

  // 0.3.0 has the rules of this build, so only a session of 0.2.5 has older ones.
  it('judges a session of 0.2.5 again only at `redact --rerun` of this build', async () => {
    const version = '0.2.5';
    const w = createWorld();
    const install = makeInstall(released);
    install.old(version);
    w.write(1, ...PROMPTS.first);
    w.writeListedCall(1, 'first value of a listed file');
    await w.ok(install.bin, 'init');
    await w.capture(install.bin, 1);
    const holds = (value: string): boolean => storedTexts(w).includes(value);
    const floor = (): number => headerOf(w, claudeId(1)).redaction_floor;
    const old = 3;
    // The rules of the old version keep the result of this call.
    expect([holds('first value of a listed file'), floor()]).toEqual([true, old]);

    install.update('codex');
    await w.capture(install.bin, 1);
    expect([holds('first value of a listed file'), floor()]).toEqual([true, old]);
    expect(await w.ok(install.bin, 'redact', '--rerun')).toBe('redacted 1 session, 0 already current\n');
    expect([holds('first value of a listed file'), floor()]).toEqual([false, 4]);
    const judged = files(join(w.archive, NAMES.sessionsDir));

    install.old(version);
    expect(await w.ok(install.bin, 'redact', '--rerun')).toBe('redacted 0 sessions, 1 already current\n');
    expect([holds('first value of a listed file'), floor()]).toEqual([false, 4]);
    expect(files(join(w.archive, NAMES.sessionsDir))).toEqual(judged);

    // A turn that the old version adds is judged by its rules, and the session counts as judged by them.
    w.writeListedCall(1, 'second value of a listed file');
    await w.capture(install.bin, 1);
    expect([holds('second value of a listed file'), floor()]).toEqual([true, old]);
    install.update('codex');
    expect(await w.ok(install.bin, 'redact', '--rerun')).toBe('redacted 1 session, 0 already current\n');
    expect([holds('second value of a listed file'), floor()]).toEqual([false, 4]);
    expect(damage(w)).toEqual([]);
  }, 180_000);

  it.each(OLD_ARCHIVES)('changes nothing at `redact --rerun` of %s on a store of this build', async version => {
    const w = createWorld();
    const install = makeInstall(released);
    install.update('codex');
    w.write(1, ...PROMPTS.first);
    w.writeListedCall(1, 'first value of a listed file');
    w.rollout(1, 'gamma request');
    await w.ok(install.bin, 'init');
    await w.capture(install.bin, 1);
    codexSession(w, 1);
    expect(storedTexts(w)).not.toContain('first value of a listed file');
    const sessions = files(join(w.archive, NAMES.sessionsDir));

    install.old(version);

    expect(await w.ok(install.bin, 'redact', '--rerun')).toBe('redacted 0 sessions, 2 already current\n');
    expect(files(join(w.archive, NAMES.sessionsDir))).toEqual(sessions);
  }, 120_000);

  it('repairs the shared number that an interrupted write of 0.3.0 leaves, and 0.3.0 works on the store again', async () => {
    const w = createWorld();
    const install = makeInstall(released);
    install.old('0.3.0');
    w.write(1, ...PROMPTS.first);
    w.write(3, ...PROMPTS.third);
    await w.ok(install.bin, 'init');
    await w.capture(install.bin, 1, 3);
    // As the next write after an interrupted one leaves it: the header of session 1 has the number of session 3.
    const header = sessionFiles(w).get(`${claudeId(1)}${NAMES.jsonSuffix}`)!;
    writeFileSync(header, `${JSON.stringify({ ...headerOf(w, claudeId(1)), capture_seq: headerOf(w, claudeId(3)).capture_seq })}\n`);
    expect(damage(w)).toEqual([`${claudeId(3)}: capture_seq`]);
    const refused = await w.add(install.bin, 'run-50', 'refused added request');
    expect(refused.stdout + refused.stderr).toContain('IO_ERROR');
    const before = storedEvents(w);

    install.update('codex');
    w.write(1, 'rho question after the repair');
    await w.capture(install.bin, 1);

    expect(damage(w)).toEqual([]);
    const after = storedEvents(w);
    for (const [id, events] of Object.entries(before)) expect(after[id]?.slice(0, events.length)).toEqual(events);
    expect(storedTexts(w)).toContain('rho question after the repair');

    // A read of the notes does not upgrade their store, so 0.3.0 can still use it.
    await w.ok(install.bin, 'curation', 'status');
    install.old('0.3.0');
    const listed = await w.ok(install.bin, 'forget', '--match', '.');
    for (const id of sessionIds(w)) expect(listed).toContain(id);
    expect(await w.add(install.bin, 'run-51', 'added request after the repair')).toMatchObject({ status: 0, stderr: '' });
    await w.ok(install.bin, 'forget', claudeId(3));
    await workersEnded();
    expect(storedTexts(w)).toContain('added request after the repair');
    expect(sessionIds(w)).not.toContain(claudeId(3));
    expect(damage(w)).toEqual([]);
  }, 120_000);

  it('keeps a database mark and a held session through a full scan of 0.4.0', async () => {
    const global = emptyRoot();
    const other = emptyRoot(true);
    const w = createWorld({ CRUSH_GLOBAL_DATA: global });
    const install = makeInstall(released);
    install.update('codex', 'crush');
    const data = join(w.root, '.crush');
    const crush = inventedCrush(data);
    const otherText = 'The other project uses a violet wrench.';
    crush.session('other-crush-session', Math.floor(Date.parse(AT) / 1000));
    crush.message('other-crush-session', 'user', [crushText(otherText), crushFinish('stop')]);
    const own = { path: w.root, data_dir: data };
    crushList(global, [own, { path: other, data_dir: data }]);
    await w.ok(install.bin, 'init');
    w.write(1, ...PROMPTS.first);
    await w.capture(install.bin, 1);
    expect(storedTexts(w)).not.toContain(otherText);
    const added = await w.add(install.bin, 'before-forget', ...PROMPTS.forgotten);
    expect(added.status).toBe(0);
    const id = sessionIds(w).find(one => sideOf(w, one)?.native_id === 'before-forget');
    expect(id).toBeDefined();
    await w.ok(install.bin, 'forget', id!);
    const held = await w.add(install.bin, 'after-forget', ...PROMPTS.forgotten);
    expect(held.stdout + held.stderr).toContain('held');
    const cache = join(w.archive, NAMES.agentsCache);
    const heldIds = () => readJson<{ held: string[] }>(cache).held;
    const before = heldIds();
    expect(before).toHaveLength(1);

    install.old('0.4.0');
    w.rollout(21, 'Invented Codex input for the full scan.');
    w.readAgentsAgain();
    w.write(1, 'Invented input for the old scan.');
    await w.capture(install.bin, 1);
    expect(storedTexts(w)).toContain('Invented Codex input for the full scan.');
    expect(heldIds()).toEqual(before);

    install.update('codex', 'crush');
    crushList(global, [own]);
    w.readAgentsAgain();
    w.write(1, 'Invented input after the return.');
    await w.capture(install.bin, 1);
    expect(heldIds()).toEqual(before);
    expect(storedTexts(w)).not.toContain(otherText);
    expect(await w.ok(install.bin, 'doctor')).toContain('another project used this database before');
  }, 300_000);

  it('keeps sessions of new agents through 0.4.0 and back', async () => {
    const folder = realpathSync(mkdtempSync(join(homedir(), 'mixed-agents-')));
    const open = inventedAgent('opencode-2', folder);
    const crush = inventedAgent('crush', folder);
    const freshAt = new Date((Math.floor(Date.now() / 1_000) - 60) * 1_000).toISOString();
    const w = createWorld({ ...open.env, ...crush.env }, freshAt);
    const install = makeInstall(released);
    install.update('opencode', 'crush', 'goose');
    for (const agent of ['opencode', 'crush', 'goose']) mkdirSync(join(w.home, '.config', agent), { recursive: true });
    writeFileSync(join(w.home, '.config/goose/config.yaml'), 'extensions: {}\n');
    const gooseFolder = join(folder, 'goose/sessions');
    mkdirSync(gooseFolder, { recursive: true });
    copyFileSync(inventedDatabase('goose', folder).file, join(gooseFolder, 'sessions.db'));
    const openText = 'The silver gate needs a new hinge.';
    const crushText = 'Put the red lantern on the oak shelf.';
    const freshText = 'Set the new brass latch on the bench.';
    const addOpen = (name: string, text: string, at = freshAt): void => {
      open.add(name, { folder: w.root, at });
      open.prompt(name, text);
      open.answer(name, `answer to ${text}`);
    };
    const yesterday = new Date(Date.parse(freshAt) - 86_400_000).toISOString();
    addOpen('ses_1', openText, yesterday);
    crush.add('crush-1', { folder: w.root, at: freshAt });
    crush.prompt('crush-1', crushText);
    crush.answer('crush-1', `answer to ${crushText}`);
    w.write(1, ...PROMPTS.first);
    const init = await w.ok(install.bin, 'init');
    const settings = Object.values(NEW_AGENT_SETTINGS).map(name => join(w.home, name));
    expect(settings.filter(path => !existsSync(path)), init).toEqual([]);
    await w.capture(install.bin, 1);
    const commands = newAgentCommands(w);
    const entryText = settings.map(path => readFileSync(path, 'utf8'));
    const idOf = (native: string): string => {
      const ids = sessionIds(w).filter(id => sideOf(w, id)?.native_id === native);
      expect(ids, native).toHaveLength(1);
      return ids[0]!;
    };
    const openId = idOf('ses_1');
    const crushId = idOf('crush-1');
    expect(sessionIds(w)).toEqual([claudeId(1), openId, crushId].sort());
    expect(storedTexts(w)).toEqual(expect.arrayContaining([openText, crushText]));
    const before = storedEvents(w);

    install.old('0.4.0');
    const doctor = await w.ok(install.bin, 'doctor');
    expect(health({ doctor: { status: 0, stdout: doctor, stderr: '' } })).toMatchObject({
      hooks: { missing: [], foreign: [], unresolvable: false }, recall: { mcp: 'registered' },
      notes: { state: 'open', check: 'ok' },
    });
    expect(await w.ok(install.bin, 'recall', 'search', 'silver gate')).toContain(openId.slice(0, 8));
    expect(await w.ok(install.bin, 'recall', 'show', `${openId.slice(0, 8)}#1`)).toContain(openText);
    expect(await w.ok(install.bin, 'curation', 'status')).toContain('items: 0');
    expect(await w.ok(install.bin, 'curation', 'list')).toBe('There are no curation notes.\n');

    const input = line(initialize('2025-06-18')) + line({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    for (const [agent, [node, ...args]] of commands) {
      expect([node, ...args]).toEqual([process.execPath, install.bin, 'mcp', '--agent', agent]);
      const served = await w.start(args, input).done;
      expect([served.status, served.stderr], agent).toEqual([0, '']);
      expect(served.stdout.trim().split('\n').map(row => JSON.parse(row) as unknown), agent).toEqual([
        { jsonrpc: '2.0', id: 1, result: expect.objectContaining({ capabilities: {},
          serverInfo: expect.objectContaining({ name: NAMES.mcpServer }) }) },
        { jsonrpc: '2.0', id: 2, result: { tools: [] } },
      ]);
    }
    await workersEnded();

    const sessionFolder = join(w.archive, NAMES.sessionsDir);
    const sessionBytes = files(sessionFolder);
    expect(sideOf(w, openId)?.tools).toBe('3');
    expect(await w.ok(install.bin, 'redact', '--rerun')).toBe('redacted 1 session, 2 already current\n');
    expect(sideOf(w, openId)?.tools).toBe('1');
    const changes = difference(sessionBytes, files(sessionFolder));
    expect({ ...changes, changed: changes.changed.map(name => basename(name)) }).toEqual({
      added: [], removed: [], changed: [`${openId}${NAMES.agentSuffix}`],
    });
    expect(storedEvents(w)).toEqual(before);

    const decisionPath = join(w.archive, NAMES.agentsFile);
    const decision = readFileSync(decisionPath, 'utf8');
    const curation = join(w.store, NAMES.curationDir);
    const savedCuration = join(folder, 'curation-copy');
    cpSync(curation, savedCuration, { recursive: true });
    const worker = [install.bin, NAMES.curationWorkerCommand];
    const reply = { deltas: [] };
    // Only the prompt of OpenCode is old enough for this run. Give both runs the same curation store.
    writeFileSync(decisionPath, JSON.stringify({ ...readJson<object>(decisionPath), off: ['opencode'] }));
    await noteWorker(w, worker, { reply, modelRuns: false });
    writeFileSync(decisionPath, decision);
    rmSync(curation, { recursive: true });
    cpSync(savedCuration, curation, { recursive: true });
    const packed = await noteWorker(w, worker, { reply });
    expect(packed?.includes(openText), 'The curator gets the prompt while OpenCode is on').toBe(true);

    expect(await w.ok(install.bin, 'forget', openId)).toContain('forgot 1 session');
    await workersEnded();
    expect(storedEvents(w)).toEqual(without(before, openId));
    addOpen('ses_2', freshText);
    const oldClaudeText = 'Put the chalk in the tray.';
    w.write(1, oldClaudeText);
    w.readAgentsAgain();
    await w.capture(install.bin, 1);
    const afterOldCapture = storedEvents(w);
    expect(without(afterOldCapture, claudeId(1))).toEqual(without(before, openId, claudeId(1)));
    const claudeBefore = before[claudeId(1)]!;
    expect(afterOldCapture[claudeId(1)]?.slice(0, claudeBefore.length)).toEqual(claudeBefore);
    expect(afterOldCapture[claudeId(1)]).toHaveLength(claudeBefore.length + 2);
    expect(storedTexts(w)).toEqual(expect.arrayContaining([oldClaudeText, `answer to ${oldClaudeText}`]));

    expect(await w.ok(install.bin, 'uninstall')).toContain('uninstalled');
    await workersEnded();
    expect(settings.map(path => readFileSync(path, 'utf8'))).toEqual(entryText);

    install.update('opencode', 'crush', 'goose');
    await w.ok(install.bin, 'init');
    w.readAgentsAgain();
    await w.capture(install.bin, 1);
    const freshId = idOf('ses_2');
    const after = storedEvents(w);
    expect(without(after, freshId)).toEqual(afterOldCapture);
    expect(after[freshId]).toHaveLength(2);
    expect(Object.keys(files(sessionFolder)).filter(name => name.endsWith(NAMES.jsonlSuffix))).toHaveLength(3);
    expect(storedTexts(w)).toEqual(expect.arrayContaining([freshText, `answer to ${freshText}`]));
    expect(await w.ok(install.bin, 'recall', 'search', 'silver gate')).toBe('No results.\n');
    expect(damage(w)).toEqual([]);

    expect(await w.ok(install.bin, 'uninstall')).toContain('uninstalled');
    await workersEnded();
    const namesEntry = (path: string): boolean => existsSync(path) && readFileSync(path, 'utf8').includes(install.bin);
    expect(settings.filter(namesEntry)).toEqual([]);
  }, 180_000);

  async function uninstallAndInit(version: OldArchive): Promise<void> {
    const w = createWorld();
    const install = makeInstall(released);
    for (const key of EVERY_AGENT) mkdirSync(join(w.home, AGENT_FOLDERS[key]!), { recursive: true });
    for (const [name, content] of Object.entries(OWN_SETTINGS)) writeFileSync(join(w.home, name), content);
    install.old(version);
    w.write(1, ...PROMPTS.first);
    await w.ok(install.bin, 'init');
    await w.capture(install.bin, 1);
    install.update(...EVERY_AGENT);
    w.readAgentsAgain();
    w.rollout(1, 'gamma request');
    await w.ok(install.bin, 'init');
    await w.capture(install.bin, 1);
    const codex = codexSession(w, 1);
    const read = (name: string): string => readFileSync(join(w.home, name), 'utf8');
    /** The files of other agents that name our program. */
    const ours = (): string[] => Object.keys(files(w.home)).filter(name =>
      !name.startsWith(NAMES.claudeDir) && !name.startsWith(NAMES.machineDir) && read(name).includes(install.bin));
    expect(ours()).toEqual(expect.arrayContaining([...ENTRY_FILES]));

    // With no `uninstall`, the entry of another agent starts the old program. 0.2.5 does not know its form.
    const args = JSON.parse(/^args = (.*)$/mu.exec(read('.codex/config.toml'))![1]!) as string[];
    install.old(version);
    const answer = EXPECTED[version].agentServer;
    const served = await w.start(args, line(initialize('2025-06-18'))).done;
    // A server with a wake flag asks for a scan at its start and at its end.
    await (EXPECTED[version].usesWakeFlag ? workersEndedWithin(SCAN_WAIT_LIMIT_MS) : workersEnded());
    expect(served.status).toBe(answer.status);
    expect(served.stdout).toEqual(answer.stdout === '' ? '' : expect.stringContaining(answer.stdout));
    expect(served.stderr).toEqual(answer.stderr === '' ? '' : expect.stringContaining(answer.stderr));

    install.update(...EVERY_AGENT);
    expect(await w.ok(install.bin, 'uninstall')).toBe('uninstalled\n');
    await workersEnded();
    /** No file of another agent names our program, and no settings file holds an entry. Empty lists can stay. */
    const expectNoEntry = (): void => {
      expect(ours()).toEqual([]);
      for (const name of ENTRY_FILES) expect([name, read(name).includes(NAMES.mcpServer)]).toEqual([name, false]);
      expect([read('.codex/config.toml'), read('.pi/agent/mcp.json')])
        .toEqual([OWN_SETTINGS['.codex/config.toml'], OWN_SETTINGS['.pi/agent/mcp.json']]);
      expect(JSON.parse(read('.gemini/settings.json'))).toEqual(
        { theme: 'invented', mcpServers: {}, hooks: { SessionStart: [] } });
    };
    expectNoEntry();
    install.old(version);
    if (EXPECTED[version].acceptsFormat2) {
      await w.ok(install.bin, 'init');
      expect(ours()).toEqual(expect.arrayContaining([...ENTRY_FILES]));
    } else {
      expect(await w.cli(install.bin, 'init')).toMatchObject({ status: 1, stderr: expect.stringContaining('UNTRUSTED_FILE') });
      expectNoEntry();
    }
    install.update(...EVERY_AGENT);
    await w.ok(install.bin, 'init');
    w.write(1, 'sigma question after the way back');
    await w.capture(install.bin, 1);

    expect(ours()).toEqual(expect.arrayContaining([...ENTRY_FILES]));
    expect(await w.ok(install.bin, 'recall', 'search', 'sigma')).toContain('sigma question after the way back');
    // The session of the other agent stays readable, and its side file stays.
    expect(await w.ok(install.bin, 'recall', 'search', 'gamma')).toContain(codex.slice(0, 8));
    expect(sideOf(w, codex)?.agent).toBe('codex');
    expect(health({ doctor: await w.cli(install.bin, 'doctor') })).toMatchObject({
      hooks: { missing: [], foreign: [] }, recall: { mcp: 'registered' }, errorLog: { lines: 0 },
    });
    expect(damage(w)).toEqual([]);
  }

  it.each(FORMAT_1_ARCHIVES)('leaves no agent entry after uninstall and refuses init with %s',
    uninstallAndInit, 300_000);

  it('leaves no agent entry after uninstall and lets 0.4.0 set up its entries',
    () => uninstallAndInit('0.4.0'), 300_000);
});
