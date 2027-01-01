import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectRef } from '@internal/contract';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createScratch } from '../../../../tests/helpers/agent-scratch.js';
import type { Running, Scratch } from '../../../../tests/helpers/agent-scratch.js';
import { unwrap } from '../../../../tests/helpers/archive-project.js';
import { waitFor } from '../../../../tests/helpers/built-bin.js';
import { startFakeModel } from '../../../../tests/helpers/fake-model.js';
import type { FakeModel } from '../../../../tests/helpers/fake-model.js';
import { runGit } from '../../../../tests/helpers/git.js';
import { silentWays, someFileHolds } from '../../../../tests/helpers/probe-controls.js';
import {
  CLINE_SWITCHES, CRUSH_SWITCHES, START_LIMIT_MS, aiderArgs, aiderHome, aiderVariables, clineAuth, clineEndCall,
  crushRun, crushSettings, expectNormalEnds, plainScreen, probePrograms, readCall, shellCall, startsOf, terminalRelay,
} from '../../../../tests/helpers/probe-programs.js';
import type { Programs, Started, ToolProgram } from '../../../../tests/helpers/probe-programs.js';
import {
  closeRun, databaseFacts, expectFailedCall, expectOnlyNew, expectUnchanged, holding, ingestAll, kept, marksOf,
  newProject, readFresh, removeProjects, sessionsIn, times, written,
} from '../../../../tests/helpers/probe-reads.js';
import type { Place, Read } from '../../../../tests/helpers/probe-reads.js';
import { NOT_APPLICABLE, inSuite, recordProof, startProof } from '../../../../tests/helpers/probe-results.js';
import type { AgentClaim } from '../../../../tests/helpers/probe-results.js';
import { sessionRanges } from '../../src/agents/aider-history.js';

// An opt-in probe of the real Cline CLI, Crush and Aider. It runs only with ARCHIVE_PROOF=1. It installs nothing: it
// takes the programs from the folder that ARCHIVE_PROOF_DIR names. It runs invented sessions against a model server on
// this machine, each in a git repository that does not track the history of the program, and reads them with the reader
// and the ingest of the product. A fact that no run showed yet has a comment that says so. All text is invented.

/** Each table that a reader asks of a database, with its columns. The reader does not export them, so they are taken here. */
const asked = vi.hoisted(() => new Map<string, readonly string[]>());
vi.mock('../../src/agents/database.js', async importOriginal => {
  const real = await importOriginal<typeof import('../../src/agents/database.js')>();
  return {
    ...real,
    readDatabasePage: (...given: Parameters<typeof real.readDatabasePage>) => {
      for (const set of given[1]) {
        for (const [table, of] of Object.entries(set)) asked.set(table, 'columns' in of ? [...of.columns, ...of.optional] : of);
      }
      return real.readDatabasePage(...given);
    },
  };
});

const ACTIVE = process.env.ARCHIVE_PROOF === '1';
const CRUSH = '1.2.1';
const CLINE = '3.0.77';
const AIDER = '0.86.2';
const ENV_VALUE = 'invented-value-123';
const LOCAL_ENV_VALUE = 'invented-local-value-456';
const ABSENT = 'absent.txt';

const FIRST = 'Invented first request.';
const SECOND = 'Invented second request.';
const TYPED = 'Invented typed request.';
const EDIT_PROMPT = 'Invented request to raise the price.';
const TYPED_ONE = 'Invented request at the keyboard, part one.';
const TYPED_TWO = 'Invented request at the keyboard, part two.';
const CUT_PROMPT = 'Invented request that is cut.';
const AFTER_PROMPT = 'Invented request after the stop.';
const NOTE = 'Invented note before the calls.';
const ANSWER_ONE = 'Invented answer one.';
const ANSWER_TWO = 'Invented answer two.';
const TYPED_ANSWER = 'Invented answer to the typed request.';
const AFTER_ANSWER = 'Invented answer after the stop.';
const COMMIT = 'feat: raise the invented price';
// The model server sends the first half of a text, then waits. So the halves have one length.
const FIRST_HALF = 'Invented first half kept.';
const SECOND_HALF = 'Invented second part cut.';

