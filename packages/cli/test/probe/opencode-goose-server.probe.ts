import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { leaveMachine, setUpEntries } from '../../../archive/src/install/agent-entries.js';
import type { EntryOutcome } from '../../../archive/src/install/agent-entries.js';
import { activeBin } from '../../../../tests/helpers/active-bin.js';
import { activeTable } from '../../../../tests/helpers/agent-server.js';
import { createScratch } from '../../../../tests/helpers/agent-scratch.js';
import type { Running, Scratch } from '../../../../tests/helpers/agent-scratch.js';
import { OTHER_ID, PROJECT_ID, unwrap } from '../../../../tests/helpers/archive-project.js';
import { waitFor } from '../../../../tests/helpers/built-bin.js';
import { startFakeModel } from '../../../../tests/helpers/fake-model.js';
import type { FakeModel, ModelCall, ModelRequest, Reply } from '../../../../tests/helpers/fake-model.js';
import {
  OPENCODE_MODEL, OPENCODE_SWITCHES, START_LIMIT_MS, expectNormalEnds, gooseVariables, openCodeSettings, probePrograms,
  shellCall, startsOf,
} from '../../../../tests/helpers/probe-programs.js';
import type { ProgramName, Programs } from '../../../../tests/helpers/probe-programs.js';
import { inSuite, recordProof, startProof } from '../../../../tests/helpers/probe-results.js';
import type { AgentClaim } from '../../../../tests/helpers/probe-results.js';
import { count, shop, stored, textOf } from '../../../../tests/helpers/probe-shop.js';
import type { Shop } from '../../../../tests/helpers/probe-shop.js';

// Opt-in probes of the real OpenCode 1.x, OpenCode 2.x and Goose with our MCP server. They run only with
// ARCHIVE_PROOF=1, after `npm run build`. They install nothing: they take the programs from the folder that
// ARCHIVE_PROOF_DIR names, and run them in a scratch home against a model server on this machine. The program starts a
// copy of the built bin in which it is active. The runs come first, so that they share one wait. A fact that no run
// showed yet has a comment that says so. All text is invented.

const ACTIVE = process.env.ARCHIVE_PROOF === '1';
const V1 = '1.19.6';
const V2 = '2.7.0';
const GOOSE = '1.64.0';
/** A worker makes a full scan at most one time in 60 seconds, so the last turn of a run can wait that long. */
const STORED_MS = 90_000;
/** The most time of the runs of one suite: each start has its limit, and there are two waits for the store. */
const limitOf = (starts: number): number => starts * START_LIMIT_MS + 2 * STORED_MS + 30_000;
const THIRD_ID = '12345678-1234-4234-8234-123456789fed';
const FOURTH_ID = '12345678-1234-4234-8234-123456789cba';
const FIFTH_ID = '12345678-1234-4234-8234-123456789aaa';
const QUERY = 'invented migration';
const RED = 'Invented answer of the first run.';
const GREEN = 'Invented answer with no call.';
const BEFORE = 'Invented answer before the stop.';
const AFTER = 'Invented answer after the stop.';
const MOVED = 'Invented answer of a moved home.';
/** The last answer of each run that has to reach the store of its project. */
const LAST = [['red', RED], ['green', GREEN], ['blue', BEFORE], ['blue', AFTER]] as const;

const ONE_SUITE = `opencode ${V1} with the archive server`;
const TWO_SUITE = `opencode ${V2} with the archive server`;
const GOOSE_SUITE = `goose ${GOOSE} with the archive server`;
const VERSION_TEST = 'runs the version that its results name';
const ENTRY_TEST = 'keeps each byte of the settings file outside our entry, and starts our server from it';
const GOOSE_ENTRY_TEST = 'gets our plugin file, starts our server from it, and keeps each value of config.yaml';
const TWO_TEST = 'gives each of two projects its own store';
const STOP_TEST = 'is stopped in the middle of a reply, and starts again in the same project';
const MOVED_TEST = 'stores a run with a moved home, whose variable the program gives our server';
const WAY_TEST = 'sends the model the lessons at the start or with the first search, and no text of another project';
const LAST_TESTS = LAST.map(([name, text]) => `stores the last turn of each run in ${name}: ${text}`);

