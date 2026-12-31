import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setUpEntries } from '../../../archive/src/install/agent-entries.js';
import type { EntryOutcome } from '../../../archive/src/install/agent-entries.js';
import { connectAcp } from '../../../../tests/helpers/acp.js';
import { activeBin } from '../../../../tests/helpers/active-bin.js';
import { activeTable } from '../../../../tests/helpers/agent-server.js';
import { createScratch } from '../../../../tests/helpers/agent-scratch.js';
import type { Running, Scratch } from '../../../../tests/helpers/agent-scratch.js';
import { OTHER_ID, PROJECT_ID, unwrap } from '../../../../tests/helpers/archive-project.js';
import { waitFor } from '../../../../tests/helpers/built-bin.js';
import { startFakeModel } from '../../../../tests/helpers/fake-model.js';
import type { FakeModel, ModelCall, ModelRequest } from '../../../../tests/helpers/fake-model.js';
import { inSuite, recordProof, startProof } from '../../../../tests/helpers/probe-results.js';
import type { AgentClaim } from '../../../../tests/helpers/probe-results.js';
import { count, shop, stored, textOf } from '../../../../tests/helpers/probe-shop.js';
import type { Shop } from '../../../../tests/helpers/probe-shop.js';

// Opt-in probes of the real Qwen Code and Gemini CLI programs with our MCP server and our start hook. They run only with
// ARCHIVE_PROOF=1, after `npm run build`. Each uses one exact version in a scratch folder with a scratch home, and a
// model server on this machine. The program starts a copy of the built bin in which it is active. The runs come first,
// so that they share one wait. Each test states a fact that such a run showed. All text is invented.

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
const MOVED = 'Invented answer of a moved home.';
/** The question of Gemini CLI about a folder that the person has not trusted, and the choice that it starts with. */
const TRUST_QUESTION = 'Do you trust the files in this folder?';
const TRUST_DEFAULT = '● 1. Trust folder';
/** The settings of a person, with comments. */
const commented = (settings: object): string =>
  `// Invented comment of the person.\n${JSON.stringify(settings, null, 2).replace('{\n', '{\n  /* Invented block comment. */\n')}\n`;

interface Program {
  readonly name: 'qwen' | 'gemini';
  readonly agent: 'qwen-code' | 'gemini-cli';
  readonly product: string;
  readonly version: string;
  readonly entry: readonly string[];
  /** The variable that moves the folder of the settings, and the settings folder below the folder that it names. */
  readonly moved: { readonly variable: string; readonly below: readonly string[] };
  readonly search: string;
  readonly settings: object;
  readonly env: (model: FakeModel) => Readonly<Record<string, string>>;
  readonly flags: readonly string[];
  /** How often a request of the ACP mode holds the note of its project. */
  readonly acpNotes: 0 | 1;
  /** Does a print run offer our search tool to the model? */
  readonly printSearch: boolean;
}

const PROGRAMS: readonly Program[] = [
  {
    name: 'qwen', agent: 'qwen-code', product: '@qwen-code/qwen-code', version: '0.35.0', entry: ['cli-entry.js'],
    moved: { variable: 'QWEN_HOME', below: [] },
    search: `mcp__${NAMES.mcpServer}__search`,
    settings: {
      security: { auth: { selectedType: 'openai' } },
      privacy: { usageStatisticsEnabled: false },
      telemetry: { enabled: false },
      general: { enableAutoUpdate: false },
      // Calls of the program to the model of their own would take replies of the script.
      memory: { enableManagedAutoMemory: false, enableManagedAutoDream: false, enableAutoSkill: false },
      model: { skipNextSpeakerCheck: true },
      ui: { enableFollowupSuggestions: false },
    },
    env: model => ({ OPENAI_API_KEY: 'invented-key', OPENAI_BASE_URL: model.url, OPENAI_MODEL: 'invented-model' }),
    flags: [], acpNotes: 1, printSearch: true,
  },
  {
    name: 'gemini', agent: 'gemini-cli', product: '@google/gemini-cli', version: '0.74.1', entry: ['bundle', 'gemini.js'],
    moved: { variable: 'GEMINI_CLI_HOME', below: ['.gemini'] },
    search: `mcp_${NAMES.mcpServer}_search`,
    settings: {
      security: { auth: { selectedType: 'gemini-api-key' } },
      privacy: { usageStatisticsEnabled: false },
      telemetry: { enabled: false },
      general: { enableAutoUpdate: false, enableAutoUpdateNotification: false },
      model: { skipNextSpeakerCheck: true },
    },
    env: model => ({
      GEMINI_API_KEY: 'invented-key', GOOGLE_GEMINI_BASE_URL: model.url.replace(/\/v1$/u, ''),
      GEMINI_CLI_NO_RELAUNCH: 'true', GEMINI_CLI_TRUST_WORKSPACE: 'true',
    }),
    flags: ['-m', 'gemini-2.5-pro'], acpNotes: 0, printSearch: false,
  },
];