const CRUSH_SUITE = `crush ${CRUSH}`;
const CLINE_SUITE = `cline ${CLINE}`;
const AIDER_SUITE = `aider ${AIDER}`;
const ENDS_TEST = 'ends each run normally and takes each reply of the model server';
const VERSION_TEST = 'runs the version that its results name';
const DATABASE_TEST = 'keeps a database in journal mode wal, with each column that the reader names and an index on each session id';
const LIST_TEST = 'names the folder of the project in projects.json in the form that the reader takes';
const MANIFEST_TEST = 'keeps each session as a manifest and a document with the places and fields that the reader takes';
const HISTORY_TEST = 'keeps its history in the top folder of the working tree, with the start line that the reader takes';
const FORM_TEST = 'gives the reader no unknown row, each invented text one time and no value of a .env file';
const EDIT_TEST = 'gives the reader no unknown row, each invented text one time, an edit, a commit and no key of the command line';
const CRUSH_TYPED_TEST = 'marks each prompt of a headless run claimed';
const CLINE_TYPED_TEST = 'marks a typed prompt later and the prompt of a headless run no';
const AIDER_TYPED_TEST = 'marks a prompt from the command line no, and one that came as input claimed';
const CHANGE_TEST = 'gives at the next read only the new events of a second message, and keeps the stored ones as they were';
const SECOND_TEST = 'gives at the next read a second session, and keeps the stored events of the first one as they were';
const STOP_TEST = 'keeps each text that the program kept one time, after a stop in the middle of an answer and a new start';
const UNCHANGED_TEST = 'changes no byte and no size of a file of the program with its read';
const BUSY_TEST = 'reads the database while a run is at work, and the run ends normally';

/**
 * The tests of this file that prove a check of each agent. The server probe proves the other checks of Crush. Cline and
 * Aider get no entry and no hook of ours, so those checks do not apply to them.
 */
const CLAIMS: readonly AgentClaim[] = [{
  agent: 'crush', version: CRUSH, signedIn: false,
  checks: {
    form: inSuite(CRUSH_SUITE, VERSION_TEST, DATABASE_TEST, LIST_TEST, FORM_TEST, UNCHANGED_TEST, BUSY_TEST),
    typed: inSuite(CRUSH_SUITE, CRUSH_TYPED_TEST),
    change: inSuite(CRUSH_SUITE, CHANGE_TEST, STOP_TEST),
  },
}, {
  agent: 'cline', version: CLINE, signedIn: false,
  checks: {
    form: inSuite(CLINE_SUITE, VERSION_TEST, MANIFEST_TEST, FORM_TEST, UNCHANGED_TEST),
    typed: inSuite(CLINE_SUITE, CLINE_TYPED_TEST),
    change: inSuite(CLINE_SUITE, SECOND_TEST, STOP_TEST),
    wake: NOT_APPLICABLE, wayOut: NOT_APPLICABLE,
  },
}, {
  agent: 'aider', version: AIDER, signedIn: false,
  checks: {
    form: inSuite(AIDER_SUITE, VERSION_TEST, HISTORY_TEST, EDIT_TEST, UNCHANGED_TEST),
    typed: inSuite(AIDER_SUITE, AIDER_TYPED_TEST),
    change: inSuite(AIDER_SUITE, CHANGE_TEST, STOP_TEST),
    wake: NOT_APPLICABLE, wayOut: NOT_APPLICABLE,
  },
}];
startProof(CLAIMS);
afterAll(({}, file) => recordProof(CLAIMS, file));
afterAll(removeProjects);

type Made = Programs<'cline' | 'crush' | 'aider'>;
const programsOfThisFile = (): Made => probePrograms(['cline', 'crush', 'aider']);
const pause = (ms: number): Promise<void> => new Promise(done => setTimeout(done, ms));
const textOfFile = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '');

/** The two `.env` files that the tool calls read. A program of the person is never asked for one. */
function writeSecrets(root: string): void {
  writeFileSync(join(root, '.env'), `SHOP_TOKEN=${ENV_VALUE}\n`);
  writeFileSync(join(root, '.env.local'), `SHOP_KEY=${LOCAL_ENV_VALUE}\n`);
}

/** The calls of the first run: a file read, a shell command, and a file that is not there, so that one call fails. */
const firstCalls = (program: ToolProgram, root: string) => [
  readCall(program, 'call_local', join(root, '.env.local')),
  shellCall(program, 'call_env', 'cat .env'),
  readCall(program, 'call_gone', join(root, ABSENT)),
];

/**
 * A run that the test kills in the middle of the answer. Returns the signal that ended it, and whether the test sent it.
 * One second is left for the program to keep the half that it got.
 */