/** The tests of this file that prove a check of each agent. Their reader probe proves the other checks. */
const wakeTests = (suite: string, entry: string): readonly string[] =>
  inSuite(suite, VERSION_TEST, entry, TWO_TEST, STOP_TEST, MOVED_TEST, ...LAST_TESTS);
const CLAIMS: readonly AgentClaim[] = [{
  agent: 'opencode', version: V2, signedIn: false,
  checks: {
    wake: [ONE_SUITE, TWO_SUITE].flatMap(suite => wakeTests(suite, ENTRY_TEST)),
    wayOut: [ONE_SUITE, TWO_SUITE].flatMap(suite => inSuite(suite, WAY_TEST)),
  },
}, {
  agent: 'goose', version: GOOSE, signedIn: false,
  checks: { wake: wakeTests(GOOSE_SUITE, GOOSE_ENTRY_TEST), wayOut: inSuite(GOOSE_SUITE, WAY_TEST) },
}];
startProof(CLAIMS);
afterAll(({}, file) => recordProof(CLAIMS, file));

type Agent = 'opencode' | 'goose';

interface Program {
  readonly name: ProgramName;
  /** The words of one headless run. */
  readonly headless: (prompt: string) => readonly string[];
}

/** The scratch machine of one suite. */
interface Machine {
  readonly programs: Programs;
  readonly scratch: Scratch;
  readonly model: FakeModel;
  readonly starts: ReturnType<typeof startsOf>;
  /** The copy of the built bin in which the agent is active. */
  readonly bin: string;
  /** A new project on the machine list of a home folder. */
  readonly project: (name: string, id: string, home: string) => Shop;
  readonly close: () => Promise<void>;
}

async function newMachine(label: string, agent: Agent): Promise<Machine> {
  const programs = probePrograms();
  const scratch = createScratch(label);
  const model = await startFakeModel('Invented side answer.');
  const made: Shop[] = [];
  return {
    programs, scratch, model, starts: startsOf(scratch),
    bin: activeBin(scratch.folder('home', 'bin'), agent),
    project(name, id, home) {
      const each = shop(name, id, home, agent);
      made.push(each);
      return each;
    },
    async close() {
      scratch.close();
      await model.close();
      for (const each of made) rmSync(each.p.root, { recursive: true, force: true });
      expect(scratch.leftPrograms(programs.folder)).toEqual([]);
    },
  };
}

const entryOptions = (agent: Agent, env: NodeJS.ProcessEnv, bin: string) =>
  ({ env, source: { node: process.execPath, entry: bin }, table: activeTable(null, [agent]) });

/** Add our entry as `init` does. */
const addEntry = (at: Shop, agent: Agent, env: NodeJS.ProcessEnv, bin: string): readonly EntryOutcome[] =>
  unwrap(setUpEntries(at.p, { ...entryOptions(agent, env, bin), noWait: true, putBack: true }));

/** Take each project off its machine as `uninstall` does. The last one takes the entry with it. */
const leave = (shops: readonly Shop[], agent: Agent, env: NodeJS.ProcessEnv, bin: string): readonly string[] =>
  shops.flatMap(at => unwrap(leaveMachine(at.p, entryOptions(agent, env, bin))));

interface Shops {
  readonly red: Shop;
  readonly blue: Shop;
  readonly green: Shop;
  /** The project of the run with a moved home: the worker of a project keeps the variables of its start. */
  readonly white: Shop;
}

const offered = (request: ModelRequest | undefined): readonly string[] =>
  ((request?.body['tools'] ?? []) as { name?: string; function?: { name?: string } }[])
    .map(tool => tool.function?.name ?? tool.name ?? '');
