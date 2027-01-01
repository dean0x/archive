import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EntryOutcome } from '../../../archive/src/install/agent-entries.js';
import type { Scratch } from '../../../../tests/helpers/agent-scratch.js';
import {
  OPENCODE_GOOSE, OPENCODE_MODEL, OPENCODE_SWITCHES, START_LIMIT_MS, expectNormalEnds, gooseVariables, openCodeSettings,
} from '../../../../tests/helpers/probe-programs.js';
import { inSuite, recordProof, startProof } from '../../../../tests/helpers/probe-results.js';
import type { AgentClaim } from '../../../../tests/helpers/probe-results.js';
import {
  FIFTH_ID, FOURTH_ID, THIRD_ID, VERSION_TEST, WAY_TEST, addEntry, addedText, count, leave, limitOf, lineChange,
  newMachine, read, runTests, textOf, wakeRuns, wakeTests,
} from '../../../../tests/helpers/probe-shop.js';
import type { Machine, Program, Runs, Shops } from '../../../../tests/helpers/probe-shop.js';
import { OTHER_ID, PROJECT_ID } from '../../../../tests/helpers/archive-project.js';

// Opt-in probes of the real OpenCode 1.x, OpenCode 2.x and Goose with our MCP server. They run only with
// ARCHIVE_PROOF=1, after `npm run build`. They install nothing: they take the programs from the folder that
// ARCHIVE_PROOF_DIR names, and run them in a scratch home against a model server on this machine. The program starts a
// copy of the built bin in which it is active. The runs come first, so that they share one wait. A fact that no run
// showed yet has a comment that says so. All text is invented.

const ACTIVE = process.env.ARCHIVE_PROOF === '1';
const V1 = '1.19.6';
const V2 = '2.7.0';
const GOOSE = '1.64.0';

const ONE_SUITE = `opencode ${V1} with the archive server`;
const TWO_SUITE = `opencode ${V2} with the archive server`;
const GOOSE_SUITE = `goose ${GOOSE} with the archive server`;
const ENTRY_TEST = 'keeps each byte of the settings file outside our entry, and starts our server from it';
const GOOSE_ENTRY_TEST = 'gets our plugin file, starts our server from it, and keeps each value of config.yaml';

/** The tests of this file that prove a check of each agent. Their reader probe proves the other checks. */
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

type Made = Machine<(typeof OPENCODE_GOOSE)[number]>;
type OpenCode = 'opencode1' | 'opencode2';

const other = { type: 'local', command: ['/usr/bin/true'] };

/** A settings file of a person for one OpenCode line, with comments and one other server. */
const personalSettings = (program: OpenCode, url: string): string => [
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

function openCodeSuite(suite: string, program: Program<OpenCode>, version: string): void {
  const two = program.name === 'opencode2';

  describe.runIf(ACTIVE)(suite, () => {
    let machine: Made;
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
      machine = await newMachine(`${program.name}-server`, 'opencode', OPENCODE_GOOSE);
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

describe.runIf(ACTIVE)(GOOSE_SUITE, () => {
  let machine: Made;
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
    machine = await newMachine('goose-server', 'goose', OPENCODE_GOOSE);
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