async function cutRun(
  scratch: Scratch, model: FakeModel, file: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd: string,
): Promise<readonly [NodeJS.Signals | null, boolean]> {
  let running: Running | undefined;
  let byTest = false;
  model.next({
    text: `${FIRST_HALF}${SECOND_HALF}`,
    midway: async () => {
      await pause(1_000);
      byTest = true;
      running?.kill();
      await running?.exit;
    },
  });
  running = scratch.start(file, args, { env, cwd, timeoutMs: START_LIMIT_MS });
  running.child.stdin?.end();
  const { signal } = await running.exit;
  return [signal, byTest];
}

const counts = (reads: readonly Read[], texts: readonly string[]) => texts.map(text => [text, times(reads, text)]);
const once = (texts: readonly string[]) => texts.map(text => [text, 1]);
/** One time for a text that the program itself kept, and no time for one that it did not keep. */
const asKept = (files: string, texts: readonly string[]) => texts.map(text => [text, files.includes(text) ? 1 : 0]);
const noUnknownRows = (reads: readonly Read[]): void => {
  expect(reads.map(read => read.unknown)).toEqual(reads.map(() => []));
};
const limitOf = (starts: number): number => starts * START_LIMIT_MS + 120_000;

describe.runIf(ACTIVE)(CRUSH_SUITE, () => {
  let programs: Made;
  let scratch: Scratch;
  let model: FakeModel;
  let starts: ReturnType<typeof startsOf>;
  let project: ProjectRef;
  let place: Place;
  let version = '';
  let secondRun: Started;
  let busy: (() => Awaited<ReturnType<typeof readFresh>>) | undefined;
  let first: () => readonly Read[];
  let second: () => readonly Read[];
  let whole: () => Awaited<ReturnType<typeof readFresh>>;
  let cut: readonly [NodeJS.Signals | null, boolean] = [null, false];
  let stopped: () => Awaited<ReturnType<typeof readFresh>>;

  beforeAll(async () => {
    programs = programsOfThisFile();
    scratch = createScratch('crush-reader');
    model = await startFakeModel();
    starts = startsOf(scratch);
    project = newProject(true);
    writeSecrets(project.root);
    // That Crush takes its global settings and its data from the XDG folders is inferred.
    writeFileSync(join(scratch.folder('home', '.config', 'crush'), 'crush.json'),
      `${JSON.stringify(crushSettings(model.url), null, 2)}\n`);
    place = { agent: 'crush', env: scratch.env(CRUSH_SWITCHES), project };
    const run = (args: readonly string[]) => starts.run(programs.crush, args, place.env, project.root);
    const store = newProject();

    version = (await run(['--version'])).stdout;
    model.next({ text: NOTE, calls: firstCalls('crush', project.root) }, { text: ANSWER_ONE });
    await run(crushRun(FIRST));
    first = await kept(() => ingestAll(store, place));
    // The read comes while the answer is on its way. That `--continue` takes the last session is inferred.
    model.next({
      text: ANSWER_TWO,
      midway: async () => {
        busy = await kept(() => readFresh(place));
      },
    });
    secondRun = await run(crushRun(SECOND, '--continue'));
    second = await kept(() => ingestAll(store, place));
    whole = await kept(() => readFresh(place));

    cut = await cutRun(scratch, model, programs.crush, crushRun(CUT_PROMPT, '--continue'), place.env, project.root);
    // The open answer of the stopped run is held until a later row of its session is there.
    model.next({ text: AFTER_ANSWER });
    await run(crushRun(AFTER_PROMPT, '--continue'));
    stopped = await kept(() => readFresh(place));
  }, limitOf(5));

  afterAll(() => closeRun(scratch, model, programs?.folder));

  it(ENDS_TEST, () => {
    expectNormalEnds(starts.ended);
    expect(model.waiting()).toBe(0);
  });

  it(VERSION_TEST, () => {
    expect(version).toContain(CRUSH);
  });

  // That 1.2.1 has the journal mode wal and this index is inferred from the sources.
  it(DATABASE_TEST, () => {
    asked.clear();
    const { database } = sessionsIn(place);
    expect([...asked.keys()]).toEqual(expect.arrayContaining(['sessions', 'messages']));
    expect(databaseFacts(database, asked, ['sessions', 'messages'], ['messages']))
      .toEqual({ journal: 'wal', missing: [], unindexed: [] });
  });

  // That the list holds the full paths is inferred.
  it(LIST_TEST, () => {
    const list = join(scratch.home, '.local', 'share', 'crush', 'projects.json');
    const { projects } = JSON.parse(readFileSync(list, 'utf8')) as { projects: { path: string; data_dir: string }[] };
    const root = realpathSync(project.root);
    expect(projects.map(one => [realpathSync(one.path), realpathSync(one.data_dir)]))
      .toContainEqual([root, join(root, '.crush')]);
  });

  // The names of the tools and of their fields are read from the sources.
  it(FORM_TEST, () => {
    // The control: the program itself wrote the value of the view into its database, so the check of the store below can
    // fail. Crush hides the value in the result of the shell, so its mark shows that the command ran.
    const raw = written(sessionsIn(place).database);
    expect(silentWays({ 'cat .env': [raw, 'SHOP_TOKEN=[REDACTED:secret'], 'view of .env.local': [raw, LOCAL_ENV_VALUE] })).toEqual([]);
    const { reads, holds } = whole();
    noUnknownRows(reads);
    const texts = [FIRST, NOTE, ANSWER_ONE, SECOND, ANSWER_TWO];
    expect(counts(reads, texts)).toEqual(once(texts));
    expectFailedCall(reads, ABSENT);
    expect([holds(FIRST), holds(ENV_VALUE), holds(LOCAL_ENV_VALUE)]).toEqual([true, false, false]);
  });

  it(CRUSH_TYPED_TEST, () => {
    expect(marksOf(whole().reads, [FIRST, SECOND])).toEqual([[`claimed ${FIRST}`, `claimed ${SECOND}`]]);
  });

  it(CHANGE_TEST, () => {
    expectOnlyNew(holding(first(), FIRST), holding(second(), FIRST), [SECOND, ANSWER_TWO], [FIRST, ANSWER_ONE]);
  });

  it(STOP_TEST, () => {
    expect(cut).toEqual(['SIGKILL', true]);
    const { reads } = stopped();
    noUnknownRows(reads);
    const all = [FIRST, NOTE, ANSWER_ONE, SECOND, ANSWER_TWO, CUT_PROMPT, AFTER_PROMPT, AFTER_ANSWER];
    expect(counts(reads, all)).toEqual(once(all));
    expect([written(sessionsIn(place).database).includes(SECOND_HALF), times(reads, SECOND_HALF)]).toEqual([false, 0]);
    // An old state of a row can stay in the bytes of a database, so they do not show what Crush kept of the half.
    process.stdout.write(`half answer of the stopped crush run in the store: ${times(reads, FIRST_HALF)} times\n`);
    expect(times(reads, FIRST_HALF)).toBeLessThanOrEqual(1);
  });

  it(UNCHANGED_TEST, () => expectUnchanged(
    place, [join(project.root, '.crush'), join(scratch.home, '.local', 'share', 'crush', 'projects.json')], scratch,
    programs.folder,
  ));

  it(BUSY_TEST, () => {
    expect([secondRun.status, secondRun.signal]).toEqual([0, null]);
    if (busy === undefined) throw new Error('no read came while the run was at work');
    const { reads } = busy();
    noUnknownRows(reads);
    expect(counts(reads, [FIRST, ANSWER_ONE])).toEqual(once([FIRST, ANSWER_ONE]));
  });
});

