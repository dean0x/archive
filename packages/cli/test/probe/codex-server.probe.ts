import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { NAMES } from '@internal/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setUpEntries } from '../../../archive/src/install/agent-entries.js';
import type { EntryOutcome } from '../../../archive/src/install/agent-entries.js';
import { AGENT_INSTRUCTIONS } from '../../../archive/src/mcp/instructions.js';
import { activeBin } from '../../../../tests/helpers/active-bin.js';
import { createScratch } from '../../../../tests/helpers/agent-scratch.js';
import type { Running, Scratch } from '../../../../tests/helpers/agent-scratch.js';
import { activeTable } from '../../../../tests/helpers/agent-server.js';
import { OTHER_ID, PROJECT_ID, unwrap } from '../../../../tests/helpers/archive-project.js';
import { waitFor } from '../../../../tests/helpers/built-bin.js';
import { connectAppServer } from '../../../../tests/helpers/codex-app-server.js';
import type { AppServer } from '../../../../tests/helpers/codex-app-server.js';
import { startFakeModel } from '../../../../tests/helpers/fake-model.js';
import type { FakeModel, ModelRequest, Reply } from '../../../../tests/helpers/fake-model.js';
import { inSuite, recordProof, startProof } from '../../../../tests/helpers/probe-results.js';
import type { AgentClaim } from '../../../../tests/helpers/probe-results.js';
import { count, shop, stored, textOf } from '../../../../tests/helpers/probe-shop.js';
import type { Shop } from '../../../../tests/helpers/probe-shop.js';

// An opt-in probe of the real Codex program with our MCP server. It runs only with ARCHIVE_PROOF=1, after `npm run build`.
// It uses one exact version in a scratch folder with a scratch home, and a model server on this machine. Codex starts
// a copy of the built bin in which Codex is active. The runs come first, so that they share one wait. Each test states
// a fact that such a run showed. All text is invented.

const ACTIVE = process.env.ARCHIVE_PROOF === '1';
const VERSION = '0.180.0';
/** A worker makes a full scan at most one time in 60 seconds, so the last turn of a run can wait that long. */
const STORED_MS = 90_000;
const THIRD_ID = '12345678-1234-4234-8234-123456789fed';
const FOURTH_ID = '12345678-1234-4234-8234-123456789cba';
const PLAIN = 'Invented answer of a moved home with a plain entry.';
const CARRIED = 'Invented answer of a moved home with our entry.';

/** The last answer of each run that has to reach the store of its project. */
const LAST = [
  ['red', 'Invented answer one.'], ['red', 'Invented answer two.'], ['blue', 'Invented answer two.'],
  ['green', 'Invented answer with no call.'], ['blue', 'Invented answer before the stop.'],
  ['blue', 'Invented answer after the stop.'],
] as const;

/** The tests of this file that prove a check of Codex. Its reader probe proves the other checks. */
const CLAIMS: readonly AgentClaim[] = [{
  agent: 'codex', version: VERSION, signedIn: false,
  checks: {
    wake: inSuite(`codex ${VERSION} with the archive server`,
      'gives the model the whole instructions with the result of its tool search', 'serves each of two open projects its own store',
      ...LAST.map(([name, text]) => `stores the last turn of each run in ${name}: ${text}`), 'stores no session in another project'),
    wayOut: inSuite(`codex ${VERSION} with the archive server`, 'brings the lessons to the model one time, with the reply of the first search'),
  },
}];
startProof(CLAIMS);
afterAll(({}, file) => recordProof(CLAIMS, file));

const SEARCH = { name: 'search', namespace: `mcp__${NAMES.mcpServer}`, args: JSON.stringify({ query: 'invented migration' }) };
const searchAs = (id: string): Reply => ({ calls: [{ id, ...SEARCH }] });

