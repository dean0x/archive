// `hook SessionStart --agent <key>`: the start hook in another agent. The runs with a child use a copy of the built bin
// with one agent active: run `npm run build` first. No real agent program starts.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, realpathSync, symlinkSync, writeFileSync, mkdtempSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENT_TABLE } from '../../archive/src/agents/table.js';
import type { AgentTable } from '../../archive/src/agents/table.js';
import { wakeRaised } from '../../archive/src/agents/wake.js';
import { HOOK_TIMEOUT_SECONDS } from '../../archive/src/install/hook-command.js';
import { listProject, unlistProject } from '../../archive/src/install/machine-file.js';
import { writeProjectMode } from '../../archive/src/install/project-mode.js';
import { withLock } from '../../archive/src/lock.js';
import { storePath } from '../../archive/src/guards.js';
import { checkActiveProject } from '../../archive/src/project.js';
import { AGENTS_PATH, WAKE_PATH } from '../../archive/src/store/paths.js';
import { CONTEXT_FRAME } from '../../curation/src/core/render.js';
import { activeBin } from '../../../tests/helpers/active-bin.js';
import { NOTE, withNotes, workers } from '../../../tests/helpers/agent-notes.js';
import { activeTable, newHome, servedProject } from '../../../tests/helpers/agent-server.js';
import type { ServedProject } from '../../../tests/helpers/agent-server.js';
import { emptyRoot, initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { installFakeAgents } from '../../../tests/helpers/fake-agent.js';
import type { FakeAgents } from '../../../tests/helpers/fake-agent.js';
import { call, chunked, collect, initialize, line } from '../../../tests/helpers/mcp-wire.js';
import { uninstallKeepingRow } from '../../../tests/helpers/plain-uninstall.js';
import { bestOf } from '../../../tests/helpers/best-of.js';
import { HOOK_ENTRY_LIMIT_MS, slowGitPath } from '../../../tests/helpers/slow-git.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { runMcpCommand } from '../src/commands/mcp.js';
import { runAgentHook } from '../src/hook.js';
import type { AgentHookContext } from '../src/hook.js';

const KEY = 'gemini-cli';
const TABLE = activeTable('start-hook', [KEY, 'qwen-code', 'copilot-cli']);
const TEXT = `${JSON.stringify({
  hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `${CONTEXT_FRAME}${NOTE}` },
})}\n`;

const payload = (more: Readonly<Record<string, unknown>> = {}): Result<string> =>
  ok(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'a-session', ...more }));

/** A served project with notes, so that a hook which serves it has a text to give. */
function noted(): ServedProject {
  const served = servedProject();
  withNotes(served);
  return served;
}

interface Start {
  readonly key?: string;
  readonly input?: Result<string>;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: () => string;
  readonly table?: AgentTable;
  readonly lessons?: NonNullable<AgentHookContext['lessons']>;
  readonly spawn?: NonNullable<AgentHookContext['spawn']>;
}

/** Run the hook in this process. Each worker start is recorded, so no process starts. */
async function start(at: ServedProject, options: Start = {}) {
  const made = workers();
  let output: string | undefined;
  await runAgentHook(options.key ?? KEY, options.input ?? payload(), async text => { output = text; }, {
    env: { HOME: at.home, ...options.env },
    cwd: options.cwd ?? (() => at.root),
    table: options.table ?? TABLE,
    ...made.context,
    ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
    ...(options.lessons === undefined ? {} : { lessons: options.lessons }),
  });
  return { output, started: made.started, environments: made.environments };
}

const raised = (p: ProjectRef): boolean => unwrap(wakeRaised(p));
const before = (at: ServedProject): Record<string, string> => snapshot(at.root, [NAMES.gitDir]);

function liveWorker(p: ProjectRef): void {
  const hint = JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() });
  writeFileSync(join(p.storeDir, NAMES.archiveDir, NAMES.workerPid), hint, { mode: 0o600 });
}

