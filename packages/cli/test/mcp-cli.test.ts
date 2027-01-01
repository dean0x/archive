import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { ERROR_MESSAGES, NAMES } from '@internal/contract';
import type { ErrorCode, ProjectRef } from '@internal/contract';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TOOLS } from '../../archive/src/mcp/instructions.js';
import { checkActiveProject } from '../../archive/src/project.js';
import { search, show } from '../../archive/src/recall/engine.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '../../archive/src/mcp/server.js';
import { MAX_LINE_BYTES } from '../../archive/src/mcp/frames.js';
import { writeCache } from '../../archive/src/agents/cache.js';
import { coverAllAgents } from '../../archive/src/agents/decision.js';
import { createIndexer } from '../../archive/src/index/writer.js';
import { setUpEntries } from '../../archive/src/install/agent-entries.js';
import { writeProjectMode } from '../../archive/src/install/project-mode.js';
import { repairAtStart } from '../../archive/src/store/repair.js';
import { withLock } from '../../archive/src/lock.js';
import { activeBin } from '../../../tests/helpers/active-bin.js';
import { NOTE, withNotes, workers } from '../../../tests/helpers/agent-notes.js';
import { fixedTable } from '../../../tests/helpers/agent-table.js';
import { installFakeAgents } from '../../../tests/helpers/fake-agent.js';
import type { FakeAgents } from '../../../tests/helpers/fake-agent.js';
import { agentSession, replied } from '../../../tests/helpers/agent-session.js';
import {
  activeTable, initialized, listTools, newHome, rootsClient, rootsReply, rootsRequest, servedProject,
} from '../../../tests/helpers/agent-server.js';
import type { ServedProject } from '../../../tests/helpers/agent-server.js';
import { emptyRoot, initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { thread, writeRollout } from '../../../tests/helpers/codex-rollout.js';
import { runGit } from '../../../tests/helpers/git.js';
import { stored } from '../../../tests/helpers/probe-shop.js';
import { runWorker, testSourceRoot } from '../../../tests/helpers/worker-fixture.js';
import { call, chunked, collect, initialize, line, ping, toolResult } from '../../../tests/helpers/mcp-wire.js';
import { uninstallKeepingRow } from '../../../tests/helpers/plain-uninstall.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { runMcpCommand } from '../src/commands/mcp.js';
import type { McpContext } from '../src/commands/mcp.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function captured(): { readonly root: string; readonly p: ProjectRef } {
  const root = initializedRoot(true);
  roots.push(root);
  const p = unwrap(checkActiveProject(root));
  captureIndexed(p, SESSION, [
    { text: 'the migration failed on the staging database', kind: 'tool_result', tool: 'Bash' },
    { text: 'second turn about the rollback plan', kind: 'assistant' },
  ], { git_branch: 'main' });
  return { root, p };
}

/** Run the built bin the way Claude Code does: stdin holds the messages and the project comes from the environment. */
function server(cwd: string, projectDir: string | undefined, input: string) {
  const env: NodeJS.ProcessEnv = { PATH: process.env['PATH'], HOME: process.env['HOME'] };
  if (projectDir !== undefined) env[NAMES.claudeProjectDirEnv] = projectDir;
  const run = spawnWithStdin(process.execPath, [bin, 'mcp'], { input, cwd, env });
  if (run.kind === 'harness-error') throw run.error;
  return run;
}

const refusal = (code: ErrorCode) => ({ exitCode: 1, stdout: [], stderr: [`${code}: ${ERROR_MESSAGES[code]}`] });
const lines = (text: string) => text.split('\n').filter(part => part !== '').map(part => JSON.parse(part) as unknown);