const listsTools = (request: ModelRequest): boolean => offered(request).length > 0;

/**
 * The call of our search, by the name that the program offers. OpenCode 2.x shows the tools of a server only inside
 * its tool `execute`. That this script form calls it is read from the sources.
 */
function searchCall(tools: readonly string[], id: string): ModelCall {
  const own = tools.find(name => name.includes(NAMES.mcpServer) && name.endsWith('search'));
  return own === undefined
    ? { id, name: 'execute', args: JSON.stringify({ code: `return await tools["${NAMES.mcpServer}"].search({ query: '${QUERY}' });` }) }
    : { id, name: own, args: JSON.stringify({ query: QUERY }) };
}

/** A reply that searches. It reads the tool names from the request that it answers. */
const searches = (model: FakeModel, id: string): Reply => ({
  get calls() {
    return [searchCall(offered(model.requests.findLast(listsTools)), id)];
  },
});

/** How often the last request holds the fact and the note of red, then of blue. */
const holds = (request: ModelRequest | undefined, { red, blue }: Shops): readonly boolean[] => {
  const text = textOf(request);
  return [red.fact, red.note, blue.fact, blue.note].map(part => count(text, part) > 0);
};
const says = (p: ProjectRef, words: string): boolean => stored(p).some(text => text.includes(words));

interface Runs {
  /** The requests with tools of the first run in red. */
  readonly first: readonly ModelRequest[];
  /** What the request after the search holds, in red and then in blue. */
  readonly served: readonly (readonly boolean[])[];
  /** The signal that ended the stopped run, and whether the test sent it. */
  readonly stopped: readonly [NodeJS.Signals | null, boolean];
  readonly movedStored: boolean;
}

/** One run with a moved home, one with a search, one with no call, one that is stopped and one after it. */
async function wakeRuns(
  { programs, scratch, model, starts }: Machine, program: Program, shops: Shops, env: NodeJS.ProcessEnv,
  movedEnv: NodeJS.ProcessEnv,
): Promise<Runs> {
  const file = programs[program.name];
  const headless = (at: Shop, prompt: string, over: NodeJS.ProcessEnv = env) =>
    starts.run(file, program.headless(prompt), over, at.p.root);
  const { red, blue, green, white } = shops;

  model.next({ text: MOVED });
  await headless(white, 'Invented prompt of a moved home.', movedEnv);

  model.next(searches(model, 'call_red'), { text: RED });
  const before = model.requests.length;
  await headless(red, 'Invented prompt one.');
  const first = model.requests.slice(before).filter(listsTools);

  // No tool call, so only the start and the end of the server can wake the reader for this turn.
  model.next({ text: GREEN });
  await headless(green, 'Invented prompt with no call.');

  // The stop comes while the reply after the call is on its way, so the words before the call are the last whole ones.
  let running: Running | undefined;
  let byTest = false;
  model.next(
    { text: BEFORE, calls: [shellCall(program.name, 'call_echo', 'echo invented')] },
    {
      text: 'Invented answer that the stop cuts.',
      midway: async () => {
        byTest = true;
        running?.kill();
      },
    },
  );
  running = scratch.start(file, program.headless('Invented prompt three.'),
    { env, cwd: blue.p.root, timeoutMs: START_LIMIT_MS });
  running.child.stdin?.end();
  const { signal } = await running.exit;

  model.next(searches(model, 'call_blue'), { text: AFTER });
  await headless(blue, 'Invented prompt four.');
  const served = [holds(first[1], shops), holds(model.requests.findLast(listsTools), shops)];

  await waitFor(() => LAST.every(([name, text]) => says(shops[name].p, text)), STORED_MS);
  await waitFor(() => says(white.p, MOVED), STORED_MS);
  return { first, served, stopped: [signal, byTest], movedStored: says(white.p, MOVED) };
}