/** The hook did nothing: no output, no worker, no flag, and no change of a file in the project. */
async function expectNothing(at: ServedProject, options: Start): Promise<void> {
  const tree = before(at);
  const { output, started } = await start(at, options);
  expect({ output, started }).toEqual({ output: undefined, started: [] });
  expect(before(at)).toEqual(tree);
}

it.each([KEY, 'qwen-code'])('gives %s the lessons in its form, raises the wake flag and starts one worker', async key => {
  const served = noted();
  const { output, started, environments } = await start(served, { key, env: { [NAMES.claudeProjectDirEnv]: served.root } });

  expect(output).toBe(TEXT);
  expect(started).toEqual(['capture server']);
  expect(raised(served.p)).toBe(true);
  expect(environments[0]?.[NAMES.claudeProjectDirEnv]).toBeUndefined();
  expect(environments[0]?.[NAMES.projectRootEnv]).toBe(served.root);
  const data = readdirSync(join(served.p.storeDir, NAMES.archiveDir));
  expect([data.includes(NAMES.marksDir), data.includes(NAMES.queueDir)]).toEqual([false, false]);
});

it('starts no second worker while one is alive', async () => {
  const served = noted();
  liveWorker(served.p);

  const { output, started } = await start(served);

  expect({ output: output === TEXT, started, raised: raised(served.p) }).toEqual({ output: true, started: [], raised: true });
});

it.each(['resume', 'fork'])('gives no text for the source %s, which has it, and still wakes the reader', async source => {
  const served = noted();
  const { output, started } = await start(served, { input: payload({ source }) });
  expect({ output, started }).toEqual({ output: undefined, started: ['capture server'] });
});

it.each(['startup', 'clear', 'compact', 'a-new-source', 7, undefined])('gives the text for the source %j', async source => {
  const served = noted();
  expect((await start(served, { input: payload({ source }) })).output).toBe(TEXT);
});

it.each([
  ['an agent with no known form of the text', 'copilot-cli', noted],
  ['a project with no notes', KEY, () => servedProject()],
] as const)('gives no output to %s, and still wakes the reader', async (_name, key, make) => {
  const { output, started } = await start(make(), { key });
  expect({ output, started }).toEqual({ output: undefined, started: ['capture server'] });
});

it.each<[string, Start]>([
  ['an agent that is not active', { table: AGENT_TABLE }],
  ['an agent with another way out', { table: activeTable('first-search', [KEY]) }],
  ['an agent with no decided way out', { table: activeTable(null, [KEY]) }],
  ['Claude Code', { key: 'claude-code', table: activeTable('start-hook', ['claude-code']) }],
  ['a key that the table does not know', { key: 'no-such-agent' }],
  ['an empty key', { key: '' }],
  ['the variable of a consent file, empty', { env: { [NAMES.consentFileEnv]: '' } }],
  ['the variable of a consent file', { env: { [NAMES.consentFileEnv]: '/no/such/consent.json' } }],
  ['the guard of an internal run, empty', { env: { [NAMES.internalEnv]: '' } }],
  ['the guard of an internal run, 0', { env: { [NAMES.internalEnv]: '0' } }],
  ['the guard of an internal run', { env: { [NAMES.internalEnv]: '1' } }],
  ['no HOME', { env: { HOME: undefined } }],
  ['the root folder as the folder of the process', { cwd: () => '/' }],
  ['a folder of the process that is gone', { cwd: () => { throw new Error('gone'); } }],
  ['an input over the size limit', { input: err('INPUT_TOO_LARGE') }],
  ['an input that is no JSON', { input: ok('not JSON') }],
  ['a list', { input: ok('[]') }],
  ['null', { input: ok('null') }],
  ['an object with no event', { input: ok('{}') }],
  ['another event', { input: payload({ hook_event_name: 'Stop' }) }],
])('does nothing for %s', async (_name, options) => {
  await expectNothing(noted(), options);
});