it('serves the project of CLAUDE_PROJECT_DIR and not the folder it runs in', () => {
  const { root, p } = captured();
  const elsewhere = emptyRoot(false);
  roots.push(elsewhere);
  const run = server(elsewhere, root, [
    line(initialize(SUPPORTED_PROTOCOL_VERSIONS[0])),
    line({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    line(call(2, 'search', { query: 'migration staging' })),
    line(call(3, 'show', { citation: `${SESSION.slice(0, 8)}#2`, context: 1 })),
  ].join(''));
  expect(run).toMatchObject({ kind: 'clean', stderr: '' });
  const replies = lines(run.stdout);
  expect(replies).toHaveLength(3);
  expect(toolResult(replies[1]).text).toBe(unwrap(search(p, { query: 'migration staging' })));
  expect(toolResult(replies[2]).text).toBe(unwrap(show(p, { citation: `${SESSION.slice(0, 8)}#2`, context: 1 })));
});

it('does not use the working folder when the environment names no project', () => {
  const { root } = captured();
  const run = server(root, undefined, line(ping(1)));
  expect(run).toMatchObject({ kind: 'failed', status: 1, stdout: '', stderr: `NOT_A_PROJECT: ${ERROR_MESSAGES.NOT_A_PROJECT}\n` });
});

it('writes only protocol messages to stdout, refuses a line over 64 KB once, and exits 0 at the end of input', () => {
  const { root } = captured();
  const run = server(root, root, [
    line(initialize('2025-06-18')),
    `${'x'.repeat(MAX_LINE_BYTES + 1)}\n`,
    line(ping(5)),
  ].join(''));
  expect(run).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
  expect(lines(run.stdout)).toEqual([
    expect.objectContaining({ id: 1, result: expect.objectContaining({ protocolVersion: '2025-06-18' }) }),
    { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
    { jsonrpc: '2.0', id: 5, result: {} },
  ]);
  expect(run.stdout).not.toContain('xxxxxxxx');
});

it('exits 0 at once when the input is empty', () => {
  const { root } = captured();
  expect(server(root, root, '')).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
});

it.each([
  ['no project folder', () => emptyRoot(false), 'NOT_A_PROJECT'],
  ['a data folder that git does not ignore', () => {
    const root = initializedRoot(true);
    rmSync(join(root, NAMES.dataDir, NAMES.ignoreFile));
    return root;
  }, 'NOT_IGNORED'],
  ['a data file that git tracks', () => {
    const root = initializedRoot(true);
    runGit(root, ['add', '-f', join(NAMES.dataDir, NAMES.project)]);
    return root;
  }, 'TRACKED_FILES'],
  ['an anchor of another project', () => {
    const root = initializedRoot(true);
    writeFileSync(join(root, NAMES.gitDir, NAMES.anchor), '12345678-1234-4234-8234-123456789def\n');
    return root;
  }, 'NOT_ACTIVE'],
] as const)('refuses to start for %s with its code, writes nothing and changes nothing', async (_name, make, code) => {
  const root = make();
  roots.push(root);
  const before = snapshot(root, [NAMES.gitDir]);
  const output = new PassThrough();
  const written = collect(output);
  const outcome = await runMcpCommand([], { env: { [NAMES.claudeProjectDirEnv]: root }, input: chunked([line(ping(1))]), output });
  expect(outcome).toEqual(refusal(code));
  expect(written()).toEqual([]);
  expect(snapshot(root, [NAMES.gitDir])).toEqual(before);
});

it.each([
  ['an empty project folder name', { [NAMES.claudeProjectDirEnv]: '' }, [], 'NOT_A_PROJECT'],
  ['a relative project folder name', { [NAMES.claudeProjectDirEnv]: 'relative/folder' }, [], 'NOT_A_PROJECT'],
  ['an argument', { [NAMES.claudeProjectDirEnv]: '/' }, ['extra'], 'BAD_INPUT'],
] as const)('refuses to start for %s', async (_name, env, args, code) => {
  const outcome = await runMcpCommand(args, { env, input: chunked([]), output: new PassThrough() });
  expect(outcome).toEqual(refusal(code));
});


// `mcp --agent <key>`: the server for another agent.

/** A project with a little history that the server for another agent serves. */
function listed(): ServedProject {
  const served = servedProject(captured().root);
  roots.push(served.home);
  return served;
}

/** Run the command for Codex in this process and give its outcome and its replies. */
async function agentCommand(context: Partial<McpContext> & Pick<McpContext, 'env' | 'cwd'>, requests: readonly unknown[]) {
  const output = new PassThrough();
  const written = collect(output);
  const outcome = await runMcpCommand(['--agent', 'codex'], {
    input: chunked(requests.map(line)), output, table: activeTable(), ...context,
  });
  return { outcome, replies: written() };
}

const hello = initialize(SUPPORTED_PROTOCOL_VERSIONS[0]);
const search2 = call(2, 'search', { query: 'migration staging' });
const quietReplies = [
  expect.objectContaining({ id: 1, result: { protocolVersion: SUPPORTED_PROTOCOL_VERSIONS[0], capabilities: {}, serverInfo: expect.any(Object) } }),
  { jsonrpc: '2.0', id: 3, result: { tools: [] } },
  { jsonrpc: '2.0', id: 2, error: { code: -32602, message: 'Invalid params' } },
];
const asking = [line(hello), line({ jsonrpc: '2.0', method: 'notifications/initialized' }), line(listTools(3)), line(search2)];
const quietDone = { exitCode: 0, stdout: [], stderr: [] };

it.each([
  [['--agent']],
  [['--agent', 'no-such-agent']],
  [['--agent', 'codex', 'extra']],
  [['--agent=codex']],
  [['codex', '--agent']],
] as const)('refuses the arguments %j', async args => {
  const served = listed();
  const output = new PassThrough();
  const outcome = await runMcpCommand(args, {
    env: { HOME: served.home }, cwd: () => served.root, table: activeTable(), input: chunked([]), output,
  });
  expect(outcome).toEqual(refusal('BAD_INPUT'));
});

it('serves the project of the process folder to another agent, whatever CLAUDE_PROJECT_DIR names', async () => {
  const served = listed();
  const elsewhere = emptyRoot(false);
  roots.push(elsewhere);
  const env = { HOME: served.home, PATH: process.env['PATH'], [NAMES.claudeProjectDirEnv]: elsewhere };
  const { outcome, replies } = await agentCommand({ env, cwd: () => served.root }, [hello, search2]);
  expect(outcome).toEqual(quietDone);
  expect(toolResult(replies[1]).text).toBe(unwrap(search(served.p, { query: 'migration staging' })));

  const other = await agentCommand(
    { env: { ...env, [NAMES.claudeProjectDirEnv]: served.root }, cwd: () => elsewhere }, [hello, listTools(3), search2],
  );
  expect(other).toEqual({ outcome: quietDone, replies: quietReplies });
});

it('gives no tools and no text to a client whose roots name another folder', async () => {
  const served = listed();
  const { replies } = await agentCommand({ env: { HOME: served.home }, cwd: () => served.root }, [
    rootsClient(SUPPORTED_PROTOCOL_VERSIONS[0]), initialized, listTools(3), search2, rootsReply(1, served.home),
  ]);
  expect(replies.slice(1)).toEqual([rootsRequest(1), ...quietReplies.slice(1)]);
});

it('gives a managed project nothing for another agent, also when it is on the machine list', async () => {
  const served = listed();
  unwrap(withLock(served.p, 0, 2_000, () => writeProjectMode(served.p, true)));
  const before = snapshot(served.root, [NAMES.gitDir]);
  const { outcome, replies } = await agentCommand({ env: { HOME: served.home }, cwd: () => served.root }, [hello, listTools(3), search2]);
  expect({ outcome, replies }).toEqual({ outcome: quietDone, replies: quietReplies });
  expect(snapshot(served.root, [NAMES.gitDir])).toEqual(before);
});

it('gives a project that was uninstalled nothing for another agent, also while its row is on the list', async () => {
  const served = listed();
  await uninstallKeepingRow(served);
  const before = snapshot(served.root, [NAMES.gitDir]);
  const { outcome, replies } = await agentCommand({ env: { HOME: served.home }, cwd: () => served.root }, [hello, listTools(3), search2]);
  expect({ outcome, replies }).toEqual({ outcome: quietDone, replies: quietReplies });
  expect(snapshot(served.root, [NAMES.gitDir])).toEqual(before);
});

describe('a built bin that runs the server for Codex', () => {
  let folder: string;
  let active: string;
  let fakes: FakeAgents;
  beforeAll(() => {
    folder = mkdtempSync(join(homedir(), 'active-bin-'));
    active = activeBin(folder, 'codex');
    fakes = installFakeAgents(['codex']);
  });
  afterAll(() => {
    fakes.dispose();
    rmSync(folder, { recursive: true, force: true });
  });

  /**
   * A live worker is named, and PATH holds the fakes and the system tools only, so that the run starts no worker and no
   * agent program. The project has no notes installed, so no note job starts either.
   */
  function run(entry: string, served: ServedProject, cwd: string, home = served.home) {
    const hint = JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() });
    writeFileSync(join(served.p.storeDir, NAMES.archiveDir, NAMES.workerPid), hint, { mode: 0o600 });
    const before = snapshot(cwd, [NAMES.gitDir]);
    const outcome = spawnWithStdin(process.execPath, [entry, 'mcp', '--agent', 'codex'], {
      input: asking.join(''), cwd, env: { PATH: `${fakes.dir}:/usr/bin:/bin`, HOME: home },
    });
    if (outcome.kind === 'harness-error') throw outcome.error;
    expect(outcome).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
    return { replies: lines(outcome.stdout), before, after: snapshot(cwd, [NAMES.gitDir]) };
  }

  it('serves the two tools in the listed folder with Codex active', () => {
    const served = listed();
    const { replies } = run(active, served, served.root);
    expect(replies[1]).toEqual({ jsonrpc: '2.0', id: 3, result: { tools: JSON.parse(JSON.stringify(TOOLS)) as unknown } });
    expect(toolResult(replies[2]).isError).toBe(false);
  });

  it.each([
    ['a folder that is not on the machine list', (served: ServedProject) => ({ cwd: served.root, home: newHome() })],
    ['a copy of the store at another path', (served: ServedProject) => {
      const copy = `${served.root}-copy`;
      roots.push(copy);
      cpSync(served.root, copy, { recursive: true });
      return { cwd: copy, home: served.home };
    }],
  ] as const)('is quiet with Codex active in %s: exit 0, nothing on stderr, nothing changes', (_name, place) => {
    const served = listed();
    const { cwd, home } = place(served);
    const { replies, before, after } = run(active, served, cwd, home);
    expect(replies).toEqual(quietReplies);
    expect(after).toEqual(before);
  });

  it('is quiet in a bin with no other agent active, also in the listed folder', () => {
    const served = listed();
    const { replies, before, after } = run(activeBin(join(folder, 'none')), served, served.root);
    expect(replies).toEqual(quietReplies);
    expect(after).toEqual(before);
  });
});

it('stores a session of a moved Codex home, whose folder our entry gives to the server', async () => {
  const served = listed();
  testSourceRoot();
  const moved = join(served.home, 'moved');
  mkdirSync(moved);
  const tool = join(served.home, 'bin.js');
  writeFileSync(tool, '');
  unwrap(coverAllAgents(served.p, { table: activeTable() }));
  writeRollout(moved, thread(1), { cwd: served.root, prompts: ['Invented request of a moved home.'] });
  const fakes = installFakeAgents(['codex']);
  try {
    const env = { HOME: served.home, PATH: fakes.dir, CODEX_HOME: moved };
    expect(unwrap(setUpEntries(served.p, {
      env, source: { node: process.execPath, entry: tool }, table: activeTable(), noWait: true,
    }))).toEqual([{ agent: 'codex', kind: 'mcp', state: 'added' }]);

    // Codex gives a server only a few variables of its own environment, and then those of the entry.
    const get = spawnWithStdin(join(fakes.dir, 'codex'), ['mcp', 'get', 'archive', '--json'], { input: '', env });
    if (get.kind === 'harness-error') throw get.error;
    const entry = (JSON.parse(get.stdout) as { transport: { env: Record<string, string> | null } }).transport.env;
    const made = workers();
    await agentCommand(
      { ...made.context, env: { HOME: served.home, PATH: '/usr/bin:/bin', ...entry }, cwd: () => served.root }, [hello],
    );
    const reader = made.environments[made.started.indexOf('capture server')];
    unwrap(await runWorker(served.p, { table: activeTable() }, reader));
  } finally {
    fakes.dispose();
  }
  expect(stored(served.p)).toContain('Invented request of a moved home.');
});

/** Run the command for a project with notes. The clock of the hook budget stands still, so a slow machine starts too. */
async function commandWithWorkers(requests: readonly unknown[], env: Record<string, string> = {}) {
  const served = listed();
  withNotes(served);
  vi.spyOn(performance, 'now').mockReturnValue(1_000);
  const made = workers();
  const done = await agentCommand({ ...made.context, env: { HOME: served.home, ...env }, cwd: () => served.root }, requests);
  return { served, started: made.started, ...done };
}

it('wakes the reader and triggers the note job at the start and at the end of the input', async () => {
  const { outcome, started } = await commandWithWorkers([hello]);
  expect(outcome).toEqual(quietDone);
  // The second trigger of the note job is inside the hint window of the first one.
  expect(started).toEqual(['capture server', 'curation', 'capture server']);
});

it('starts the note job that its caller gives, with the entry and the environment of the command', async () => {
  const served = listed();
  const made = workers();
  const jobs: unknown[] = [];
  const env = { HOME: served.home, [NAMES.claudeProjectDirEnv]: served.root };

  await agentCommand({
    ...made.context, env, cwd: () => served.root, noteJob: (_p, event, options) => jobs.push([event, options]),
  }, [hello]);

  const options = { entry: made.context.entry, env: { HOME: served.home } };
  expect(jobs).toEqual([['SessionStart', options], ['SessionEnd', options]]);
});

it('starts no note job worker and changes no settings file for one hundred searches', async () => {
  const searches = Array.from({ length: 100 }, (_, i) => call(10 + i, 'search', { query: 'migration' }));
  const { started, served } = await commandWithWorkers([hello, ...searches]);
  expect(started).toEqual(['capture server', 'curation', ...Array.from({ length: 100 }, () => 'capture tool'), 'capture server']);
  expect(readdirSync(served.home)).toEqual([NAMES.machineDir]);
});

it('gives one note job for a project whose only record is the second one', async () => {
  const served = listed();
  withNotes(served, 'codex');
  vi.spyOn(performance, 'now').mockReturnValue(1_000);
  const made = workers();
  const context = { ...made.context, env: { HOME: served.home }, cwd: () => served.root };
  const jobs = (): number => made.started.filter(start => start === 'curation').length;

  await agentCommand(context, [hello, search2]);
  expect(jobs()).toBe(1);
  // A second start inside the window of the first one, and each tool call, start no job.
  await agentCommand(context, [hello, search2]);
  expect(jobs()).toBe(1);
});

it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('ends as at the end of the input when the agent stops it with %s', async signal => {
  const served = listed();
  const made = workers();
  const input = new PassThrough();
  const output = new PassThrough();
  const before = process.listenerCount(signal);
  output.once('data', () => {
    if (process.listenerCount(signal) === before) input.end();
    else process.emit(signal);
  });
  input.write(line(hello));
  const outcome = await runMcpCommand(['--agent', 'codex'], {
    ...made.context, env: { HOME: served.home }, cwd: () => served.root, table: activeTable(), input, output, stop: () => input.destroy(),
  });
  expect([outcome, input.writableEnded]).toEqual([quietDone, false]);
  expect(made.started).toEqual(['capture server', 'capture server']);
  expect(process.listenerCount(signal)).toBe(before);
});

it('starts no worker at all in an internal run', async () => {
  const { started, replies } = await commandWithWorkers([hello, search2], { [NAMES.internalEnv]: '1' });
  expect(started).toEqual([]);
  expect(toolResult(replies[1]).isError).toBe(false);
});

it.each([
  ['instructions', 1], ['first-search', 1], [null, 1], ['start-hook', 0], ['none', 0],
] as const)('gives the lessons of the project by the way %s: %s time in a session', async (way, times) => {
  const served = listed();
  withNotes(served);
  const { replies } = await agentCommand(
    { env: { HOME: served.home, PATH: process.env['PATH'] }, cwd: () => served.root, table: activeTable(way) },
    [hello, search2, call(3, 'search', { query: 'rollback' }), call(4, 'show', { citation: `${SESSION.slice(0, 8)}#1` })],
  );
  expect(JSON.stringify(replies).split(NOTE).length - 1).toBe(times);
});

it.each(['opencode', 'goose'])('serves %s the two tools, with the lessons in the instructions at the handshake', async agent => {
  const served = listed();
  withNotes(served);
  const output = new PassThrough();
  const written = collect(output);

  const outcome = await runMcpCommand(['--agent', agent], {
    ...workers().context, env: { HOME: served.home }, cwd: () => served.root, table: fixedTable(agent),
    input: chunked([hello, listTools(3), search2].map(line)), output,
  });

  const [first, listedTools, searched] = written();
  expect(outcome).toEqual(quietDone);
  expect((first as { result: { instructions: string } }).result.instructions.split(NOTE)).toHaveLength(2);
  expect(listedTools).toEqual({ jsonrpc: '2.0', id: 3, result: { tools: JSON.parse(JSON.stringify(TOOLS)) as unknown } });
  expect(toolResult(searched).text).not.toContain(NOTE);
});

it('gives Claude Code a sentence of another agent, with the agent in the header line', async () => {
  const { root, p } = captured();
  unwrap(repairAtStart(p));
  const rows = [replied('the lantern harbor closes at dusk')];
  await agentSession(p, { agent: 'codex', nativeId: 'thread-lantern', rows }, { indexer: createIndexer() });

  const run = server(root, root, [line(hello), line(call(2, 'search', { query: 'lantern' }))].join(''));

  const [, header, , body] = toolResult(lines(run.stdout)[1]).text.split('\n');
  expect(header).toMatch(/^\[2026-12-20 \| [0-9a-f]{8}#1 \| - \| - \| assistant \| codex\]$/u);
  expect(body).toBe('the lantern harbor closes at dusk');
});

it('waits for a reader in the server for another agent, by the table of that server', async () => {
  const served = listed();
  unwrap(coverAllAgents(served.p, { table: activeTable() }));
  unwrap(writeCache(served.p, { sessions: new Map(), folders: [], stamp: null, unread: 2, listed: new Set() }));
  // The server raises the wake flag at the call. No worker starts, so the wait ends at its limit.
  const { context } = workers();

  const { replies } = await agentCommand({ ...context, env: { HOME: served.home }, cwd: () => served.root }, [hello, search2]);

  const today = unwrap(search(served.p, { query: 'migration staging' }));
  expect(toolResult(replies[1]).text).toBe(`${today}\n2 sessions wait to be read.`);
});
