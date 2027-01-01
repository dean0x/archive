// What the probes of our server with a real agent share: a project with one stored session and one active note, how to
// look at the requests of the model and at the store, and the runs and tests that prove how an agent with our entry wakes
// the reader. All text is invented.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { expect, it } from 'vitest';
import { coverAllAgents } from '../../packages/archive/src/agents/decision.js';
import type { AgentRow } from '../../packages/archive/src/agents/table.js';
import { readEvents } from '../../packages/archive/src/api.js';
import { leaveMachine, setUpEntries } from '../../packages/archive/src/install/agent-entries.js';
import type { EntryOutcome } from '../../packages/archive/src/install/agent-entries.js';
import { install } from '../../packages/archive/src/install/install.js';
import { listProject } from '../../packages/archive/src/install/machine-file.js';
import { checkActiveProject } from '../../packages/archive/src/project.js';
import { scanAllHeaders } from '../../packages/archive/src/store/headers.js';
import { repairAtStart } from '../../packages/archive/src/store/repair.js';
import { encodeIndexFile } from '../../packages/curation/src/core/hook-files.js';
import { INSTALL_RECORD_NAME, encodeInstallRecord } from '../../packages/curation/src/core/install.js';
import { CONTEXT_FRAME } from '../../packages/curation/src/core/render.js';
import { writeGuarded } from '../../packages/curation/src/shell/guarded-file.js';
import { archive } from '../../packages/curation/src/shell/ports.js';
import { itemId } from '../../packages/curation/test/fixtures/curation-store.js';
import { activeBin } from './active-bin.js';
import { createScratch } from './agent-scratch.js';
import type { Running, Scratch } from './agent-scratch.js';
import { activeTable } from './agent-server.js';
import { initializedRoot, projectBytes, unwrap } from './archive-project.js';
import { waitFor } from './built-bin.js';
import { SESSION } from './capture-batch.js';
import { startFakeModel } from './fake-model.js';
import type { FakeModel, ModelCall, ModelRequest, Reply } from './fake-model.js';
import { runGit } from './git.js';
import { START_LIMIT_MS, probePrograms, shellCall, startsOf } from './probe-programs.js';
import type { ProgramName, Programs, ToolProgram } from './probe-programs.js';
import { inSuite } from './probe-results.js';
import { captureIndexed } from './recall-fixture.js';

export interface Shop {
  readonly p: ProjectRef;
  /** A text that only the store of this project holds. */
  readonly fact: string;
  readonly note: string;
}

/** A project on the machine list of the scratch home, with one stored session, one active note and the agent joined. */
export function shop(name: string, id: string, home: string, agent: string): Shop {
  const root = initializedRoot(true);
  writeFileSync(join(root, NAMES.dataDir, NAMES.project), projectBytes(id), { mode: 0o600 });
  writeFileSync(join(root, NAMES.gitDir, NAMES.anchor), `${id}\n`, { mode: 0o600 });
  runGit(root, ['commit', '--allow-empty', '-m', 'first']);
  const p = unwrap(checkActiveProject(root));
  // The server serves only a project that is set up.
  unwrap(install(p));
  const fact = `the invented ${name} migration failed`;
  const note = `lesson: Check the ${name} shop before a commit.`;
  unwrap(repairAtStart(p));
  captureIndexed(p, SESSION, [{ text: fact, kind: 'assistant' }], { git_branch: 'main' });
  unwrap(coverAllAgents(p, { table: activeTable(null, [agent]) }));
  unwrap(listProject(p, home));

  // Curation uses the built archive, so its reference comes from that module.
  const own = unwrap(archive.checkActiveProject(root));
  unwrap(archive.writeAnchorSibling(own, INSTALL_RECORD_NAME, encodeInstallRecord({ path: '/a/b', dev: '1', ino: '2' })));
  mkdirSync(join(root, NAMES.dataDir, NAMES.curationDir), { recursive: true, mode: 0o700 });
  const items = [{ id: itemId('note'), title: 'Title', body: 'Body', why: 'Reason' }];
  const bytes = encodeIndexFile({ project: own.projectId, generation: 1, revision: 1, text: `${CONTEXT_FRAME}${note}`, items });
  if (!bytes.ok) throw new Error(bytes.error.code);
  const written = writeGuarded(own, 'index.json', bytes.value, { archive });
  if (!written.ok) throw new Error(written.error.code);
  return { p, fact, note };
}

export const textOf = (request: ModelRequest | undefined): string => JSON.stringify(request?.body ?? {});
/** How many times a request holds a text. */
export const count = (text: string, part: string): number => text.split(JSON.stringify(part).slice(1, -1)).length - 1;
/** The texts of the sessions that another agent wrote into the store. A worker can write at the same time. */
export const stored = (p: ProjectRef): string[] => unwrap(scanAllHeaders(p)).filter(header => header.session_id !== SESSION)
  .flatMap(header => {
    const read = readEvents(p, header.session_id, { limit: 1_000 });
    return read.ok ? read.value.events.map(event => event.text) : [];
  });
export const says = (p: ProjectRef, words: string): boolean => stored(p).some(text => text.includes(words));
export const read = (file: string): string => readFileSync(file, 'utf8');