describe.runIf(ACTIVE)(CLINE_SUITE, () => {
  let programs: Made;
  let scratch: Scratch;
  let model: FakeModel;
  let starts: ReturnType<typeof startsOf>;
  let project: ProjectRef;
  let place: Place;
  let sessions = '';
  let version = '';
  let answered = false;
  let screenEnd = '';
  let first: () => readonly Read[];
  let second: () => readonly Read[];
  let whole: () => Awaited<ReturnType<typeof readFresh>>;
  let cut: readonly [NodeJS.Signals | null, boolean] = [null, false];
  let stopped: () => Awaited<ReturnType<typeof readFresh>>;

  /** The text of each document of Cline, which holds the messages of a session. */
  const documents = (): string => !existsSync(sessions) ? '' : readdirSync(sessions, { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('.messages.json')).map(name => readFileSync(join(sessions, name), 'utf8')).join('\n');

  /** One turn at the keyboard of Cline, which is the only way to a typed prompt. */
  async function typedTurn(env: NodeJS.ProcessEnv): Promise<void> {
    let screen = '';
    const tui = scratch.start('/usr/bin/expect',
      [terminalRelay(scratch.root), programs.cline, '-i', '--auto-approve', 'false'],
      { env: { ...env, TERM: 'xterm-256color' }, cwd: project.root, timeoutMs: START_LIMIT_MS });
    tui.child.stdout?.on('data', (data: Buffer) => { screen += data.toString(); });
    const keys = async (value: string, ms: number): Promise<void> => {
      tui.child.stdin?.write(value);
      await pause(ms);
    };
    // That the screen is ready after this time, and what it can ask first, is taken from a run of an older version.
    await pause(8_000);
    if (plainScreen(screen).includes('Yes, I trust')) await keys('\r', 6_000);
    if (plainScreen(screen).includes('ClinePass')) await keys('x', 1_500);
    model.next({ text: TYPED_ANSWER });
    await keys(TYPED, 800);
    await keys('\r', 500);
    answered = await waitFor(() => documents().includes(TYPED_ANSWER), 30_000);
    screenEnd = plainScreen(screen.slice(-3_000)).replace(/\s+/gu, ' ').slice(-600);
    tui.kill();
    await tui.exit;
    // Cline runs in the session of its own terminal, so the stop of the relay does not reach it.
    scratch.stopPrograms(programs.folder);
  }

  beforeAll(async () => {
    programs = programsOfThisFile();
    scratch = createScratch('cline-reader');
    model = await startFakeModel();
    starts = startsOf(scratch);
    project = newProject(true);
    writeSecrets(project.root);
    sessions = join(scratch.home, '.cline', 'data', 'sessions');
    place = { agent: 'cline', env: scratch.env(CLINE_SWITCHES) };
    const run = (...args: string[]) => starts.run(programs.cline, args, place.env, project.root);
    const store = newProject();

    version = (await run('--version')).stdout;
    await run(...clineAuth(model.url));
    // A headless run is the yolo mode: it approves each call, and one more tool ends it.
    model.next({ text: NOTE, calls: firstCalls('cline', project.root) },
      { text: ANSWER_ONE, calls: [clineEndCall('call_end_one')] });
    await run(FIRST);
    first = await kept(() => ingestAll(store, place));
    // Cline has no headless run that continues a session, so the second message is a second session.
    model.next({ text: ANSWER_TWO, calls: [clineEndCall('call_end_two')] });
    await run(SECOND);
    second = await kept(() => ingestAll(store, place));
    await typedTurn(place.env);
    whole = await kept(() => readFresh(place));

    cut = await cutRun(scratch, model, programs.cline, [CUT_PROMPT], place.env, project.root);
    model.next({ text: AFTER_ANSWER, calls: [clineEndCall('call_end_after')] });
    await run(AFTER_PROMPT);
    stopped = await kept(() => readFresh(place));
  }, limitOf(7));

  afterAll(() => closeRun(scratch, model, programs?.folder));

  // That a run with the tool `submit_and_exit` ends with no further request is inferred.
  it(ENDS_TEST, () => {
    expectNormalEnds(starts.ended);
    expect(model.waiting()).toBe(0);
  });

  it(VERSION_TEST, () => {
    expect(version).toContain(CLINE);
  });

  // The places and the fields are read from the sources.
  it(MANIFEST_TEST, () => {
    const listed = sessionsIn(place);
    expect(listed.places).toEqual([sessions]);
    const heads = listed.sessions.map(session => unwrap(listed.reader.head(session, Buffer.alloc(32))));
    expect(heads.length).toBeGreaterThanOrEqual(3);
    expect(heads.map(head => realpathSync(head.folder ?? ''))).toEqual(heads.map(() => realpathSync(project.root)));
    for (const { nativeId } of heads) {
      const file = (name: string): unknown => JSON.parse(readFileSync(join(sessions, nativeId, name), 'utf8'));
      expect(file(`${nativeId}.json`)).toMatchObject({
        version: 1, session_id: nativeId, cwd: expect.any(String), started_at: expect.any(String),
        interactive: expect.any(Boolean), metadata: { sessionHistoryOrigin: { version: CLINE } },
      });
      expect(file(`${nativeId}.messages.json`)).toMatchObject({ version: 1, messages: expect.any(Array) });
    }
  });

  it(FORM_TEST, () => {
    // The control: the program itself wrote the values into its files, so the check of the store below can fail.
    expect([someFileHolds(sessions, ENV_VALUE), someFileHolds(sessions, LOCAL_ENV_VALUE)]).toEqual([true, true]);
    const { reads, holds } = whole();
    noUnknownRows(reads);
    const texts = [FIRST, NOTE, ANSWER_ONE, SECOND, ANSWER_TWO];
    expect(counts(reads, texts)).toEqual(once(texts));
    expectFailedCall(reads, ABSENT);
    expect([holds(FIRST), holds(ENV_VALUE), holds(LOCAL_ENV_VALUE)]).toEqual([true, false, false]);
  });

  // The screen of this version was not seen. If the turn gets no answer, the message holds the end of the screen.
  it(CLINE_TYPED_TEST, () => {
    expect(answered, screenEnd).toBe(true);
    expect(marksOf(whole().reads, [FIRST, SECOND, TYPED]))
      .toEqual([[`no ${FIRST}`], [`no ${SECOND}`], [`later ${TYPED}`]]);
  });

  it(SECOND_TEST, () => {
    const before = holding(first(), FIRST);
    expect(before.events.length).toBeGreaterThan(0);
    expect(second()).toHaveLength(2);
    expect(holding(second(), FIRST).events).toEqual(before.events);
    expect([times(second(), FIRST), times(second(), SECOND), times([holding(second(), SECOND)], FIRST)]).toEqual([1, 1, 0]);
  });

  // That Cline writes no document of a session before an answer is whole can not be known before a run.
  it(STOP_TEST, () => {
    expect(cut).toEqual(['SIGKILL', true]);
    const { reads } = stopped();
    noUnknownRows(reads);
    const all = [FIRST, NOTE, ANSWER_ONE, SECOND, ANSWER_TWO, AFTER_PROMPT, AFTER_ANSWER];
    expect(counts(reads, all)).toEqual(once(all));
    const files = documents();
    expect([files.includes(SECOND_HALF), times(reads, SECOND_HALF)]).toEqual([false, 0]);
    expect(counts(reads, [CUT_PROMPT, FIRST_HALF])).toEqual(asKept(files, [CUT_PROMPT, FIRST_HALF]));
  });

  it(UNCHANGED_TEST, () => expectUnchanged(place, [join(scratch.home, '.cline')], scratch, programs.folder));
});

describe.runIf(ACTIVE)(AIDER_SUITE, () => {
  let programs: Made;
  let scratch: Scratch;
  let model: FakeModel;
  let starts: ReturnType<typeof startsOf>;
  let project: ProjectRef;
  let place: Place;
  let history = '';
  let version = '';
  /** An invented key in the form of a real one. Aider writes this option of its command line in clear text. */
  const key = `sk-invented-${randomUUID().replaceAll('-', '')}`;
  let answered: readonly boolean[] = [];
  let edited = '';
  let shape = { starts: 0, below: true };
  let first: () => readonly Read[];
  let second: () => readonly Read[];
  let whole: () => Awaited<ReturnType<typeof readFresh>>;
  let cut: readonly [NodeJS.Signals | null, boolean] = [null, false];
  let stopped: () => Awaited<ReturnType<typeof readFresh>>;

  const words = (...more: string[]): readonly string[] => aiderArgs('--api-key', `invented=${key}`, ...more);

  beforeAll(async () => {
    programs = programsOfThisFile();
    scratch = createScratch('aider-reader');
    // Aider sends no tools, and its question for a commit message takes a queued reply too.
    model = await startFakeModel('Invented side answer.', { toolless: true });
    starts = startsOf(scratch);
    aiderHome(scratch.home);
    project = newProject(true);
    const below = join(project.root, 'sub');
    writeFileSync(join(project.root, 'shop.txt'), 'price: one\n');
    runGit(project.root, ['add', 'shop.txt']);
    runGit(project.root, ['commit', '-m', 'an invented price']);
    history = join(project.root, '.aider.chat.history.md');
    place = { agent: 'aider', env: scratch.env(aiderVariables(model.url)), project };
    const run = (args: readonly string[]) => starts.run(programs.aider, args, place.env, project.root);
    const store = newProject();

    version = (await run(['--version'])).stdout;
    // The form of an edit block is read from the docs of Aider.
    const block = ['shop.txt', '```', '<<<<<<< SEARCH', 'price: one', '=======', 'price: two', '>>>>>>> REPLACE', '```', ''];
    model.next({ text: `${NOTE}\n\n${block.join('\n')}` }, { text: COMMIT });
    await run(words('--message', EDIT_PROMPT, 'shop.txt'));
    edited = textOfFile(join(project.root, 'shop.txt'));

    // The second run starts in a folder below, and reads its messages from its input, as from a keyboard. That Aider
    // takes them from a pipe, and that a line of the token count ends an answer, are inferred.
    mkdirSync(below);
    const typed = starts.start(programs.aider, words(), place.env, below);
    const turn = async (prompt: string, answer: string): Promise<boolean> => {
      model.next({ text: answer });
      typed.child.stdin?.write(`${prompt}\n`);
      return waitFor(() => textOfFile(history).split(`#### ${prompt}`)[1]?.includes('> Tokens:') === true, 30_000);
    };
    const one = await turn(TYPED_ONE, ANSWER_ONE);
    first = await kept(() => ingestAll(store, place));
    const two = await turn(TYPED_TWO, ANSWER_TWO);
    second = await kept(() => ingestAll(store, place));
    answered = [one, two];
    typed.child.stdin?.end();
    await typed.exit;
    whole = await kept(() => readFresh(place));
    shape = {
      starts: sessionRanges(Buffer.from(textOfFile(history))).length,
      below: existsSync(join(below, '.aider.chat.history.md')),
    };

    cut = await cutRun(scratch, model, programs.aider, words('--message', CUT_PROMPT), place.env, project.root);
    model.next({ text: AFTER_ANSWER });
    await run(words('--message', AFTER_PROMPT));
    stopped = await kept(() => readFresh(place));
  }, limitOf(5));

  afterAll(() => closeRun(scratch, model, programs?.folder));

  it(ENDS_TEST, () => {
    expectNormalEnds(starts.ended);
    expect(model.waiting()).toBe(0);
  });

  it(VERSION_TEST, () => {
    expect(version).toContain(AIDER);
  });

  it(HISTORY_TEST, () => {
    expect(shape).toEqual({ starts: 2, below: false });
  });

  it(EDIT_TEST, () => {
    // The controls: Aider made the edit, and it wrote the key into its history.
    expect([edited, textOfFile(history).includes(key)]).toEqual(['price: two\n', true]);
    const { reads, holds } = whole();
    noUnknownRows(reads);
    const texts = [EDIT_PROMPT, NOTE, COMMIT, 'Applied edit to shop.txt', TYPED_ONE, ANSWER_ONE, TYPED_TWO, ANSWER_TWO];
    expect(counts(reads, texts)).toEqual(once(texts));
    expect([holds(EDIT_PROMPT), holds(key)]).toEqual([true, false]);
  });

  it(AIDER_TYPED_TEST, () => {
    expect(marksOf(whole().reads, [EDIT_PROMPT, TYPED_ONE, TYPED_TWO]))
      .toEqual([[`no ${EDIT_PROMPT}`], [`claimed ${TYPED_ONE}`, `claimed ${TYPED_TWO}`]]);
  });

  it(CHANGE_TEST, () => {
    expect(answered).toEqual([true, true]);
    expectOnlyNew(
      holding(first(), TYPED_ONE), holding(second(), TYPED_ONE), [TYPED_TWO, ANSWER_TWO], [TYPED_ONE, ANSWER_ONE],
    );
  });

  it(STOP_TEST, () => {
    expect(cut).toEqual(['SIGKILL', true]);
    const { reads } = stopped();
    noUnknownRows(reads);
    const all = [EDIT_PROMPT, NOTE, TYPED_ONE, ANSWER_ONE, TYPED_TWO, ANSWER_TWO, AFTER_PROMPT, AFTER_ANSWER];
    expect(counts(reads, all)).toEqual(once(all));
    const files = textOfFile(history);
    expect([files.includes(SECOND_HALF), times(reads, SECOND_HALF)]).toEqual([false, 0]);
    expect(counts(reads, [CUT_PROMPT, FIRST_HALF])).toEqual(asKept(files, [CUT_PROMPT, FIRST_HALF]));
  });

  it(UNCHANGED_TEST, () => expectUnchanged(
    place, [history, join(project.root, '.aider.input.history'), join(scratch.home, '.aider')], scratch, programs.folder,
  ));
});