it('takes the project from the folder of the process only', async () => {
  const served = noted();
  const elsewhere = emptyRoot(true);
  const named = { env: { [NAMES.claudeProjectDirEnv]: served.root }, input: payload({ cwd: served.root }) };
  await expectNothing(served, { ...named, cwd: () => elsewhere });

  const { output } = await start(served, { env: { [NAMES.claudeProjectDirEnv]: elsewhere }, input: payload({ cwd: elsewhere }) });
  expect(output).toBe(TEXT);
});

it('does nothing for a project that is not on the machine list', async () => {
  const served = noted();
  await expectNothing({ ...served, home: newHome() }, {});
});

it('does nothing for a project that was uninstalled and whose row is still on the list', async () => {
  const served = noted();
  await uninstallKeepingRow(served);
  await expectNothing(served, {});
});

it('does nothing for a copy of a listed project at another path', async () => {
  const served = noted();
  const copy = `${served.root}-copy`;
  cpSync(served.root, copy, { recursive: true });
  await expectNothing(served, { cwd: () => copy });
});

it('does nothing when the project is the home folder, also when its machine list names it', async () => {
  const served = noted();
  unwrap(listProject(served.p, served.root));
  await expectNothing({ ...served, home: served.root }, {});
});

it.each([
  ['turns the agent off', JSON.stringify({ v: 1, agents: {}, off: [KEY] })],
  ['is damaged', '{'],
])('does nothing when the decision file %s', async (_name, text) => {
  const served = noted();
  writeFileSync(storePath(served.p, AGENTS_PATH), text, { mode: 0o600 });
  await expectNothing(served, {});
});

it('does nothing in a managed project, also one that was stand-alone and is still listed', async () => {
  const served = noted();
  expect((await start(served)).output).toBe(TEXT);
  unwrap(withLock(served.p, 0, 2_000, () => writeProjectMode(served.p, true)));
  await expectNothing(served, {});
});

it('does nothing in a project that was managed from the start', async () => {
  const root = initializedRoot(true);
  const p = unwrap(checkActiveProject(root));
  unwrap(withLock(p, 0, 2_000, () => writeProjectMode(p, true)));
  const served = { root: p.root, p, home: newHome() };
  expect(unwrap(listProject(p, served.home))).toBe('managed');
  withNotes(served);
  await expectNothing(served, {});
});

describe('the transcript path of a payload', () => {
  const places = (home: string): string => join(home, '.gemini', 'tmp');

  it.each<[string, (home: string) => string]>([
    ['outside the session places', home => join(home, 'elsewhere', 'one.jsonl')],
    ['the folder of the places itself', places],
    ['the folder of the places with a slash', home => `${places(home)}/`],
    ['a path that leaves the places', home => `${places(home)}/../one.jsonl`],
    ['a folder whose name starts as the places do', home => `${places(home)}-other/one.jsonl`],
    ['a relative path', () => '.gemini/tmp/a/chats/one.jsonl'],
    ['empty', () => ''],
  ])('does nothing when it is %s', async (_name, path) => {
    const served = noted();
    await expectNothing(served, { input: payload({ transcript_path: path(served.home) }) });
  });

  it('does nothing when the variable of the sessions is relative', async () => {
    const served = noted();
    const input = payload({ transcript_path: join(places(served.home), 'a', 'one.jsonl') });
    await expectNothing(served, { input, env: { GEMINI_CLI_HOME: 'relative/home' } });
  });

  it('accepts a file below the places that is not there yet', async () => {
    const served = noted();
    const input = payload({ transcript_path: join(places(served.home), 'a', 'chats', 'one.jsonl') });
    expect((await start(served, { input })).output).toBe(TEXT);
  });

  it('accepts a file below the places that a variable with a slash at its end names', async () => {
    const served = noted();
    const moved = newHome();
    const input = payload({ transcript_path: join(moved, '.gemini', 'tmp', 'a', 'chats', 'one.jsonl') });
    expect((await start(served, { input, env: { GEMINI_CLI_HOME: `${moved}/` } })).output).toBe(TEXT);
  });

  it.each(['as HOME is written', 'with the link of HOME resolved'])('accepts a path %s', async form => {
    const served = noted();
    const link = join(realpathSync(mkdtempSync(join(homedir(), 'links-'))), 'home');
    symlinkSync(served.home, link);
    mkdirSync(places(served.home), { recursive: true });
    const home = form === 'as HOME is written' ? link : served.home;
    const input = payload({ transcript_path: join(places(home), 'a', 'chats', 'one.jsonl') });
    expect((await start(served, { input, env: { HOME: link } })).output).toBe(TEXT);
  });

  it.each([7, null])('asks nothing of a value that is no text: %j', async value => {
    const served = noted();
    expect((await start(served, { input: payload({ transcript_path: value }) })).output).toBe(TEXT);
  });
});

