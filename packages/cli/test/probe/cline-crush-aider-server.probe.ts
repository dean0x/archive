import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setUpEntries } from '../../../archive/src/install/agent-entries.js';
import type { EntryOutcome } from '../../../archive/src/install/agent-entries.js';
import { checkActiveProject } from '../../../archive/src/project.js';
import { activeBin } from '../../../../tests/helpers/active-bin.js';
import { createScratch } from '../../../../tests/helpers/agent-scratch.js';
import type { Scratch } from '../../../../tests/helpers/agent-scratch.js';
import { activeTable } from '../../../../tests/helpers/agent-server.js';
import { OTHER_ID, PROJECT_ID, unwrap } from '../../../../tests/helpers/archive-project.js';
import { waitFor } from '../../../../tests/helpers/built-bin.js';
import { transcriptPath } from '../../../../tests/helpers/claude-payload.js';
import { startFakeModel } from '../../../../tests/helpers/fake-model.js';
import type { FakeModel } from '../../../../tests/helpers/fake-model.js';
import { initGitRepo, runGit } from '../../../../tests/helpers/git.js';
import { digestsOf } from '../../../../tests/helpers/probe-reads.js';
import {
  CLINE_SWITCHES, CRUSH_SWITCHES, START_LIMIT_MS, aiderArgs, aiderHome, aiderVariables, clineAuth, clineEndCall,
  crushRun, crushSettings, expectNormalEnds, probePrograms, startsOf,
} from '../../../../tests/helpers/probe-programs.js';
import type { Programs } from '../../../../tests/helpers/probe-programs.js';
import { inSuite, recordProof, startProof } from '../../../../tests/helpers/probe-results.js';
import type { AgentClaim } from '../../../../tests/helpers/probe-results.js';
import {
  FOURTH_ID, STORED_MS, THIRD_ID, VERSION_TEST, WAY_TEST, addEntry, addedText, count, leave, limitOf, lineChange,
  newMachine, offered, read, runTests, says, textOf, wakeRuns, wakeTests,
} from '../../../../tests/helpers/probe-shop.js';
import type { Machine, Runs, Shops } from '../../../../tests/helpers/probe-shop.js';

// Opt-in probes of the real Crush, Cline CLI and Aider with the archive. They run only with ARCHIVE_PROOF=1, after
// `npm run build`. They install nothing: they take the programs from the folder that ARCHIVE_PROOF_DIR names, and run
// them in a scratch home against a model server on this machine. The program starts a copy of the built bin in which it
// is active. Crush gets our entry. Cline and Aider get none, so their text comes in with a command of the archive. A
// fact that no run showed yet has a comment that says so. All text is invented.

const ACTIVE = process.env.ARCHIVE_PROOF === '1';
const CRUSH = '1.2.1';

const CRUSH_SUITE = `crush ${CRUSH} with the archive server`;
const NO_ENTRY_SUITE = 'cline 3.0.77 and aider 0.86.2 with no entry of the archive';
const ENDS_TEST = 'ends each run normally and takes each reply of the model server';
const ENTRY_TEST = 'keeps each byte of the settings file outside our entry, and starts our server from it';
const LIST_TEST = 'finds a moved project list by the variable that Crush gives our server';
const SEARCH_TEST = 'answers a search of a headless run with no permission in the settings';

/** The tests of this file that prove a check of Crush. Its reader probe proves the other checks. */
const CLAIMS: readonly AgentClaim[] = [{
  agent: 'crush', version: CRUSH, signedIn: false,
  checks: {
    wake: [...wakeTests(CRUSH_SUITE, ENTRY_TEST), ...inSuite(CRUSH_SUITE, LIST_TEST)],
    wayOut: inSuite(CRUSH_SUITE, WAY_TEST, SEARCH_TEST),
  },
}];
startProof(CLAIMS);
afterAll(({}, file) => recordProof(CLAIMS, file));