/** The tests of this file that prove a check of each agent. Their reader probe proves the other checks. */
const CLAIMS: readonly AgentClaim[] = PROGRAMS.map(({ name, agent, version }) => {
  // The runner puts quotes around each value of the title.
  const suite = `'${name}' '${version}' with the archive server`;
  return {
    agent, version, signedIn: false,
    checks: {
      wake: inSuite(suite, 'serves each of two open projects its own store in the ACP mode',
        ...LAST.map(([shopName, text]) => `stores the last turn of each run in ${shopName}: ${text}`)),
      wayOut: inSuite(suite, 'runs our start hook with its time limit in a print run, whose request holds the lesson one time',
        ...(name === 'gemini' ? ['runs our start hook in the interactive mode, whose request holds the lesson'] : [])),
    },
  };
});
startProof(CLAIMS);
afterAll(({}, file) => recordProof(CLAIMS, file));

/** What one run of the interactive mode showed. */
interface Terminal {
  /** How often each request to the model holds the note. */
  readonly notes: readonly number[];
  readonly screen: string;
}

describe.runIf(ACTIVE).each(PROGRAMS)('$name $version with the archive server', (kind) => {
  let scratch: Scratch;
  let model: FakeModel;
  let shops: Readonly<Record<'red' | 'blue' | 'green' | 'white', Shop>> | undefined;
  let entryFile = '';
  let refused: readonly EntryOutcome[] = [];
  let untouched = false;
  let added: readonly EntryOutcome[] = [];
  let entries = '';
  let first: readonly ModelRequest[] = [];
  let movedStored = false;
  let trusted: Terminal | undefined;
  let untrusted: Terminal | undefined;
  let untrustedPrint: { readonly status: number | null; readonly stderr: string } | undefined;
  const served: (readonly number[])[] = [];
  const exits: (number | null)[] = [];

  const search = (id: string): ModelCall => ({ id, name: kind.search, args: JSON.stringify({ query: QUERY }) });
  const at = (name: 'red' | 'blue' | 'green' | 'white'): Shop => {
    if (shops === undefined) throw new Error('No project');
    return shops[name];
  };
  /** How often the last request holds the fact and the note of red, then of blue. */
  const holds = (): readonly number[] => {
    const text = textOf(model.requests.at(-1));
    return [at('red').fact, at('red').note, at('blue').fact, at('blue').note].map(part => count(text, part));
  };

  beforeAll(async () => {
    scratch = createScratch(`${kind.name}-server`);
    model = await startFakeModel('Invented side answer.');
    const installed = await scratch.install(kind.name, kind.product, kind.version);
    const program = join(installed, ...kind.entry);
    const home = scratch.folder('home', `.${kind.name}`);
    entryFile = join(home, 'settings.json');
    shops = {
      red: shop('red', PROJECT_ID, scratch.home, kind.agent), blue: shop('blue', OTHER_ID, scratch.home, kind.agent),
      // The run with a moved home has a project of its own: the worker of a project keeps the variables of its start.
      green: shop('green', THIRD_ID, scratch.home, kind.agent), white: shop('white', FOURTH_ID, scratch.home, kind.agent),
    };
    const env = scratch.env(kind.env(model));
    const source = { node: process.execPath, entry: activeBin(scratch.folder('bin'), kind.agent) };
    const addEntry = (): readonly EntryOutcome[] => unwrap(setUpEntries(at('red').p, {
      env, source, table: activeTable(null, [kind.agent]), noWait: true,
    }));
    writeFileSync(entryFile, commented(kind.settings));
    refused = addEntry();
    untouched = readFileSync(entryFile, 'utf8') === commented(kind.settings);
    writeFileSync(entryFile, `${JSON.stringify(kind.settings, null, 2)}\n`);
    added = addEntry();
    entries = readFileSync(entryFile, 'utf8');

    const moved = scratch.folder('tmp', 'moved');
    writeFileSync(join(scratch.folder('tmp', 'moved', ...kind.moved.below), 'settings.json'), entries);

    const print = async (where: Shop, prompt: string, over: NodeJS.ProcessEnv = env) => {
      const exit = await scratch.run(process.execPath, [program, ...kind.flags, '-p', prompt],
        { env: over, cwd: where.p.root, timeoutMs: 90_000 });
      return { status: exit.status, stderr: exit.stderr };
    };
    const open = async (where: Shop) => {
      const running: Running = scratch.start(process.execPath, [program, '--acp', ...kind.flags],
        { env, cwd: where.p.root, timeoutMs: 180_000 });
      const acp = await connectAcp(running);
      const session = String((await acp.call('session/new', { cwd: where.p.root, mcpServers: [] })).sessionId);
      const prompt = (text: string) => acp.call('session/prompt', { sessionId: session, prompt: [{ type: 'text', text }] });
      return { running, acp, prompt };
    };

    model.next({ text: MOVED });
    exits.push((await print(at('white'), 'Invented prompt of a moved home.', { ...env, [kind.moved.variable]: moved })).status);

    model.next({ text: 'Invented answer of the first run.' });
    const before = model.requests.length;
    exits.push((await print(at('red'), 'Invented prompt one.')).status);
    first = model.requests.slice(before);

    // No tool call, so only the hook and the start and end of the server can wake the reader for this turn.
    model.next({ text: 'Invented answer with no call.' });
    exits.push((await print(at('green'), 'Invented prompt with no call.')).status);

    const two = [await open(at('red')), await open(at('blue'))];
    for (const [index, session] of two.entries()) {
      model.next({ calls: [search(`call_open${index}`)] }, { text: 'Invented answer of two open projects.' });
      await session.prompt('Invented prompt two.');
      served.push(holds());
    }
    for (const session of two) await session.acp.close();

    const hard = await open(at('blue'));
    model.next({ text: 'Invented answer before the stop.' });
    await hard.prompt('Invented prompt three.');
    hard.running.kill();
    await hard.running.exit;
    model.next({ text: 'Invented answer after the stop.' });
    exits.push((await print(at('blue'), 'Invented prompt four.')).status);

    await waitFor(() => LAST.every(([name, text]) => stored(at(name).p).includes(text)), STORED_MS);
    await waitFor(() => stored(at('white').p).includes(MOVED), STORED_MS);
    movedStored = stored(at('white').p).includes(MOVED);

    if (kind.name !== 'gemini') return;
    // The interactive mode needs a terminal, which `expect` gives it.
    const terminal = join(scratch.folder('tmp'), 'terminal.exp');
    writeFileSync(terminal, 'spawn -noecho {*}$argv\nstty rows 50 columns 200 < $spawn_out(slave,name)\nset timeout 90\nexpect eof\n');
    const interactive = async (over: NodeJS.ProcessEnv): Promise<Terminal> => {
      const sent = model.requests.length;
      const running = scratch.start('/usr/bin/expect',
        [terminal, process.execPath, program, ...kind.flags, '-i', 'Invented interactive prompt.'],
        { env: { ...over, TERM: 'xterm-256color' }, cwd: at('red').p.root, timeoutMs: 120_000 });
      let screen = '';
      running.child.stdout?.on('data', (chunk: Buffer) => { screen = (screen + chunk.toString('utf8')).slice(-20_000); });
      await waitFor(() => model.requests.length > sent, 30_000);
      // A side request and the screen of the reply come after the first request.
      await new Promise(done => setTimeout(done, 3_000));
      running.kill();
      await running.exit;
      return {
        notes: model.requests.slice(sent).map(request => count(textOf(request), at('red').note)),
        screen: screen.replace(/\u001b\[[0-9;?]*[A-Za-z]/gu, ' ').replace(/ +/gu, ' '),
      };
    };
    trusted = await interactive(env);
    const { GEMINI_CLI_TRUST_WORKSPACE: _trust, ...without } = env;
    untrusted = await interactive(without);
    untrustedPrint = await print(at('red'), 'Invented untrusted prompt.', without);
  }, 900_000);

  afterAll(async () => {
    scratch?.close();
    await model?.close();
    for (const each of Object.values(shops ?? {})) rmSync(each.p.root, { recursive: true, force: true });
    await new Promise(done => setTimeout(done, 300));
    expect(scratch?.leftPrograms() ?? []).toEqual([]);
  });

  it('writes nothing into a settings file with comments', () => {
    expect([refused.map(outcome => outcome.state), untouched]).toEqual([['no-way', 'no-way'], true]);
  });

  it('takes the words of our entry, and keeps the settings valid with our start hook', () => {
    expect(added).toEqual([
      { agent: kind.agent, kind: 'mcp', state: 'added' }, { agent: kind.agent, kind: 'hook', state: 'added' },
    ]);
    const settings = JSON.parse(entries) as { mcpServers: object; hooks: { SessionStart: unknown[] } };
    expect(settings).toMatchObject(kind.settings);
    expect([Object.keys(settings.mcpServers), settings.hooks.SessionStart.length]).toEqual([[NAMES.mcpServer], 1]);
  });

  it('ends each run normally, and takes each reply of the script', () => {
    expect([exits, model.waiting()]).toEqual([[0, 0, 0, 0], 0]);
  });

  it('runs our start hook with its time limit in a print run, whose request holds the lesson one time', () => {
    const settings = JSON.parse(entries) as { hooks: { SessionStart: unknown[] } };
    expect(settings.hooks.SessionStart).toEqual([{ hooks: [expect.objectContaining({ timeout: 5_000 })] }]);
    expect(first.map(request => count(textOf(request), at('red').note)).filter(times => times > 0)).toEqual([1]);
    expect(first.some(request => textOf(request).includes(kind.search))).toBe(kind.printSearch);
  });

  it('serves each of two open projects its own store in the ACP mode', () => {
    expect(served).toEqual([[1, kind.acpNotes, 0, 0], [0, 0, 1, kind.acpNotes]]);
  });

  it.each(LAST)('stores the last turn of each run in %s: %s', (name, text) => {
    expect(stored(at(name).p)).toContain(text);
  });

  it('stores a run with a moved home, whose variable our server gets', () => {
    expect(movedStored).toBe(true);
  });

  it.runIf(kind.name === 'gemini')('runs our start hook in the interactive mode, whose request holds the lesson', () => {
    expect(Math.max(...trusted?.notes ?? [])).toBe(1);
    expect(trusted?.screen).not.toContain(TRUST_QUESTION);
  });

  it.runIf(kind.name === 'gemini')('asks the person to trust a new folder, and runs a print run only in a trusted one', () => {
    expect(untrusted?.screen).toContain(TRUST_QUESTION);
    expect(untrusted?.screen).toContain(TRUST_DEFAULT);
    expect(Math.max(...untrusted?.notes ?? [])).toBe(1);
    expect(untrustedPrint?.status).toBe(55);
    expect(untrustedPrint?.stderr).toContain('not running in a trusted directory');
  });
});