/** A worker makes a full scan at most one time in 60 seconds, so the last turn of a run can wait that long. */
export const STORED_MS = 90_000;
/** The most time of the runs of one suite: each start has its limit, and there are two waits for the store. */
export const limitOf = (starts: number): number => starts * START_LIMIT_MS + 2 * STORED_MS + 30_000;
export const THIRD_ID = '12345678-1234-4234-8234-123456789fed';
export const FOURTH_ID = '12345678-1234-4234-8234-123456789cba';
export const FIFTH_ID = '12345678-1234-4234-8234-123456789aaa';
const QUERY = 'invented migration';
const RED = 'Invented answer of the first run.';
const GREEN = 'Invented answer with no call.';
const BEFORE = 'Invented answer before the stop.';
const AFTER = 'Invented answer after the stop.';
const MOVED = 'Invented answer of a moved home.';
/** The last answer of each run that has to reach the store of its project. */
const LAST = [['red', RED], ['green', GREEN], ['blue', BEFORE], ['blue', AFTER]] as const;

export const VERSION_TEST = 'runs the version that its results name';
const TWO_TEST = 'gives each of two projects its own store';
const STOP_TEST = 'is stopped in the middle of a reply, and starts again in the same project';
const MOVED_TEST = 'stores a run with a moved home, whose variable the program gives our server';
export const WAY_TEST = 'sends the model the lessons at the start or with the first search, and no text of another project';
const LAST_TESTS = LAST.map(([name, text]) => `stores the last turn of each run in ${name}: ${text}`);

/** The tests of a suite with `runTests` that prove how its agent wakes the reader. `entry` is the test of its entry. */
export const wakeTests = (suite: string, entry: string): readonly string[] =>
  inSuite(suite, VERSION_TEST, entry, TWO_TEST, STOP_TEST, MOVED_TEST, ...LAST_TESTS);

export interface Program<N extends ProgramName> {
  readonly name: N & ToolProgram;
  /** The words of one headless run. */
  readonly headless: (prompt: string) => readonly string[];
}

/** The scratch machine of one suite. */
export interface Machine<N extends ProgramName> {
  readonly programs: Programs<N>;
  readonly scratch: Scratch;
  readonly model: FakeModel;
  readonly starts: ReturnType<typeof startsOf>;
  /** The copy of the built bin in which the agent is active. */
  readonly bin: string;
  /** A new project on the machine list of a home folder. */
  readonly project: (name: string, id: string, home: string) => Shop;
  readonly close: () => Promise<void>;
}

export async function newMachine<N extends ProgramName>(
  label: string, agent: AgentRow['key'], names: readonly N[],
): Promise<Machine<N>> {
  const programs = probePrograms(names);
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

const entryOptions = (agent: AgentRow['key'], env: NodeJS.ProcessEnv, bin: string) =>
  ({ env, source: { node: process.execPath, entry: bin }, table: activeTable(null, [agent]) });

/** Add our entry as `init` does. */
export const addEntry = (at: Shop, agent: AgentRow['key'], env: NodeJS.ProcessEnv, bin: string): readonly EntryOutcome[] =>
  unwrap(setUpEntries(at.p, { ...entryOptions(agent, env, bin), noWait: true, putBack: true }));

/** Take each project off its machine as `uninstall` does. The last one takes the entry with it. */
export const leave = (
  shops: readonly Shop[], agent: AgentRow['key'], env: NodeJS.ProcessEnv, bin: string,
): readonly string[] => shops.flatMap(at => unwrap(leaveMachine(at.p, entryOptions(agent, env, bin))));

export interface Shops {
  readonly red: Shop;
  readonly blue: Shop;
  readonly green: Shop;
  /** The project of the run with a moved home: the worker of a project keeps the variables of its start. */
  readonly white: Shop;
}

export const offered = (request: ModelRequest | undefined): readonly string[] =>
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

export interface Runs {
  /** The requests with tools of the first run in red. */
  readonly first: readonly ModelRequest[];
  /** What the request after the search holds, in red and then in blue. */
  readonly served: readonly (readonly boolean[])[];
  /** The signal that ended the stopped run, and whether the test sent it. */
  readonly stopped: readonly [NodeJS.Signals | null, boolean];
  readonly movedStored: boolean;
}

/**
 * One run with a moved home, one with a search, one with no call, one that is stopped and one after it. The run with a
 * moved home starts in `movedIn`, a folder of the project white.
 */
export async function wakeRuns<N extends ProgramName>(
  { programs, scratch, model, starts }: Machine<N>, program: Program<N>, shops: Shops, env: NodeJS.ProcessEnv,
  movedEnv: NodeJS.ProcessEnv, movedIn: string = shops.white.p.root,
): Promise<Runs> {
  const file: string = programs[program.name];
  const headless = (at: Shop, prompt: string) => starts.run(file, program.headless(prompt), env, at.p.root);
  const { red, blue, green, white } = shops;

  model.next({ text: MOVED });
  await starts.run(file, program.headless('Invented prompt of a moved home.'), movedEnv, movedIn);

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
export function runTests(suite: string, made: () => { readonly shops: Shops; readonly runs: Runs }): void {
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

/** The one text that was put into `before` to give `after`, or undefined when more than that changed. */
export function addedText(before: string, after: string): string | undefined {
  let same = 0;
  while (same < before.length && before[same] === after[same]) same += 1;
  const size = after.length - before.length;
  return size > 0 && after.slice(0, same) + after.slice(same + size) === before ? after.slice(same, same + size) : undefined;
}

/** The lines of a settings file that went and that came, for a program that writes one value on each line. */
export function lineChange(before: string, after: string): Readonly<Record<'gone' | 'added', readonly string[]>> {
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