/** The tests of the runs that are the same for each program. */
function runTests(suite: string, made: () => { readonly shops: Shops; readonly runs: Runs }): void {
  it(TWO_TEST, () => {
    const { shops: { red, blue, green }, runs } = made();
    expect(runs.served).toEqual([[true, true, false, false], [false, false, true, true]]);
    expect([says(red.p, GREEN), says(red.p, AFTER), says(blue.p, RED), says(green.p, RED)])
      .toEqual([false, false, false, false]);
  });

  it(STOP_TEST, () => {
    expect(made().runs.stopped).toEqual(['SIGKILL', true]);
  });

  it.each(LAST)('stores the last turn of each run in %s: %s', (name, text) => {
    expect(stored(made().shops[name].p)).toContainEqual(expect.stringContaining(text));
  });

  it(MOVED_TEST, () => {
    expect(made().runs.movedStored).toBe(true);
  });

  it(WAY_TEST, () => {
    const { shops: { red, blue, green }, runs: { first } } = made();
    const [start, searched] = first;
    const where = count(textOf(start), red.note) > 0 ? 'at the start'
      : count(textOf(searched), red.note) > 0 ? 'with the first search' : 'not at all';
    process.stdout.write(`lessons of ${suite}: ${where}\n`);
    expect(where).not.toBe('not at all');
    const others = [blue.fact, blue.note, green.fact, green.note];
    expect(first.flatMap(request => others.filter(part => count(textOf(request), part) > 0))).toEqual([]);
  });
}

const read = (file: string): string => readFileSync(file, 'utf8');

/** The one text that was put into `before` to give `after`, or undefined when more than that changed. */
function addedText(before: string, after: string): string | undefined {
  let same = 0;
  while (same < before.length && before[same] === after[same]) same += 1;
  const size = after.length - before.length;
  return size > 0 && after.slice(0, same) + after.slice(same + size) === before ? after.slice(same, same + size) : undefined;
}

const other = { type: 'local', command: ['/usr/bin/true'] };

/** A settings file of a person for one OpenCode line, with comments and one other server. */
const personalSettings = (program: 'opencode1' | 'opencode2', url: string): string => [
  '// An invented comment of the person.',
  '{',
  '  "$schema": "https://opencode.ai/config.json",',
  ...Object.entries(openCodeSettings(program, url)).map(([name, value]) => `  "${name}": ${JSON.stringify(value)},`),
  '  "mcp": {',
  '    /* An invented server of the person. */',
  '    "invented": { "type": "local", "command": ["/usr/bin/true"], "enabled": false }',
  '  }',
  '}',
  '',
].join('\n');

/** A settings file with this `mcp` object, in a folder of its own. */
function settingsWith(scratch: Scratch, name: string, mcp: unknown): { readonly folder: string; readonly file: string } {
  const folder = scratch.folder('home', 'config', name);
  const file = join(scratch.folder('home', 'config', name, 'opencode'), 'opencode.json');
  writeFileSync(file, `${JSON.stringify({ $schema: 'https://opencode.ai/config.json', mcp }, null, 2)}\n`);
  return { folder, file };
}