describe.runIf(ACTIVE)(CRUSH_SUITE, () => {
  let machine: Machine<'crush'>;
  let shops: Shops;
  let runs: Runs;
  let added: readonly EntryOutcome[] = [];
  let notes: readonly string[] = [];
  let versionOutput = '';
  let movedData = '';
  let movedIn = '';
  const settings = { before: '', after: '', atRemoval: '', removed: '' };
  const script = { before: '', after: '' };

  beforeAll(async () => {
    machine = await newMachine('crush-server', 'crush', ['crush']);
    const { programs, scratch, model, starts, bin, project } = machine;
    const env = scratch.env(CRUSH_SWITCHES);
    movedData = scratch.folder('home', 'moved-data');
    const movedEnv = scratch.env({ ...CRUSH_SWITCHES, CRUSH_GLOBAL_DATA: movedData });
    shops = {
      red: project('red', PROJECT_ID, scratch.home), blue: project('blue', OTHER_ID, scratch.home),
      green: project('green', THIRD_ID, scratch.home), white: project('white', FOURTH_ID, scratch.home),
    };
    // With no `.crush` above it, Crush makes one in the folder of the start, and only its project list names it.
    movedIn = join(shops.white.p.root, 'sub');
    mkdirSync(movedIn);
    const config = scratch.folder('home', '.config', 'crush');
    const entryFile = join(config, 'crush.json');
    const scriptFile = join(config, 'crushrc');
    const personal = {
      ...crushSettings(model.url), mcp: { invented: { type: 'stdio', command: '/usr/bin/true', disabled: true } },
    };
    writeFileSync(entryFile, `${JSON.stringify(personal, null, 2)}\n`);
    writeFileSync(scriptFile, '# An invented comment of the person.\n');
    versionOutput = (await starts.run(programs.crush, ['--version'], env, scratch.work)).stdout;

    settings.before = read(entryFile);
    script.before = read(scriptFile);
    added = addEntry(shops.red, 'crush', env, bin);
    settings.after = read(entryFile);
    runs = await wakeRuns(machine, { name: 'crush', headless: prompt => crushRun(prompt) }, shops, env, movedEnv, movedIn);

    settings.atRemoval = read(entryFile);
    notes = leave([shops.red, shops.blue, shops.green, shops.white], 'crush', env, bin);
    settings.removed = read(entryFile);
    script.after = read(scriptFile);
  }, limitOf(6));

  afterAll(() => machine?.close());

  it(ENDS_TEST, () => {
    expectNormalEnds(machine.starts.ended);
    expect(machine.model.waiting()).toBe(0);
  });

  it(VERSION_TEST, () => {
    expect(versionOutput).toContain(CRUSH);
  });

  it(ENTRY_TEST, () => {
    expect(added).toEqual([{ agent: 'crush', kind: 'mcp', state: 'added' }]);
    expect(addedText(settings.before, settings.after)).toContain(`"${NAMES.mcpServer}"`);
    // The fact is only in our store, so it came through our server.
    expect(count(textOf(runs.first[1]), shops.red.fact)).toBeGreaterThan(0);
  });

  runTests(CRUSH_SUITE, () => ({ shops, runs }));

  // That Crush gives its environment to a server of `crush.json` is inferred.
  it(LIST_TEST, () => {
    const listed = (file: string): readonly string[] => existsSync(file)
      ? (JSON.parse(readFileSync(file, 'utf8')) as { projects: { path: string }[] }).projects.map(one => one.path)
        .filter(path => existsSync(path)).map(path => realpathSync(path))
      : [];
    const usual = join(machine.scratch.home, '.local', 'share', 'crush', 'projects.json');
    expect(listed(join(movedData, 'projects.json'))).toContain(realpathSync(movedIn));
    expect(listed(usual)).not.toContain(realpathSync(movedIn));
    expect(existsSync(join(shops.white.p.root, '.crush'))).toBe(false);
    expect(runs.movedStored).toBe(true);
  });

  // That `crush run` approves each call by itself is read from the sources.
  it(SEARCH_TEST, () => {
    const own = offered(runs.first[0]).filter(name => name.includes(NAMES.mcpServer) && name.endsWith('search'));
    expect(own).toHaveLength(1);
    expect(count(textOf(runs.first[1]), shops.red.fact)).toBeGreaterThan(0);
    expect(JSON.parse(settings.atRemoval)).not.toHaveProperty('permissions');
  });

  it('leaves the script of the settings folder as it was', () => {
    expect([script.before === '', script.after]).toEqual([false, script.before]);
  });

  // That Crush writes nothing of its own into `crush.json` at a start is read from the sources. A line that it added
  // is printed.
  it('keeps each line of the settings file through the runs, and prints each line that Crush added', () => {
    const change = lineChange(settings.after, settings.atRemoval);
    process.stdout.write(`lines that Crush added to crush.json: ${JSON.stringify(change.added)}\n`);
    expect(change.gone).toEqual([]);
  });

  it('takes our entry out at uninstall, and leaves the rest of the settings file', () => {
    const ours = addedText(settings.before, settings.after) ?? '';
    expect(ours).not.toBe('');
    expect([settings.removed, notes]).toEqual([settings.atRemoval.replace(ours, ''), []]);
  });
});