it('gives no output when the lessons fail, and still wakes the reader', async () => {
  const served = noted();
  const { output, started } = await start(served, { lessons: () => { throw new Error('no lessons'); } });
  expect({ output, started }).toEqual({ output: undefined, started: ['capture server'] });
});

it.each([
  ['the agent is turned off', (at: ServedProject) => {
    writeFileSync(storePath(at.p, AGENTS_PATH), JSON.stringify({ v: 1, agents: {}, off: [KEY] }), { mode: 0o600 });
  }],
  ['the project leaves the list', (at: ServedProject) => { unwrap(unlistProject(at.p, at.home)); }],
] as const)('gives no lessons when %s while they are loaded', async (_name, stop) => {
  const served = noted();
  const { output } = await start(served, { lessons: () => { stop(served); return NOTE; } });
  expect(output).toBeUndefined();
});

it('gives the whole text when the worker can not start', async () => {
  const served = noted();
  const { output } = await start(served, { spawn: () => { throw new Error('no process'); } });
  expect(output).toBe(TEXT);
});

it('gives its text out before it starts the worker', async () => {
  const served = noted();
  const order: string[] = [];
  const give = async (): Promise<void> => {
    await new Promise(done => setImmediate(done));
    order.push('text is out');
  };
  await runAgentHook(KEY, payload(), give, {
    env: { HOME: served.home }, cwd: () => served.root, table: TABLE, entry: workers().context.entry,
    spawn: () => {
      order.push('worker starts');
      throw new Error('no process');
    },
  });
  expect(order).toEqual(['text is out', 'worker starts']);
});

it('gives the whole text when the wake flag can not be raised', async () => {
  const served = noted();
  mkdirSync(storePath(served.p, WAKE_PATH), { mode: 0o700 });
  expect((await start(served)).output).toBe(TEXT);
});

it('gives a session the lesson one time: the hook gives it and the server of that agent does not', async () => {
  const served = noted();
  const hook = await start(served);
  const output = new PassThrough();
  const written = collect(output);
  await runMcpCommand(['--agent', KEY], {
    input: chunked([initialize('2025-06-18'), call(2, 'search', { query: 'check' }), call(3, 'search', { query: 'commit' })].map(line)),
    output, env: { HOME: served.home }, cwd: () => served.root, table: TABLE, ...workers().context,
  });

  const replies = written();
  expect(replies).toHaveLength(3);
  expect(`${hook.output}${JSON.stringify(replies)}`.split(NOTE).length - 1).toBe(1);
});