describe.runIf(ACTIVE)(`codex ${VERSION} with the archive server`, () => {
  let scratch: Scratch;
  let model: FakeModel;
  let binary = '';
  let red: Shop;
  let blue: Shop;
  let green: Shop;
  /** The run with our entry in a moved home has a project of its own: a worker keeps the variables of its start. */
  let white: Shop;
  let added: readonly EntryOutcome[] = [];
  let carried = '';
  const exits: (number | null)[] = [];
  /** The requests of the first run. */
  let one: readonly ModelRequest[] = [];
  /** Does the last request of a thread in red, then in blue, hold the fact of red and the fact of blue? */
  const seen: boolean[][] = [];

  const config = (): string => [
    'model = "gpt-5.5"', 'model_provider = "fake"', 'check_for_update_on_startup = false',
    '[model_providers.fake]', 'name = "fake"', `base_url = "${model.url}"`, 'wire_api = "responses"',
    'request_max_retries = 0', 'stream_max_retries = 0', '[analytics]', 'enabled = false', '',
  ].join('\n');
  const register = async (bin: string, env: NodeJS.ProcessEnv): Promise<void> => {
    const added = await scratch.run(binary, ['mcp', 'add', NAMES.mcpServer, '--', process.execPath, bin, 'mcp', '--agent', 'codex'],
      { env, cwd: scratch.work, timeoutMs: 30_000 });
    if (added.status !== 0) throw new Error(added.stderr.slice(-800));
  };
  const exec = async (at: Shop, prompt: string, extra: Readonly<Record<string, string>> = {}): Promise<void> => {
    const exit = await scratch.run(binary, ['exec', '--skip-git-repo-check', prompt],
      { env: scratch.env(extra), cwd: at.p.root, timeoutMs: 60_000 });
    exits.push(exit.status);
  };
  /** The app server runs in a folder that is no project. */
  const serve = async (): Promise<{ readonly running: Running; readonly server: AppServer }> => {
    const running = scratch.start(binary, ['app-server'], { env: scratch.env({}), cwd: scratch.work, timeoutMs: 120_000 });
    return { running, server: await connectAppServer(running, () => undefined) };
  };
  const thread = async (server: AppServer, at: Shop): Promise<string> => (await server.call('thread/start', {
    cwd: at.p.root, approvalPolicy: 'untrusted', sandbox: 'read-only',
  })).thread.id;
  const turn = async (server: AppServer, threadId: string, prompt: string, replies: readonly Reply[]): Promise<void> => {
    model.next(...replies);
    const started = await server.call('turn/start', { threadId, input: [{ type: 'text', text: prompt }] });
    await server.notice('turn/completed', params => params.turn.id === started.turn.id);
  };

  beforeAll(async () => {
    scratch = createScratch('codex-server');
    model = await startFakeModel();
    const installed = await scratch.install('codex', '@openai/codex', VERSION);
    binary = join(installed, '..', 'codex-darwin-arm64', 'vendor', 'aarch64-apple-darwin', 'bin', 'codex');
    red = shop('red', PROJECT_ID, scratch.home, 'codex');
    blue = shop('blue', OTHER_ID, scratch.home, 'codex');
    green = shop('green', THIRD_ID, scratch.home, 'codex');
    white = shop('white', FOURTH_ID, scratch.home, 'codex');
    const bin = activeBin(scratch.folder('bin'), 'codex');
    for (const home of ['.codex', 'moved', 'ours']) writeFileSync(join(scratch.folder('home', home), 'config.toml'), config());
    await register(bin, scratch.env({}));
    await register(bin, scratch.env({ CODEX_HOME: join(scratch.home, 'moved') }));
    // The product adds the entry with the program `codex` from the PATH.
    const env = scratch.env({ CODEX_HOME: join(scratch.home, 'ours') });
    added = unwrap(setUpEntries(white.p, {
      env: { ...env, PATH: `${dirname(binary)}${delimiter}${String(env['PATH'])}` },
      source: { node: process.execPath, entry: bin }, table: activeTable(null, ['codex']), noWait: true,
    }));
    carried = readFileSync(join(scratch.home, 'ours', 'config.toml'), 'utf8');

    model.next(
      { calls: [{ id: 'call_find', name: 'tool_search', args: '{"query": "archive search"}', kind: 'tool-search' }] },
      searchAs('call_one'), searchAs('call_two'), { text: 'Invented answer one.' },
    );
    await exec(red, 'Invented prompt one.');
    one = [...model.requests];

    // No tool call, so only the end of the server can wake the reader for this turn.
    model.next({ text: 'Invented answer with no call.' });
    await exec(green, 'Invented prompt with no call.');

    const { server } = await serve();
    const threads = [await thread(server, red), await thread(server, blue)];
    for (const id of threads) {
      await turn(server, id, 'Invented prompt two.', [searchAs('call_open'), { text: 'Invented answer two.' }]);
      const text = textOf(model.requests.at(-1));
      seen.push([count(text, red.fact) > 0, count(text, blue.fact) > 0]);
    }
    await server.close();

    const hard = await serve();
    await turn(hard.server, await thread(hard.server, blue), 'Invented prompt three.', [{ text: 'Invented answer before the stop.' }]);
    hard.running.kill();
    await hard.running.exit;
    model.next({ text: 'Invented answer after the stop.' });
    await exec(blue, 'Invented prompt four.');

    model.next({ text: PLAIN });
    await exec(green, 'Invented prompt five.', { CODEX_HOME: join(scratch.home, 'moved') });
    model.next({ text: CARRIED });
    await exec(white, 'Invented prompt six.', { CODEX_HOME: join(scratch.home, 'ours') });
    await waitFor(() => LAST.every(([name, text]) => stored({ red, blue, green }[name].p).includes(text)), STORED_MS);
    await waitFor(() => stored(white.p).includes(CARRIED), STORED_MS);
  }, 600_000);

  afterAll(async () => {
    scratch?.close();
    await model?.close();
    for (const each of [red, blue, green, white]) rmSync(each.p.root, { recursive: true, force: true });
    expect(scratch?.leftPrograms() ?? []).toEqual([]);
  });

  it('shows the model the first line of our instructions at the start, and neither the rest nor a lesson', () => {
    expect([exits, model.waiting(), one.length]).toEqual([[0, 0, 0, 0, 0], 0, 4]);
    const [line = '', rest = ''] = AGENT_INSTRUCTIONS.split('\n\n');
    const text = textOf(one[0]);
    expect([count(text, line), count(text, rest), count(text, red.note)]).toEqual([1, 0, 0]);
  });

  it('gives the model the whole instructions with the result of its tool search', () => {
    expect([count(textOf(one[1]), AGENT_INSTRUCTIONS), count(textOf(one[1]), red.note)]).toEqual([1, 0]);
  });

  it('brings the lessons to the model one time, with the reply of the first search', () => {
    const text = textOf(one[3]);
    expect([count(textOf(one[2]), red.note), count(text, red.note), count(text, red.fact), count(text, blue.note)]).toEqual([1, 1, 2, 0]);
  });

  it('serves each of two open projects its own store', () => {
    expect(seen).toEqual([[true, false], [false, true]]);
  });

  it.each(LAST)('stores the last turn of each run in %s: %s', (name, text) => {
    expect(stored({ red, blue, green }[name].p)).toContain(text);
  });

  it('stores no session in another project', () => {
    expect(stored(red.p).filter(text => /stop|no call/u.test(text))).toEqual([]);
    expect(stored(blue.p).filter(text => /one\.|no call/u.test(text))).toEqual([]);
    expect(stored(green.p).filter(text => /one\.|two\.|stop/u.test(text))).toEqual([]);
  });

  it('gives our server no CODEX_HOME, so a run with a moved home and a plain entry is not stored', () => {
    expect(stored(green.p)).not.toContain(PLAIN);
  });

  it('takes our entry with CODEX_HOME, so a run with a moved home is stored', () => {
    expect(added).toEqual([{ agent: 'codex', kind: 'mcp', state: 'added' }]);
    expect(carried).toContain('CODEX_HOME = ');
    expect(stored(white.p)).toContain(CARRIED);
  });
});