function openCodeSuite(suite: string, program: Program & { name: 'opencode1' | 'opencode2' }, version: string): void {
  const two = program.name === 'opencode2';

  describe.runIf(ACTIVE)(suite, () => {
    let machine: Machine;
    let shops: Shops;
    let runs: Runs;
    let added: readonly EntryOutcome[] = [];
    let refused: readonly EntryOutcome[] = [];
    let versionOutput = '';
    let mixed = '';
    let mixedSignal: NodeJS.Signals | null = null;
    let notes: readonly string[] = [];
    const settings = { before: '', after: '', atRemoval: '', removed: '' };
    const refusal = { before: '', after: '' };

    beforeAll(async () => {
      machine = await newMachine(`${program.name}-server`, 'opencode');
      const { programs, scratch, model, starts, bin, project } = machine;
      const file = programs[program.name];
      const env = scratch.env(OPENCODE_SWITCHES);
      const movedEnv = scratch.env({ ...OPENCODE_SWITCHES, XDG_DATA_HOME: scratch.folder('home', 'moved-data') });
      shops = {
        red: project('red', PROJECT_ID, scratch.home), blue: project('blue', OTHER_ID, scratch.home),
        green: project('green', THIRD_ID, scratch.home), white: project('white', FOURTH_ID, scratch.home),
      };
      const entryFile = join(scratch.folder('home', '.config', 'opencode'), 'opencode.json');
      // The other server has the 1.x form in both lines. That 2.x reads it next to its own provider form is read from
      // its docs.
      writeFileSync(entryFile, personalSettings(program.name, model.url));
      // With this, a 2.x run starts no service that stays. It comes before the look at the settings file.
      if (two) await starts.run(file, ['service', 'set', 'disabled', 'true'], env, scratch.work);
      versionOutput = (await starts.run(file, ['--version'], env, scratch.work)).stdout;

      settings.before = read(entryFile);
      added = addEntry(shops.red, 'opencode', env, bin);
      settings.after = read(entryFile);
      runs = await wakeRuns(machine, program, shops, env, movedEnv);

      // The mixed file: our entry next to servers in the form of 2.x.
      const ours = { type: 'local', command: [process.execPath, bin, 'mcp', '--agent', 'opencode'], enabled: true };
      const both = settingsWith(scratch, 'mixed', { [NAMES.mcpServer]: ours, servers: { second: other } });
      const mixedEnv = scratch.env({ ...OPENCODE_SWITCHES, XDG_CONFIG_HOME: both.folder });
      const list = (over: NodeJS.ProcessEnv, args: readonly string[]) =>
        scratch.run(file, args, { env: over, cwd: shops.red.p.root, timeoutMs: START_LIMIT_MS });
      if (two) await list(mixedEnv, ['service', 'set', 'disabled', 'true']);
      const listed = await list(mixedEnv, ['mcp', 'list']);
      mixedSignal = listed.signal;
      mixed = JSON.stringify({ status: listed.status, stdout: listed.stdout.slice(-600), stderr: listed.stderr.slice(-600) });

      // The refusal, on a machine of its own, so that no row of the entry above is there.
      const refusalHome = scratch.folder('home', 'refusal-home');
      const only = settingsWith(scratch, 'refusal', { servers: { second: other } });
      const refusalEnv = scratch.env({ ...OPENCODE_SWITCHES, HOME: refusalHome, XDG_CONFIG_HOME: only.folder });
      if (two) await starts.run(file, ['service', 'set', 'disabled', 'true'], refusalEnv, scratch.work);
      const black = project('black', FIFTH_ID, refusalHome);
      refusal.before = read(only.file);
      refused = addEntry(black, 'opencode', refusalEnv, bin);
      refusal.after = read(only.file);
      // 1.x can not use the form of 2.x (read from the docs), so its end is printed and not asserted.
      if (two) await starts.run(file, ['mcp', 'list'], refusalEnv, scratch.work);
      else {
        const exit = await list(refusalEnv, ['mcp', 'list']);
        process.stdout.write(`mcp list of ${version} with mcp.servers only: status ${exit.status}\n`);
      }

      settings.atRemoval = read(entryFile);
      notes = leave([shops.red, shops.blue, shops.green, shops.white], 'opencode', env, bin);
      settings.removed = read(entryFile);
    }, limitOf(two ? 11 : 8));

    afterAll(() => machine?.close());

    it('ends each run normally and takes each reply of the model server', () => {
      expectNormalEnds(machine.starts.ended);
      expect(machine.model.waiting()).toBe(0);
    });

    it(VERSION_TEST, () => {
      expect(versionOutput).toContain(version);
    });

    it(ENTRY_TEST, () => {
      expect(added).toEqual([{ agent: 'opencode', kind: 'mcp', state: 'added' }]);
      expect(addedText(settings.before, settings.after)).toContain(`"${NAMES.mcpServer}"`);
      // The fact is only in our store, so it came through our server.
      expect(count(textOf(runs.first[1]), shops.red.fact)).toBeGreaterThan(0);
    });

    runTests(suite, () => ({ shops, runs }));

    it('gets no new entry in a settings file that has mcp.servers', () => {
      expect(refused).toEqual([{ agent: 'opencode', kind: 'mcp', state: 'no-way' }]);
      expect(refusal.after).toBe(refusal.before);
    });

    // Fact to fill in after the first run: what this line does with the mixed file.
    it('prints what `mcp list` does with mcp.archive next to mcp.servers', () => {
      process.stdout.write(`mixed settings file, OpenCode ${version}: ${mixed}\n`);
      expect(mixedSignal).toBeNull();
    });

    // That the program does not write its settings file again is inferred.
    it('takes our entry out at uninstall, and leaves the rest of the settings file as it was', () => {
      expect([settings.atRemoval, settings.removed, notes]).toEqual([settings.after, settings.before, []]);
    });
  });
}