const CLINE_PROMPT = 'Invented zebra request of Cline.';
const AIDER_PROMPT = 'Invented heron request of Aider.';
const LATER_PROMPT = 'Invented request with the Goose file in place.';

/** A server that does no more than to write that it was started, beside itself. */
function markerServer(scratch: Scratch, name: string): { readonly entry: string; readonly started: () => boolean } {
  const folder = scratch.folder('home', 'markers', name);
  const entry = join(folder, 'marker.cjs');
  const mark = join(folder, 'started');
  writeFileSync(entry, "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'started'), 'yes\\n');\n");
  return { entry, started: () => existsSync(mark) };
}

describe.runIf(ACTIVE)(NO_ENTRY_SUITE, () => {
  let programs: Programs<'cline' | 'aider'>;
  let scratch: Scratch;
  let clineModel: FakeModel;
  let aiderModel: FakeModel;
  let starts: ReturnType<typeof startsOf>;
  let project: ProjectRef;
  const digests = { before: '', after: '' };
  let servers: readonly string[] = [];
  let init = { status: null as number | null, output: '' };
  let added: readonly EntryOutcome[] = [];
  const startedBy = { theirs: false, ours: false, control: false };
  let early = '';
  let stored = false;
  const found = { zebra: '', heron: '' };

  beforeAll(async () => {
    programs = probePrograms(['cline', 'aider']);
    scratch = createScratch('cline-aider-server');
    clineModel = await startFakeModel();
    // Aider sends no tools.
    aiderModel = await startFakeModel('Invented side answer.', { toolless: true });
    starts = startsOf(scratch);
    const bin = activeBin(scratch.folder('home', 'bin'), 'cline', 'aider');
    const root = scratch.work;
    initGitRepo(root);
    runGit(root, ['commit', '--allow-empty', '-m', 'first']);
    const clineEnv = scratch.env(CLINE_SWITCHES);
    const aiderEnv = scratch.env(aiderVariables(aiderModel.url));
    const runCline = (prompt: string) => {
      clineModel.next({ text: 'Invented answer of Cline.', calls: [clineEndCall('call_end')] });
      return starts.run(programs.cline, [prompt], clineEnv, root);
    };
    const runAider = (prompt: string) => {
      aiderModel.next({ text: 'Invented answer of Aider.' });
      return starts.run(programs.aider, aiderArgs('--message', prompt), aiderEnv, root);
    };

    await starts.run(programs.cline, clineAuth(clineModel.url), clineEnv, root);
    // The settings file of the person, with one server. The place of the file is read from the sources.
    const theirs = markerServer(scratch, 'theirs');
    const mcpFile = join(scratch.folder('home', '.cline', 'data', 'settings'), 'cline_mcp_settings.json');
    const server = { transport: { type: 'stdio', command: process.execPath, args: [theirs.entry] } };
    writeFileSync(mcpFile, `${JSON.stringify({ mcpServers: { invented: server } }, null, 2)}\n`);
    aiderHome(scratch.home);
    const aiderConfig = join(scratch.home, '.aider.conf.yml');
    writeFileSync(aiderConfig, '# An invented comment of the person.\nmap-tokens: 0\n');
    await runCline(CLINE_PROMPT);
    await runAider(AIDER_PROMPT);

    const files = [
      join(scratch.home, '.cline'), join(scratch.home, '.aider'), aiderConfig,
      join(root, '.aider.chat.history.md'), join(root, '.aider.input.history'),
    ];
    digests.before = JSON.stringify(digestsOf(files));
    const command = (...args: string[]) =>
      scratch.run(process.execPath, [bin, ...args], { env: scratch.env({}), cwd: root, timeoutMs: START_LIMIT_MS });
    const made = await command('init');
    init = { status: made.status, output: `${made.stdout}${made.stderr}`.slice(-800) };
    digests.after = JSON.stringify(digestsOf(files));
    servers = Object.keys((JSON.parse(readFileSync(mcpFile, 'utf8')) as { mcpServers: object }).mcpServers);
    project = unwrap(checkActiveProject(root));
    // Before any command that starts a worker, a search may find nothing of the two sessions.
    early = (await command('recall', 'search', 'zebra')).stdout;

    // Our file for Goose, as the product makes it, with a server of ours that shows each start. A second plugin of an
    // invented name shows whether Cline reads this folder at all. The name and form of its file are read from the sources.
    const ours = markerServer(scratch, 'ours');
    const control = markerServer(scratch, 'control');
    writeFileSync(join(scratch.folder('home', '.config', 'goose'), 'config.yaml'), 'GOOSE_MODE: auto\n');
    // Our entry needs a Goose that ran on this machine: the file of its sessions shows that. Only its place is looked at.
    writeFileSync(join(scratch.folder('home', '.local', 'share', 'goose', 'sessions'), 'sessions.db'), '');
    added = unwrap(setUpEntries(project, {
      env: scratch.env({}), source: { node: process.execPath, entry: ours.entry },
      table: activeTable(null, ['goose']), noWait: true, putBack: true,
    }));
    writeFileSync(join(scratch.folder('home', '.agents', 'plugins', 'invented'), 'mcp.json'),
      `${JSON.stringify({ mcpServers: { control: { command: process.execPath, args: [control.entry] } } })}\n`);
    rmSync(join(scratch.home, 'markers', 'theirs', 'started'), { force: true });
    await runCline(LATER_PROMPT);
    await new Promise(done => setTimeout(done, 2_000));
    Object.assign(startedBy, { theirs: theirs.started(), ours: ours.started(), control: control.started() });

    // A hook of Claude Code is a command of the archive that starts a worker.
    const sessionId = '12345678-1234-4234-8234-1234567890ab';
    const hook = scratch.start(process.execPath, [bin, 'hook', 'SessionStart'], {
      env: scratch.env({ [NAMES.claudeProjectDirEnv]: root }), cwd: root, timeoutMs: START_LIMIT_MS,
    });
    hook.child.stdin?.end(JSON.stringify({
      hook_event_name: 'SessionStart', session_id: sessionId, agent_id: null,
      transcript_path: transcriptPath(sessionId, join(scratch.home, '.claude')),
    }));
    await hook.exit;
    stored = await waitFor(() => says(project, CLINE_PROMPT) && says(project, AIDER_PROMPT), STORED_MS);
    found.zebra = (await command('recall', 'search', 'zebra')).stdout;
    found.heron = (await command('recall', 'search', 'heron')).stdout;
  }, limitOf(10));

  afterAll(async () => {
    scratch?.close();
    await clineModel?.close();
    await aiderModel?.close();
    expect(programs === undefined ? [] : scratch.leftPrograms(programs.folder)).toEqual([]);
  });

  // That Cline goes on after a server that ends at once is inferred.
  it(ENDS_TEST, () => {
    expectNormalEnds(starts.ended);
    expect([clineModel.waiting(), aiderModel.waiting()]).toEqual([0, 0]);
  });

  it('changes no file of Cline or Aider at init, and puts no server of ours into their settings', () => {
    expect(init.status, init.output).toBe(0);
    expect(digests.before).toContain('cline_mcp_settings.json');
    expect(digests.before).toContain('.aider.chat.history.md');
    expect([digests.after, servers]).toEqual([digests.before, ['invented']]);
  });

  // That Cline reads `mcp.json` of a plugin folder and not our `.mcp.json` is read from the sources.
  it('starts no process of ours from Cline with our Goose file in its place', () => {
    expect(added).toEqual([{ agent: 'goose', kind: 'mcp', state: 'added' }]);
    expect(existsSync(join(scratch.home, '.agents', 'plugins', 'archive', '.mcp.json'))).toBe(true);
    // The control: Cline started the server of its own settings in the same run.
    process.stdout.write(`cline started the server of another plugin folder: ${String(startedBy.control)}\n`);
    expect([startedBy.theirs, startedBy.ours]).toEqual([true, false]);
  });

  // `recall search` alone starts no worker (read from the sources of the product), so what it finds first is printed.
  it('brings the new text of Cline and Aider into the store with a command of the archive, where a search finds it', () => {
    process.stdout.write(`a search before a worker ran finds the text of cline: ${String(early.includes('request of Cline'))}\n`);
    expect(stored).toBe(true);
    expect(found.zebra).toContain('request of Cline');
    expect(found.heron).toContain('request of Aider');
  });
});