describe('the built bin', () => {
  let bin: string;
  let fakes: FakeAgents;
  beforeAll(() => {
    bin = activeBin(mkdtempSync(join(homedir(), 'active-bin-')), KEY);
    fakes = installFakeAgents(['gemini']);
  });
  afterAll(() => fakes.dispose());

  /** A live worker is named, so that the hook starts none. */
  function run(entry: string, args: readonly string[], served: ServedProject, env: NodeJS.ProcessEnv = {}) {
    liveWorker(served.p);
    return spawnWithStdin(process.execPath, [entry, ...args], {
      input: unwrap(payload()), cwd: served.root, env: { HOME: served.home, PATH: `${fakes.dir}:/usr/bin:/bin`, ...env },
    });
  }

  const form = ['hook', 'SessionStart', '--agent', KEY];

  it('gives the text to stdout and exits 0', () => {
    const served = noted();
    const outcome = run(bin, form, served, { [NAMES.claudeProjectDirEnv]: emptyRoot(false) });
    expect(outcome).toMatchObject({ kind: 'clean', status: 0, stdout: TEXT, stderr: '' });
  });

  it('has its text on stdout when the start of the worker never comes back within the limit', () => {
    const served = noted();
    // A start of a process that blocks, so that the hook can only be stopped, as an agent does at its limit.
    const blocked = join(served.home, 'blocked-start.mjs');
    writeFileSync(blocked, [
      "import childProcess from 'node:child_process';",
      "import { syncBuiltinESMExports } from 'node:module';",
      'childProcess.spawn = () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); };',
      'syncBuiltinESMExports();', '',
    ].join('\n'));
    const outcome = spawnSync(process.execPath, ['--import', pathToFileURL(blocked).href, bin, ...form], {
      input: unwrap(payload()), cwd: served.root, env: { HOME: served.home, PATH: `${fakes.dir}:/usr/bin:/bin` },
      encoding: 'utf8', timeout: HOOK_TIMEOUT_SECONDS * 1_000, killSignal: 'SIGKILL',
    });
    expect([outcome.signal, outcome.stdout]).toEqual(['SIGKILL', TEXT]);
    expect(raised(served.p)).toBe(true);
  });

  it('wakes the reader and writes nothing for a session that has the text', () => {
    const served = noted();
    liveWorker(served.p);
    const outcome = spawnWithStdin(process.execPath, [bin, ...form], {
      input: unwrap(payload({ source: 'resume' })), cwd: served.root,
      env: { HOME: served.home, PATH: `${fakes.dir}:/usr/bin:/bin` },
    });
    expect(outcome).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
    expect(raised(served.p)).toBe(true);
  });

  it('gives the text when Git needs a moment for its first start', () => {
    const outcome = run(bin, form, noted(), { PATH: slowGitPath(1.5) });
    expect(outcome).toMatchObject({ kind: 'clean', status: 0, stdout: TEXT, stderr: '' });
  });

  it('ends with no output, in the time of a hook entry, when Git hangs', async () => {
    const path = slowGitPath(null);
    const elapsed = await bestOf(HOOK_ENTRY_LIMIT_MS, () => {
      const served = noted();
      const start = performance.now();
      const outcome = run(bin, form, served, { PATH: path });
      expect(outcome).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
      return performance.now() - start;
    });
    expect(elapsed).toBeLessThan(HOOK_ENTRY_LIMIT_MS);
  });

  it.each([
    ['another event', ['hook', 'Stop', '--agent', KEY]],
    ['no key', ['hook', 'SessionStart', '--agent']],
    ['a word after the key', [...form, 'extra']],
    ['another option', ['hook', 'SessionStart', '--other', KEY]],
    ['the key with no option', ['hook', 'SessionStart', KEY]],
    ['the option and the key in one word', ['hook', 'SessionStart', `--agent=${KEY}`, KEY]],
  ])('does nothing for %s', (_name, args) => {
    const served = noted();
    liveWorker(served.p);
    const tree = before(served);
    const outcome = run(bin, args, served);
    expect(outcome).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
    // The hint of the live worker is written again for the run, with another time.
    const hint = join(NAMES.dataDir, NAMES.archiveDir, NAMES.workerPid);
    expect({ ...before(served), [hint]: '' }).toEqual({ ...tree, [hint]: '' });
    expect(existsSync(storePath(served.p, WAKE_PATH))).toBe(false);
  });

  it('does nothing as it is released, where the agent is not active', () => {
    const served = noted();
    const outcome = run(fileURLToPath(new URL('../dist/bin.js', import.meta.url)), form, served);
    expect(outcome).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
    expect(existsSync(storePath(served.p, WAKE_PATH))).toBe(false);
  });
});