openCodeSuite(ONE_SUITE, { name: 'opencode1', headless: prompt => ['run', '--model', OPENCODE_MODEL, prompt] }, V1);
openCodeSuite(TWO_SUITE, {
  name: 'opencode2', headless: prompt => ['run', '--standalone', '--model', OPENCODE_MODEL, prompt],
}, V2);

/** The lines of `config.yaml` that went and that came. Goose writes one value on each line. */
function lineChange(before: string, after: string): Readonly<Record<'gone' | 'added', readonly string[]>> {
  const gone = before.split('\n').filter(line => line.trim() !== '');
  const added = after.split('\n').filter(line => {
    if (line.trim() === '') return false;
    const at = gone.indexOf(line);
    if (at < 0) return true;
    gone.splice(at, 1);
    return false;
  });
  return { gone, added };
}

describe.runIf(ACTIVE)(GOOSE_SUITE, () => {
  let machine: Machine;
  let shops: Shops;
  let runs: Runs;
  let added: readonly EntryOutcome[] = [];
  let movedAdded: readonly EntryOutcome[] = [];
  let refused: readonly EntryOutcome[] = [];
  let versionOutput = '';
  let entry = '';
  let notes: readonly string[] = [];
  let folders: readonly string[] = [];
  let left: readonly boolean[] = [];
  const config = { before: '', atRemoval: '', removed: '' };
  const refusal = { before: '', after: '', folder: false };

  beforeAll(async () => {
    machine = await newMachine('goose-server', 'goose');
    const { programs, scratch, model, starts, bin, project } = machine;
    const variables = gooseVariables(model.url);
    const env = scratch.env(variables);
    const movedHome = scratch.folder('home', 'moved-home');
    const movedRoot = scratch.folder('home', 'moved-root');
    const movedEnv = scratch.env({ ...variables, HOME: movedHome, GOOSE_PATH_ROOT: movedRoot });
    const refusalHome = scratch.folder('home', 'refusal-home');
    const refusalRoot = scratch.folder('home', 'refusal-root');
    const refusalEnv = scratch.env({ ...variables, HOME: refusalHome, GOOSE_PATH_ROOT: refusalRoot });

    /** A config with no comment, and one run of Goose, which makes its database. */
    const firstRun = async (file: string, over: NodeJS.ProcessEnv): Promise<void> => {
      writeFileSync(file, 'GOOSE_MODE: auto\nINVENTED_SETTING: an invented value\n');
      model.next({ text: 'Invented answer of the setup run.' });
      await starts.run(programs.goose, ['run', '-t', 'Invented setup request.'], over, scratch.work);
    };
    const configFile = join(scratch.folder('home', '.config', 'goose'), 'config.yaml');
    const movedConfig = join(scratch.folder('home', 'moved-root', 'config'), 'config.yaml');
    const refusalConfig = join(scratch.folder('home', 'refusal-root', 'config'), 'config.yaml');

    versionOutput = (await starts.run(programs.goose, ['--version'], env, scratch.work)).stdout;
    await firstRun(configFile, env);
    await firstRun(movedConfig, movedEnv);
    await firstRun(refusalConfig, refusalEnv);

    shops = {
      red: project('red', PROJECT_ID, scratch.home), blue: project('blue', OTHER_ID, scratch.home),
      green: project('green', THIRD_ID, scratch.home), white: project('white', FOURTH_ID, movedHome),
    };
    // That the form in which Goose writes its config passes our check is inferred.
    config.before = read(configFile);
    added = addEntry(shops.red, 'goose', env, bin);
    movedAdded = addEntry(shops.white, 'goose', movedEnv, bin);
    folders = [
      join(scratch.home, '.agents', 'plugins', 'archive'), join(movedRoot, '.agents', 'plugins', 'archive'),
    ];
    const entryFile = join(folders[0] ?? '', '.mcp.json');
    entry = existsSync(entryFile) ? read(entryFile) : '';
    runs = await wakeRuns(machine, { name: 'goose', headless: prompt => ['run', '-t', prompt] }, shops, env, movedEnv);

    // The refusal: the config of the program with a comment of the person.
    writeFileSync(refusalConfig, `# An invented comment of the person.\n${read(refusalConfig)}`);
    const black = project('black', FIFTH_ID, refusalHome);
    refusal.before = read(refusalConfig);
    refused = addEntry(black, 'goose', refusalEnv, bin);
    refusal.after = read(refusalConfig);
    refusal.folder = existsSync(join(refusalRoot, '.agents', 'plugins', 'archive'));

    config.atRemoval = read(configFile);
    notes = [
      ...leave([shops.red, shops.blue, shops.green], 'goose', env, bin),
      ...leave([shops.white], 'goose', movedEnv, bin),
    ];
    config.removed = read(configFile);
    left = folders.map(folder => existsSync(folder));
  }, limitOf(9));

  afterAll(() => machine?.close());

  it('ends each run normally and takes each reply of the model server', () => {
    expectNormalEnds(machine.starts.ended);
    expect(machine.model.waiting()).toBe(0);
  });

  it(VERSION_TEST, () => {
    expect(versionOutput).toContain(GOOSE);
  });

  // That Goose loads the server of a plugin folder, and its form of the tool names, are read from the sources.
  it(GOOSE_ENTRY_TEST, () => {
    const made = [{ agent: 'goose', kind: 'mcp', state: 'added' }];
    expect([added, movedAdded]).toEqual([made, made]);
    const server = (JSON.parse(entry) as { mcpServers: Record<string, { command: string; args: string[] }> })
      .mcpServers[NAMES.mcpServer];
    expect([server?.command, server?.args]).toEqual([process.execPath, [machine.bin, 'mcp', '--agent', 'goose']]);
    expect(count(textOf(runs.first[1]), shops.red.fact)).toBeGreaterThan(0);
    const change = lineChange(config.before, config.atRemoval);
    process.stdout.write(`lines that Goose added to config.yaml: ${JSON.stringify(change.added)}\n`);
    expect(change.gone).toEqual([]);
  });

  runTests(GOOSE_SUITE, () => ({ shops, runs }));

  it('gets no file and no folder of ours next to a config.yaml with a comment', () => {
    expect(refused).toEqual([
      { agent: 'goose', kind: 'mcp', state: 'at-risk', reason: 'comment', note: expect.any(String) },
    ]);
    expect([refusal.folder, refusal.after]).toEqual([false, refusal.before]);
  });

  it('takes our plugin file and folder out at uninstall, and leaves config.yaml as it is', () => {
    expect([left, notes]).toEqual([[false, false], []]);
    expect(config.removed).toBe(config.atRemoval);
  });
});
