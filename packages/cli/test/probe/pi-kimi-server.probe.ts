import { copyFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setUpEntries } from '../../../archive/src/install/agent-entries.js';
import type { EntryOutcome } from '../../../archive/src/install/agent-entries.js';
import { AGENT_INSTRUCTIONS } from '../../../archive/src/mcp/instructions.js';
import { activeBin } from '../../../../tests/helpers/active-bin.js';
import { activeTable } from '../../../../tests/helpers/agent-server.js';
import { createScratch } from '../../../../tests/helpers/agent-scratch.js';
import type { Scratch } from '../../../../tests/helpers/agent-scratch.js';
import { OTHER_ID, PROJECT_ID, unwrap } from '../../../../tests/helpers/archive-project.js';
import { waitFor } from '../../../../tests/helpers/built-bin.js';
import { startFakeModel } from '../../../../tests/helpers/fake-model.js';
import type { FakeModel, ModelCall, ModelRequest } from '../../../../tests/helpers/fake-model.js';
import { connectKimi } from '../../../../tests/helpers/kimi-server.js';
import { connectPi } from '../../../../tests/helpers/pi-rpc.js';
import { inSuite, recordProof, startProof } from '../../../../tests/helpers/probe-results.js';
import type { AgentClaim } from '../../../../tests/helpers/probe-results.js';
import { count, shop, stored, textOf } from '../../../../tests/helpers/probe-shop.js';
import type { Shop } from '../../../../tests/helpers/probe-shop.js';

// Opt-in probes of the real Pi and Kimi Code programs with our MCP server. They run only with ARCHIVE_PROOF=1, after
// `npm run build`. Each uses one exact version in a scratch folder with a scratch home, and a model server on this
// machine. The program starts a copy of the built bin in which it is active. The runs come first, so that they share one
// wait. Each test states a fact that such a run showed. All text is invented.

const ACTIVE = process.env.ARCHIVE_PROOF === '1';
/** A worker makes a full scan at most one time in 60 seconds, so the last turn of a run can wait that long. */
const STORED_MS = 90_000;
const THIRD_ID = '12345678-1234-4234-8234-123456789fed';
const FOURTH_ID = '12345678-1234-4234-8234-123456789cba';
const QUERY = 'invented migration';
/** The last answer of each run that has to reach the store of its project. */
const LAST = [
  ['red', 'Invented answer of the first run.'], ['green', 'Invented answer with no call.'],
  ['blue', 'Invented answer before the stop.'], ['blue', 'Invented answer after the stop.'],
] as const;
const LAST_TESTS = LAST.map(([name, text]) => `stores the last turn of each run in ${name}: ${text}`);

/** The tests of this file that prove a check of each agent. Their reader probe proves the other checks. */
const KIMI_SUITE = 'kimi code 2.11.0 with the archive server';
const PI_SUITE = 'pi 1.12.0 with the archive server';
const TWO = 'serves each of two open projects its own store';
const CLAIMS: readonly AgentClaim[] = [{
  agent: 'pi', version: '1.12.0', signedIn: false,
  checks: {
    wake: inSuite(PI_SUITE, 'takes the words of our entry, and connects to our server', TWO, ...LAST_TESTS,
      'stores a run that ended before our server worked, at a later run in its project'),
    wayOut: inSuite(PI_SUITE, 'sends the model no whole instructions of the server, so a lesson comes with the first search'),
  },
}, {
  agent: 'kimi-code', version: '2.11.0', signedIn: false,
  checks: {
    wake: inSuite(KIMI_SUITE, 'keeps mcp.json valid with our entry added, and starts our server from it', TWO, ...LAST_TESTS),
    wayOut: inSuite(KIMI_SUITE, 'sends the model no instructions of the server, so a lesson comes with the first search'),
  },
}];
startProof(CLAIMS);
afterAll(({}, file) => recordProof(CLAIMS, file));
const MOVED = 'Invented answer of a moved home.';
const QUICK = 'Invented answer of a quick run.';

interface Shops {
  readonly red: Shop;
  readonly blue: Shop;
  readonly green: Shop;
}

/** Three projects on the machine list of the scratch home. */
const threeShops = (home: string, agent: string): Shops => ({
  red: shop('red', PROJECT_ID, home, agent), blue: shop('blue', OTHER_ID, home, agent),
  green: shop('green', THIRD_ID, home, agent),
});

/** Add our entry as the product does. */
const addEntry = (at: Shop, agent: string, env: NodeJS.ProcessEnv, bin: string): readonly EntryOutcome[] =>
  unwrap(setUpEntries(at.p, {
    env, source: { node: process.execPath, entry: bin }, table: activeTable(null, [agent]), noWait: true,
  }));

/** How often the last request holds the fact and the note of red, then of blue. */
const holds = (request: ModelRequest | undefined, { red, blue }: Shops): readonly boolean[] => {
  const text = textOf(request);
  return [red.fact, red.note, blue.fact, blue.note].map(part => count(text, part) > 0);
};

const allStored = (shops: Shops): Promise<unknown> =>
  waitFor(() => LAST.every(([name, text]) => stored(shops[name].p).includes(text)), STORED_MS);

async function cleanUp(scratch: Scratch | undefined, model: FakeModel | undefined, shops: Shops | undefined) {
  scratch?.close();
  await model?.close();
  for (const each of Object.values(shops ?? {}) as Shop[]) rmSync(each.p.root, { recursive: true, force: true });
  expect(scratch?.leftPrograms() ?? []).toEqual([]);
}

describe.runIf(ACTIVE)('kimi code 2.11.0 with the archive server', () => {
  const VERSION = '2.11.0';
  let scratch: Scratch;
  let model: FakeModel;
  let shops: Shops;
  let entryFile = '';
  let added: readonly EntryOutcome[] = [];
  let first: readonly ModelRequest[] = [];
  const served: (readonly boolean[])[] = [];
  const exits: (number | null)[] = [];
  let movedStored = false;

  const search = (id: string): ModelCall => ({ id, name: `mcp__${NAMES.mcpServer}__search`, args: JSON.stringify({ query: QUERY }) });

  beforeAll(async () => {
    scratch = createScratch('kimi-server');
    model = await startFakeModel('Invented side answer.');
    const installed = await scratch.install('kimi', '@moonshot-ai/kimi-code', VERSION);
    const program = join(installed, 'dist', 'main.mjs');
    const home = scratch.folder('home', '.kimi-code');
    const moved = scratch.folder('home', 'moved');
    writeFileSync(join(home, 'config.toml'), [
      'default_model = "fake/invented-model"', 'telemetry = false',
      '[providers.fake]', 'type = "openai"', `base_url = "${model.url}"`, 'api_key = "invented-key"',
      '[models."fake/invented-model"]', 'provider = "fake"', 'model = "invented-model"', 'max_context_size = 100000', '',
    ].join('\n'));
    entryFile = join(home, 'mcp.json');
    writeFileSync(entryFile, '{\n  "mcpServers": {\n    "invented": { "command": "true", "enabled": false }\n  }\n}\n');
    shops = threeShops(scratch.home, 'kimi-code');
    const { red, blue, green } = shops;
    const env = scratch.env({});
    added = addEntry(red, 'kimi-code', env, activeBin(scratch.folder('bin'), 'kimi-code'));
    for (const name of ['config.toml', 'mcp.json']) copyFileSync(join(home, name), join(moved, name));

    const print = async (at: Shop, prompt: string, over: NodeJS.ProcessEnv = env): Promise<void> => {
      const exit = await scratch.run(process.execPath, [program, '-p', prompt], { env: over, cwd: at.p.root, timeoutMs: 60_000 });
      exits.push(exit.status);
    };
    model.next({ text: MOVED });
    await print(green, 'Invented prompt of a moved home.', scratch.env({ KIMI_CODE_HOME: moved }));

    model.next({ calls: [search('call_one')] }, { text: 'Invented answer of the first run.' });
    const before = model.requests.length;
    await print(red, 'Invented prompt one.');
    first = model.requests.slice(before);

    // No tool call, so only the start and the end of the server can wake the reader for this turn.
    model.next({ text: 'Invented answer with no call.' });
    await print(green, 'Invented prompt with no call.');

    const two = await connectKimi(scratch, program, env);
    for (const [at, project] of [red, blue].entries()) {
      const session = await two.open(project.p.root);
      model.next({ text: 'Invented first answer.' });
      await two.prompt(session, 'Invented first prompt.');
      model.next({ calls: [search(`call_open${at}`)] }, { text: 'Invented answer of two open projects.' });
      await two.prompt(session, 'Invented prompt two.');
      served.push(holds(model.requests.at(-1), shops));
    }
    await two.close();

    const hard = await connectKimi(scratch, program, env);
    model.next({ text: 'Invented answer before the stop.' });
    await hard.prompt(await hard.open(blue.p.root), 'Invented prompt three.');
    await hard.close();
    model.next({ text: 'Invented answer after the stop.' });
    await print(blue, 'Invented prompt four.');

    await allStored(shops);
    movedStored = stored(green.p).includes(MOVED);
  }, 600_000);

  afterAll(() => cleanUp(scratch, model, shops));

  it('keeps mcp.json valid with our entry added, and starts our server from it', () => {
    expect(added).toEqual([{ agent: 'kimi-code', kind: 'mcp', state: 'added' }]);
    const entry = JSON.parse(readFileSync(entryFile, 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(entry.mcpServers)).toEqual(['invented', NAMES.mcpServer]);
    const tools = (first[0]?.body.tools ?? []) as { function?: { name?: string } }[];
    expect(tools.map(tool => tool.function?.name)).toEqual(expect.arrayContaining([search('').name]));
    expect([exits, model.waiting()]).toEqual([[0, 0, 0, 0], 0]);
  });

  it('sends the model no instructions of the server, so a lesson comes with the first search', () => {
    const [line = ''] = AGENT_INSTRUCTIONS.split('\n\n');
    expect(first.map(request => [count(textOf(request), line), count(textOf(request), shops.red.note)]))
      .toEqual([[0, 0], [0, 1]]);
  });

  it('serves each of two open projects its own store', () => {
    expect(served).toEqual([[true, true, false, false], [false, false, true, true]]);
  });

  it.each(LAST)('stores the last turn of each run in %s: %s', (name, text) => {
    expect(stored(shops[name].p)).toContain(text);
  });

  it('stores a run with a moved home only if our server gets the variable of the home', () => {
    expect(movedStored).toBe(true);
  });
});

describe.runIf(ACTIVE)('pi 1.12.0 with the archive server', () => {
  const VERSION = '1.12.0';
  let scratch: Scratch;
  let model: FakeModel;
  let program = '';
  let shops: Shops;
  let white: Shop | undefined;
  let added: readonly EntryOutcome[] = [];
  let listed = '';
  let movedEntry = '';
  let first: readonly ModelRequest[] = [];
  const served: (readonly boolean[])[] = [];
  const exits: (number | null)[] = [];
  let movedStored = false;

  const search = (id: string): ModelCall => ({
    id, name: 'codemode',
    args: JSON.stringify({ code: `return await tools.mcp__${NAMES.mcpServer}__search({ query: '${QUERY}' });` }),
  });

  beforeAll(async () => {
    scratch = createScratch('pi-server');
    model = await startFakeModel('Invented side answer.');
    const installed = await scratch.install('pi', '@earendil-works/pi-coding-agent', VERSION);
    program = join(installed, 'dist', 'bundle', 'cli.js');
    const home = scratch.folder('home', '.pi', 'agent');
    const moved = scratch.folder('home', 'moved');
    writeFileSync(join(home, 'models.json'), JSON.stringify({ providers: { fake: {
      baseUrl: model.url, api: 'openai-completions', apiKey: 'invented-key', models: [{ id: 'invented-model' }],
    } } }));
    copyFileSync(join(home, 'models.json'), join(moved, 'models.json'));
    shops = threeShops(scratch.home, 'pi');
    const { red, blue, green } = shops;
    // The run with a moved home has a project of its own: the worker of a project keeps the variables of its start.
    const fourth = shop('white', FOURTH_ID, scratch.home, 'pi');
    white = fourth;
    const env = scratch.env({ PI_OFFLINE: '1', PI_TELEMETRY: '0' });
    const bin = activeBin(scratch.folder('bin'), 'pi');
    added = addEntry(red, 'pi', env, bin);
    const movedEnv = { ...env, PI_CODING_AGENT_DIR: moved };
    const add = await scratch.run(process.execPath,
      [program, 'mcp', 'add', NAMES.mcpServer, '--', process.execPath, bin, 'mcp', '--agent', 'pi'],
      { env: movedEnv, cwd: scratch.work, timeoutMs: 60_000 });
    exits.push(add.status);
    movedEntry = readFileSync(join(moved, 'mcp.json'), 'utf8');

    const flags = ['--provider', 'fake', '--model', 'invented-model'];
    const print = async (at: Shop, prompt: string, over: NodeJS.ProcessEnv = env): Promise<void> => {
      const exit = await scratch.run(process.execPath, [program, '-p', ...flags, prompt],
        { env: over, cwd: at.p.root, timeoutMs: 60_000 });
      exits.push(exit.status);
    };
    const rpc = (at: Shop) => {
      const running = scratch.start(process.execPath, [program, '--mode', 'rpc', ...flags],
        { env, cwd: at.p.root, timeoutMs: 180_000 });
      return { running, ...connectPi(running) };
    };
    listed = (await scratch.run(process.execPath, [program, 'mcp', 'list'], { env, cwd: red.p.root, timeoutMs: 60_000 })).stdout;

    // Pi does not wait for our server before its first request. A reply takes longer than that here, as a real one does.
    const slow = () => new Promise<void>(done => setTimeout(done, 3_000));
    model.next({ text: MOVED, midway: slow });
    await print(fourth, 'Invented prompt of a moved home.', movedEnv);

    model.next({ calls: [search('call_one')] }, { text: 'Invented answer of the first run.' });
    const before = model.requests.length;
    await print(red, 'Invented prompt one.');
    first = model.requests.slice(before);

    // This run ends at once, so our server does no work in it. The next run in the project takes it up.
    model.next({ text: QUICK });
    await print(green, 'Invented prompt of a quick run.');
    // No tool call, so only the start and the end of the server can wake the reader for this turn.
    model.next({ text: 'Invented answer with no call.', midway: slow });
    await print(green, 'Invented prompt with no call.');

    const open = [rpc(red), rpc(blue)];
    for (const [at, pi] of open.entries()) {
      model.next({ calls: [search(`call_open${at}`)] }, { text: 'Invented answer of two open projects.' });
      await pi.run({ type: 'prompt', message: 'Invented prompt two.' });
      served.push(holds(model.requests.at(-1), shops));
    }
    for (const pi of open) await pi.close();

    const hard = rpc(blue);
    model.next({ text: 'Invented answer before the stop.' });
    await hard.run({ type: 'prompt', message: 'Invented prompt three.' });
    hard.running.kill();
    await hard.running.exit;
    model.next({ text: 'Invented answer after the stop.' });
    await print(blue, 'Invented prompt four.');

    await allStored(shops);
    await waitFor(() => stored(green.p).includes(QUICK), STORED_MS);
    await waitFor(() => stored(fourth.p).includes(MOVED), STORED_MS);
    movedStored = stored(fourth.p).includes(MOVED);
  }, 600_000);

  afterAll(async () => {
    if (white !== undefined) rmSync(white.p.root, { recursive: true, force: true });
    await cleanUp(scratch, model, shops);
  });

  it('takes the words of our entry, and connects to our server', () => {
    expect(added).toEqual([{ agent: 'pi', kind: 'mcp', state: 'added' }]);
    expect(listed).toContain(`${NAMES.mcpServer}: connected, 2 tools`);
    expect([exits, model.waiting()]).toEqual([[0, 0, 0, 0, 0, 0], 0]);
  });

  it('stores a run that ended before our server worked, at a later run in its project', () => {
    expect(stored(shops.green.p)).toContain(QUICK);
  });

  it('gives a small output of one run in print mode, with the model and its tokens from a short extension', async () => {
    const extension = join(scratch.folder('tmp', 'usage'), 'usage.js');
    writeFileSync(extension, [
      'export default function (pi) {',
      "  pi.on('message_end', async ({ message }) => {",
      "    if (message.role !== 'assistant') return;",
      '    const { provider, model, usage } = message;',
      "    process.stderr.write(JSON.stringify({ provider, model, usage }) + '\\n');",
      '  });',
      '}', '',
    ].join('\n'));
    const input = 'Invented note input. '.repeat(2_000);
    const env = scratch.env({ PI_OFFLINE: '1', PI_TELEMETRY: '0' });
    // With no tools, the model server answers with its text for such requests.
    const note = (...mode: string[]) => scratch.run(process.execPath, [
      program, ...mode, '--no-session', '--no-tools', '--provider', 'fake', '--model', 'invented-model', input,
    ], { env, cwd: scratch.work, timeoutMs: 60_000 });
    // `--no-extensions` keeps the extensions of the person out, and `-e` still loads this one.
    const small = await note('-p', '--no-extensions', '-e', extension);
    const events = await note('--mode', 'json', '--no-extensions');

    expect([small.status, events.status]).toEqual([0, 0]);
    expect(small.stdout).toBe('Invented side answer.\n');
    const last = small.stderr.trim().split('\n').at(-1) ?? '';
    expect(JSON.parse(last)).toMatchObject({ provider: 'fake', model: 'invented-model', usage: { input: 10, output: 5 } });
    expect([small.stdout.length + small.stderr.length < 1_000, events.stdout.length > 3 * input.length]).toEqual([true, true]);
  }, 180_000);

  it('writes mcp.json into the folder that PI_CODING_AGENT_DIR names', () => {
    expect(Object.keys((JSON.parse(movedEntry) as { mcpServers: object }).mcpServers)).toEqual([NAMES.mcpServer]);
  });

  it('sends the model no whole instructions of the server, so a lesson comes with the first search', () => {
    expect(first.map(request => [count(textOf(request), AGENT_INSTRUCTIONS), count(textOf(request), shops.red.note)]))
      .toEqual([[0, 0], [0, 1]]);
  });

  it('serves each of two open projects its own store', () => {
    expect(served).toEqual([[true, true, false, false], [false, false, true, true]]);
  });

  it.each(LAST)('stores the last turn of each run in %s: %s', (name, text) => {
    expect(stored(shops[name].p)).toContain(text);
  });

  it('stores a run with a moved home only if our server gets the variable of the home', () => {
    expect(movedStored).toBe(true);
  });
});
