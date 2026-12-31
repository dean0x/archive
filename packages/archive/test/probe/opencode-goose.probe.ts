import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ArchiveEvent, ProjectRef, SessionId } from '@internal/contract';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createScratch } from '../../../../tests/helpers/agent-scratch.js';
import type { Scratch } from '../../../../tests/helpers/agent-scratch.js';
import { linearRunner } from '../../../../tests/helpers/agent-session.js';
import { initializedRoot, unwrap } from '../../../../tests/helpers/archive-project.js';
import { startFakeModel } from '../../../../tests/helpers/fake-model.js';
import type { FakeModel, ModelCall } from '../../../../tests/helpers/fake-model.js';
import { silentWays, someFileHolds } from '../../../../tests/helpers/probe-controls.js';
import {
  OPENCODE_MODEL, OPENCODE_SWITCHES, expectNormalEnds, gooseVariables, openCodeSettings, probePrograms, readCall, shellCall,
  startsOf,
} from '../../../../tests/helpers/probe-programs.js';
import type { ProgramName, Programs } from '../../../../tests/helpers/probe-programs.js';
import { inSuite, recordProof, startProof } from '../../../../tests/helpers/probe-results.js';
import type { AgentClaim } from '../../../../tests/helpers/probe-results.js';
import { storedEvents } from '../../../../tests/helpers/session-capture.js';
import { ingestSession } from '../../src/agents/ingest.js';
import { AGENT_READERS, LIST_LIMITS } from '../../src/agents/readers.js';
import type { AgentReader } from '../../src/agents/readers.js';
import { AGENT_TABLE, sessionPlaces } from '../../src/agents/table.js';
import type { AgentRow } from '../../src/agents/table.js';
import { checkActiveProject } from '../../src/project.js';
import { readSideFile } from '../../src/store/agent-file.js';
import { findHeader } from '../../src/store/headers.js';
import { pathsForHeader } from '../../src/store/paths.js';
import { repairAtStart } from '../../src/store/repair.js';
import { readState } from '../../src/store/state.js';

// An opt-in probe of the real OpenCode 1.x, OpenCode 2.x and Goose. It runs only with ARCHIVE_PROOF=1. It installs
// nothing: it takes the programs from the folder that ARCHIVE_PROOF_DIR names. It runs invented sessions against a model
// server on this machine, and reads them with the reader and the ingest of the product. A fact that no run showed yet
// has a comment that says so. All text is invented.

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
const V1 = '1.19.6';
const V2 = '2.7.0';
const GOOSE = '1.64.0';
const ENV_VALUE = 'invented-value-123';
const LATER_ENV_VALUE = 'invented-later-value-789';
const PEM_VALUE = 'invented-pem-value-456';
const ABSENT = 'absent.txt';

const FIRST = 'Invented first request.';
const SECOND = 'Invented second request.';
const FORKED = 'Invented request in the fork.';
const CONTINUED = 'Invented request after the copy.';
const NEW = 'Invented request of the new line.';
const PROMPTS = [FIRST, SECOND, FORKED, CONTINUED, NEW];
const NOTE = 'Invented note before the calls.';
const LATER_NOTE = 'Invented note before the later call.';
const ANSWER_ONE = 'Invented answer one.';
const ANSWER_TWO = 'Invented answer two.';
const FORK_ANSWER = 'Invented fork answer.';
const CONTINUED_ANSWER = 'Invented answer after the copy.';
const NEW_ANSWER = 'Invented answer of the new line.';

const ONE_SUITE = `opencode ${V1}`;
const TWO_SUITE = `opencode ${V2} on the data of 1.x`;
const GOOSE_SUITE = `goose ${GOOSE}`;
const VERSION_TEST = 'runs the version that its results name';
const DATABASE_TEST = 'keeps a database in journal mode wal, with each column that the reader names and an index on each session id';
const GOOSE_DATABASE_TEST = 'keeps a database in journal mode wal, with each column that the reader names';
const FORM_TEST = 'gives the reader no unknown row, each invented text one time and no value of a .env file';
const TYPED_TEST = 'marks each prompt as the docs say for a message that a script sent';
const CHANGE_TEST = 'gives at the next read only the new events of a second message, and keeps the stored ones as they were';
const UNCHANGED_TEST = 'changes no byte of the database with its read';
const FORK_TEST = 'names no source for a fork of 1.x, so the shared text is there two times';
const COPY_TEST = 'gives a session that 2.x copied from 1.x one time, with each of its texts one time';
const GOOSE_FORK_TEST = 'names the source of a fork, which keeps the message ids, and stores the shared text one time';

/** The tests of this file that prove a check of each agent. Their server probe proves the other checks. */
const CLAIMS: readonly AgentClaim[] = [{
  agent: 'opencode', version: V2, signedIn: false,
  checks: {
    form: [ONE_SUITE, TWO_SUITE].flatMap(suite => inSuite(suite, VERSION_TEST, DATABASE_TEST, FORM_TEST, UNCHANGED_TEST)),
    typed: [ONE_SUITE, TWO_SUITE].flatMap(suite => inSuite(suite, TYPED_TEST)),
    change: [...inSuite(ONE_SUITE, CHANGE_TEST, FORK_TEST), ...inSuite(TWO_SUITE, CHANGE_TEST, COPY_TEST)],
  },
}, {
  agent: 'goose', version: GOOSE, signedIn: false,
  checks: {
    form: inSuite(GOOSE_SUITE, VERSION_TEST, GOOSE_DATABASE_TEST, FORM_TEST, UNCHANGED_TEST),
    typed: inSuite(GOOSE_SUITE, TYPED_TEST),
    change: inSuite(GOOSE_SUITE, CHANGE_TEST, GOOSE_FORK_TEST),
  },
}];
startProof(CLAIMS);
afterAll(({}, file) => recordProof(CLAIMS, file));

interface Place {
  readonly agent: 'opencode' | 'goose';
  /** The environment of the program, which also says where its database is. */
  readonly env: NodeJS.ProcessEnv;
}

/** The sessions of the database of an agent, as the table and its reader list them. */
function sessionsIn({ agent, env }: Place) {
  const row = AGENT_TABLE.find(one => one.key === agent) as AgentRow;
  const reader = AGENT_READERS.find(one => one.agent === agent) as AgentReader;
  const places = unwrap(sessionPlaces(row, env)) ?? [];
  return { reader, database: places[0] ?? '', sessions: unwrap(reader.list(places, LIST_LIMITS)).sessions };
}

/** What the store holds of one session after an ingest, and what the reader says of its origin. */
interface Read {
  readonly nativeId: string;
  readonly copyOf: string | null;
  readonly unnamedParent: boolean;
  readonly events: readonly ArchiveEvent[];
  readonly unknown: readonly unknown[];
  /** The mark and the text of each stored prompt. */
  readonly marks: readonly (readonly [mark: string, text: string])[];
}

const roots: string[] = [];
function newProject(): ProjectRef {
  const project = unwrap(checkActiveProject(initializedRoot()));
  unwrap(repairAtStart(project));
  roots.push(project.root);
  return project;
}
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function storedOf(project: ProjectRef, id: SessionId): Pick<Read, 'events' | 'unknown' | 'marks'> {
  const header = findHeader(project, id);
  // A copy with no row of its own gets no session.
  if (!header.ok && header.error.code === 'NOT_FOUND') return { events: [], unknown: [], marks: [] };
  const side = unwrap(readSideFile(project, unwrap(pathsForHeader(unwrap(header)))));
  if (side.state !== 'known') throw new Error(`side file is ${side.state}`);
  const events = storedEvents(project, id);
  const marks = side.side.prompts.map(([seq, , mark]) =>
    [mark, events.find(event => event.seq === seq)?.text ?? ''] as const);
  return { events, unknown: side.side.unknown, marks };
}

/** Each session of the database, the oldest first, taken into the store of a project. */
async function ingestAll(project: ProjectRef, place: Place): Promise<readonly Read[]> {
  const key = Buffer.from(unwrap(readState(project)).hmac_key, 'hex');
  const { reader, sessions } = sessionsIn(place);
  const headed = sessions.map(session => ({ session, head: unwrap(reader.head(session, key)) }))
    .toSorted((a, b) => a.head.startedAt.localeCompare(b.head.startedAt));
  const reads: Read[] = [];
  for (const { session, head } of headed) {
    const source = unwrap(reader.source(session, key));
    const made = unwrap(await ingestSession(project, source, { runner: linearRunner }));
    reads.push({
      nativeId: head.nativeId, copyOf: source.session.copyOf?.nativeId ?? null, unnamedParent: head.unnamedParent === true,
      ...storedOf(project, made.sessionId),
    });
  }
  return reads;
}

/** A read into a new project, and a search in all files of that store. */
async function readFresh(place: Place) {
  const project = newProject();
  const reads = await ingestAll(project, place);
  return { reads, holds: (needle: string) => someFileHolds(project.root, needle) };
}

/** Run a read at its moment between two runs. Each test that asks for it gets its result, or its error. */
async function kept<T>(read: () => Promise<T>): Promise<() => T> {
  try {
    const value = await read();
    return () => value;
  } catch (error) {
    return () => {
      throw error;
    };
  }
}

/** The most chunks that a look at the rows of one session takes. */
const MAX_CHUNKS = 100;

/** The message ids of the rows that the reader gives of one session. */
function rowIds(place: Place, nativeId: string): readonly string[] {
  const { reader, sessions } = sessionsIn(place);
  const key = Buffer.alloc(32);
  const session = sessions.find(one => unwrap(reader.head(one, key)).nativeId === nativeId);
  if (session === undefined) throw new Error('the session is not listed');
  const read = unwrap(unwrap(reader.source(session, key)).open(undefined));
  const ids = new Set<string>();
  for (let chunks = 0; chunks < MAX_CHUNKS; chunks += 1) {
    const chunk = unwrap(read.next());
    for (const row of chunk.rows) if ('nativeId' in row && row.nativeId !== null) ids.add(row.nativeId);
    if (chunk.done) return [...ids].toSorted();
  }
  throw new Error('the session has too many chunks');
}

/** How many events of these sessions hold a text. `opencode run` of 1.x puts quotes around its message. */
const times = (reads: readonly Read[], text: string): number =>
  reads.flatMap(read => read.events).filter(event => event.text.includes(text)).length;
const holding = (reads: readonly Read[], text: string): Read => {
  const found = reads.find(read => times([read], text) > 0);
  if (found === undefined) throw new Error(`no session with ${text}`);
  return found;
};
const marksOf = (reads: readonly Read[]): readonly (readonly string[])[] => reads
  .map(read => read.marks.map(([mark, text]) => `${mark} ${PROMPTS.find(prompt => text.includes(prompt)) ?? text}`))
  .filter(marks => marks.length > 0);

/** The calls of the first run: a key file, a `.env` file, and a file that is not there, so that one call fails. */
const firstCalls = (program: ProgramName, work: string): readonly ModelCall[] => [
  readCall(program, 'call_pem', join(work, 'shop.pem')),
  shellCall(program, 'call_env', 'cat .env'),
  readCall(program, 'call_gone', join(work, ABSENT)),
];

function writeSecrets(scratch: Scratch): void {
  writeFileSync(join(scratch.work, '.env'), `SHOP_TOKEN=${ENV_VALUE}\n`);
  writeFileSync(join(scratch.work, 'shop.pem'), `${PEM_VALUE}\n`);
}

/** The settings of one OpenCode line in a folder of their own, and the environment that names it. */
function openCodeEnv(scratch: Scratch, url: string, program: 'opencode1' | 'opencode2'): NodeJS.ProcessEnv {
  const folder = scratch.folder('home', 'config', program, 'opencode');
  const settings = { $schema: 'https://opencode.ai/config.json', ...openCodeSettings(program, url) };
  writeFileSync(join(folder, 'opencode.json'), `${JSON.stringify(settings, null, 2)}\n`);
  return scratch.env({ ...OPENCODE_SWITCHES, XDG_CONFIG_HOME: join(folder, '..') });
}

/** The files that hold the rows of a database. */
const filesOf = (database: string): readonly string[] => [database, `${database}-wal`];
const bytesOf = (file: string): Buffer => (existsSync(file) ? readFileSync(file) : Buffer.alloc(0));
/** What the program wrote into its database, as one text. */
const written = (database: string): string => filesOf(database).map(file => bytesOf(file).toString('latin1')).join('');
const digests = (database: string): readonly (readonly [number, string])[] => filesOf(database).map(file => {
  const bytes = bytesOf(file);
  return [bytes.length, createHash('sha256').update(bytes).digest('hex')] as const;
});

/** The tables whose rows the reader finds by the id of their session. */
const BY_SESSION = ['message', 'part', 'session_message', 'session_part'];

/** The journal mode, the columns of the reader that are not there, and the tables with no index on the session id. */
function databaseFacts(database: string, tables: readonly string[]) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const names = (sql: string, of: string): string[] => db.prepare(sql).all(of).map(row => String(row['name']));
    const indexed = (table: string): boolean => names('SELECT name FROM pragma_index_list(?)', table)
      .some(index => names('SELECT name FROM pragma_index_info(?) WHERE seqno = 0', index)[0] === 'session_id');
    return {
      journal: db.prepare('PRAGMA journal_mode').get()?.['journal_mode'],
      missing: tables.flatMap(table => {
        const there = new Set(names('SELECT name FROM pragma_table_xinfo(?)', table));
        return (asked.get(table) ?? ['no table of the reader']).filter(column => !there.has(column))
          .map(column => `${table}.${column}`);
      }),
      unindexed: tables.filter(table => BY_SESSION.includes(table) && !indexed(table)),
    };
  } finally {
    db.close();
  }
}

/** The names of the tables that the reader of this agent asks now. */
function tablesOfReader(place: Place): readonly string[] {
  asked.clear();
  sessionsIn(place);
  return [...asked.keys()];
}

/** A read changes nothing while no program is at work. */
async function expectUnchanged(place: Place, scratch: Scratch, programs: Programs): Promise<void> {
  const { database } = sessionsIn(place);
  expect(scratch.leftPrograms(programs.folder)).toEqual([]);
  const before = digests(database);
  const { reads } = await readFresh(place);
  expect(reads.length).toBeGreaterThan(0);
  expect(digests(database)).toEqual(before);
}

/** The events of the second read hold those of the first one as they were, and then only the new message. */
function expectOnlyNew(first: Read, second: Read, added: readonly string[], old: readonly string[]): void {
  expect(first.events.length).toBeGreaterThan(0);
  expect(second.events.slice(0, first.events.length)).toEqual(first.events);
  const text = second.events.slice(first.events.length).map(event => event.text).join('\n');
  expect([...added, ...old].map(part => text.includes(part))).toEqual([...added.map(() => true), ...old.map(() => false)]);
}

/** A failed call is stored with its result, as a call that worked is. */
function expectFailedCall(reads: readonly Read[]): void {
  const events = reads.flatMap(read => read.events);
  const call = events.find(event => event.kind === 'tool_use' && event.text.includes(ABSENT));
  expect(call).toBeDefined();
  expect(events.filter(event => event.kind === 'tool_result' && event.tool_use_id === call?.tool_use_id)).toHaveLength(1);
}

async function stop(scratch: Scratch | undefined, model: FakeModel | undefined, programs: Programs | undefined): Promise<void> {
  scratch?.close();
  await model?.close();
  await new Promise(done => setTimeout(done, 300));
  expect(programs === undefined ? [] : scratch?.leftPrograms(programs.folder) ?? []).toEqual([]);
}

describe.runIf(ACTIVE)(ONE_SUITE, () => {
  let programs: Programs;
  let scratch: Scratch;
  let model: FakeModel;
  let starts: ReturnType<typeof startsOf>;
  let place: Place;
  let version = '';
  let first: () => readonly Read[];
  let second: () => readonly Read[];
  let whole: () => Awaited<ReturnType<typeof readFresh>>;
  let forked: () => readonly Read[];

  beforeAll(async () => {
    programs = probePrograms();
    scratch = createScratch('opencode1-reader');
    model = await startFakeModel();
    starts = startsOf(scratch);
    writeSecrets(scratch);
    place = { agent: 'opencode', env: openCodeEnv(scratch, model.url, 'opencode1') };
    const run = (...args: string[]) => starts.run(programs.opencode1, args, place.env, scratch.work);
    const project = newProject();

    version = (await run('--version')).stdout;
    // A text next to the calls gives a message of two parts.
    model.next({ text: NOTE, calls: firstCalls('opencode1', scratch.work) }, { text: ANSWER_ONE });
    await run('run', '--model', OPENCODE_MODEL, FIRST);
    first = await kept(() => ingestAll(project, place));
    model.next({ text: ANSWER_TWO });
    await run('run', '--continue', '--model', OPENCODE_MODEL, SECOND);
    second = await kept(() => ingestAll(project, place));
    whole = await kept(() => readFresh(place));
    model.next({ text: FORK_ANSWER });
    await run('run', '--continue', '--fork', '--model', OPENCODE_MODEL, FORKED);
    forked = await kept(() => ingestAll(project, place));
  }, 600_000);

  afterAll(() => stop(scratch, model, programs));

  it('ends each run normally and takes each reply of the model server', () => {
    expectNormalEnds(starts.ended);
    expect(model.waiting()).toBe(0);
  });

  it(VERSION_TEST, () => {
    expect(version).toContain(V1);
  });

  // The journal mode and the indexes are inferred: the files that define these tables were not read.
  it(DATABASE_TEST, () => {
    const tables = ['session', 'message', 'part', 'event_sequence'];
    expect(tablesOfReader(place)).toEqual(expect.arrayContaining(tables));
    expect(databaseFacts(sessionsIn(place).database, tables)).toEqual({ journal: 'wal', missing: [], unindexed: [] });
  });

  // The names of the tools and of their fields are read from the sources.
  it(FORM_TEST, () => {
    // The control: the program itself wrote the values into its database, so the check of the store below can fail.
    const raw = written(sessionsIn(place).database);
    expect(silentWays({ 'cat .env': [raw, ENV_VALUE], 'read of shop.pem': [raw, PEM_VALUE] })).toEqual([]);
    const { reads, holds } = whole();
    expect(reads.map(read => read.unknown)).toEqual(reads.map(() => []));
    for (const text of [FIRST, NOTE, ANSWER_ONE, SECOND, ANSWER_TWO]) expect([text, times(reads, text)]).toEqual([text, 1]);
    expectFailedCall(reads);
    expect([holds(FIRST), holds(ENV_VALUE), holds(PEM_VALUE)]).toEqual([true, false, false]);
  });

  // `run` writes its three denials on a new session, and a fork does not copy them. Both are read from the sources.
  it(TYPED_TEST, () => {
    expect(marksOf(forked())).toEqual([
      [`no ${FIRST}`, `no ${SECOND}`],
      [`first ${FIRST}`, `later ${SECOND}`, `later ${FORKED}`],
    ]);
  });

  it(CHANGE_TEST, () => {
    expectOnlyNew(holding(first(), FIRST), holding(second(), FIRST), [SECOND, ANSWER_TWO], [FIRST, ANSWER_ONE]);
  });

  // That a fork of 1.x keeps the old times of the messages and names no source is inferred from the sources.
  it(FORK_TEST, () => {
    const reads = forked();
    const fork = holding(reads, FORKED);
    const source = holding(reads, FIRST);
    expect(reads).toHaveLength(2);
    expect([fork.copyOf, fork.unnamedParent, times([fork], FIRST)]).toEqual([null, true, 1]);
    expect([times(reads, FIRST), times(reads, FORKED), times(reads, FORK_ANSWER)]).toEqual([2, 1, 1]);
    expect(source.events).toEqual(holding(second(), FIRST).events);
  });

  it(UNCHANGED_TEST, () => expectUnchanged(place, scratch, programs));
});

describe.runIf(ACTIVE)(TWO_SUITE, () => {
  let programs: Programs;
  let scratch: Scratch;
  let model: FakeModel;
  let starts: ReturnType<typeof startsOf>;
  let place: Place;
  let versions: readonly string[] = [];
  let first: () => readonly Read[];
  let second: () => readonly Read[];
  let whole: () => Awaited<ReturnType<typeof readFresh>>;

  beforeAll(async () => {
    programs = probePrograms();
    scratch = createScratch('opencode2-reader');
    model = await startFakeModel();
    starts = startsOf(scratch);
    writeSecrets(scratch);
    const one = openCodeEnv(scratch, model.url, 'opencode1');
    place = { agent: 'opencode', env: openCodeEnv(scratch, model.url, 'opencode2') };
    const run = (...args: string[]) => starts.run(programs.opencode2, args, place.env, scratch.work);
    const project = newProject();

    const versionOne = await starts.run(programs.opencode1, ['--version'], one, scratch.work);
    versions = [versionOne.stdout, (await run('--version')).stdout];
    model.next({ text: NOTE, calls: firstCalls('opencode1', scratch.work) }, { text: ANSWER_ONE });
    await starts.run(programs.opencode1, ['run', '--model', OPENCODE_MODEL, FIRST], one, scratch.work);
    first = await kept(() => ingestAll(project, { ...place, env: one }));

    await run('service', 'set', 'disabled', 'true');
    writeFileSync(join(scratch.work, '.env'), `SHOP_TOKEN=${LATER_ENV_VALUE}\n`);
    // The first start of 2.x copies the sessions of 1.x, and `--continue` then takes the copied one.
    model.next({ text: LATER_NOTE, calls: [shellCall('opencode2', 'call_later', 'cat .env')] }, { text: CONTINUED_ANSWER });
    await run('run', '--standalone', '--continue', '--model', OPENCODE_MODEL, CONTINUED);
    second = await kept(() => ingestAll(project, place));
    model.next({ text: NEW_ANSWER });
    await run('run', '--standalone', '--model', OPENCODE_MODEL, NEW);
    whole = await kept(() => readFresh(place));
  }, 600_000);

  afterAll(() => stop(scratch, model, programs));

  it('ends each run normally and takes each reply of the model server', () => {
    expectNormalEnds(starts.ended);
    expect(model.waiting()).toBe(0);
  });

  it(VERSION_TEST, () => {
    expect([versions[0]?.includes(V1), versions[1]?.includes(V2)]).toEqual([true, true]);
  });

  // The journal mode and the indexes are inferred, and so is the column `time_updated` of the table `kv`.
  it(DATABASE_TEST, () => {
    const tables = tablesOfReader(place);
    expect(tables).toEqual(expect.arrayContaining([...BY_SESSION, 'session', 'session_v2', 'kv']));
    expect(databaseFacts(sessionsIn(place).database, tables)).toEqual({ journal: 'wal', missing: [], unindexed: [] });
  });

  // The names of the tools of 2.x and of their fields are read from the sources.
  it(FORM_TEST, () => {
    const raw = written(sessionsIn(place).database);
    expect(silentWays({
      'cat .env of 1.x': [raw, ENV_VALUE], 'read of shop.pem': [raw, PEM_VALUE], 'cat .env of 2.x': [raw, LATER_ENV_VALUE],
    })).toEqual([]);
    const { reads, holds } = whole();
    expect(reads.map(read => read.unknown)).toEqual(reads.map(() => []));
    for (const text of [FIRST, NOTE, ANSWER_ONE, CONTINUED, LATER_NOTE, CONTINUED_ANSWER, NEW, NEW_ANSWER]) {
      expect([text, times(reads, text)]).toEqual([text, 1]);
    }
    expectFailedCall(reads);
    expect([holds(FIRST), holds(ENV_VALUE), holds(PEM_VALUE), holds(LATER_ENV_VALUE)]).toEqual([true, false, false, false]);
  });

  // `run` of 2.x leaves no mark (read from the sources), and the 1.x row of a copied session keeps its denials.
  it(TYPED_TEST, () => {
    expect(marksOf(whole().reads)).toEqual([[`no ${FIRST}`, `no ${CONTINUED}`], [`first ${NEW}`]]);
  });

  // That `run --continue` of 2.x takes the copied session is inferred.
  it(CHANGE_TEST, () => {
    expectOnlyNew(
      holding(first(), FIRST), holding(second(), FIRST), [CONTINUED, CONTINUED_ANSWER], [FIRST, ANSWER_ONE],
    );
  });

  // That the copy keeps the id of the session and of each message is read from the sources.
  it(COPY_TEST, () => {
    const reads = second();
    expect(sessionsIn(place).sessions.map(session => session.moves)).toEqual([true, true]);
    expect(reads.map(read => read.nativeId)).toEqual(first().map(read => read.nativeId));
    for (const text of [FIRST, NOTE, ANSWER_ONE]) expect([text, times(reads, text)]).toEqual([text, 1]);
  });

  it(UNCHANGED_TEST, () => expectUnchanged(place, scratch, programs));
});

describe.runIf(ACTIVE)(GOOSE_SUITE, () => {
  let programs: Programs;
  let scratch: Scratch;
  let model: FakeModel;
  let starts: ReturnType<typeof startsOf>;
  let place: Place;
  let version = '';
  let first: () => readonly Read[];
  let second: () => readonly Read[];
  let whole: () => Awaited<ReturnType<typeof readFresh>>;
  let forked: () => readonly Read[];

  beforeAll(async () => {
    programs = probePrograms();
    scratch = createScratch('goose-reader');
    model = await startFakeModel();
    starts = startsOf(scratch);
    writeSecrets(scratch);
    // Below the scratch home, which each run starts empty.
    const root = scratch.folder('home', 'goose-root');
    writeFileSync(join(scratch.folder('home', 'goose-root', 'config'), 'config.yaml'), 'GOOSE_MODE: auto\n');
    place = { agent: 'goose', env: scratch.env({ ...gooseVariables(model.url), GOOSE_PATH_ROOT: root }) };
    const run = (...args: string[]) => starts.run(programs.goose, args, place.env, scratch.work);
    const project = newProject();

    version = (await run('--version')).stdout;
    model.next({ text: NOTE, calls: firstCalls('goose', scratch.work) }, { text: ANSWER_ONE });
    await run('run', '-n', 'invented', '-t', FIRST);
    first = await kept(() => ingestAll(project, place));
    model.next({ text: ANSWER_TWO });
    await run('run', '-r', '-n', 'invented', '-t', SECOND);
    second = await kept(() => ingestAll(project, place));
    whole = await kept(() => readFresh(place));
    // The reader knows a copy by messages from before the second of its start.
    await new Promise(done => setTimeout(done, 1_500));
    // With its input closed at once, the session ends after the fork. That it ends with 0 is inferred.
    await run('session', '--resume', '--fork', '--name', 'invented');
    forked = await kept(() => ingestAll(project, place));
  }, 600_000);

  afterAll(() => stop(scratch, model, programs));

  it('ends each run normally and takes each reply of the model server', () => {
    expectNormalEnds(starts.ended);
    expect(model.waiting()).toBe(0);
  });

  it(VERSION_TEST, () => {
    expect(version).toContain(GOOSE);
  });

  it(GOOSE_DATABASE_TEST, () => {
    const tables = tablesOfReader(place);
    expect(tables).toEqual(expect.arrayContaining(['sessions', 'messages']));
    expect(databaseFacts(sessionsIn(place).database, tables)).toEqual({ journal: 'wal', missing: [], unindexed: [] });
  });

  // That the shell tool is there with no settings for it, and that a failed command is a failed result, are inferred.
  it(FORM_TEST, () => {
    const raw = written(sessionsIn(place).database);
    expect(silentWays({ 'cat .env': [raw, ENV_VALUE], 'cat shop.pem': [raw, PEM_VALUE] })).toEqual([]);
    const { reads, holds } = whole();
    expect(reads.map(read => read.unknown)).toEqual(reads.map(() => []));
    for (const text of [FIRST, NOTE, ANSWER_ONE, SECOND, ANSWER_TWO]) expect([text, times(reads, text)]).toEqual([text, 1]);
    expectFailedCall(reads);
    expect([holds(FIRST), holds(ENV_VALUE), holds(PEM_VALUE)]).toEqual([true, false, false]);
  });

  // `goose run` leaves no mark (read from the sources), so its prompts count as those of a person, and none as typed.
  it(TYPED_TEST, () => {
    expect(marksOf(forked())).toEqual([[`first ${FIRST}`, `later ${SECOND}`]]);
  });

  it(CHANGE_TEST, () => {
    expectOnlyNew(holding(first(), FIRST), holding(second(), FIRST), [SECOND, ANSWER_TWO], [FIRST, ANSWER_ONE]);
  });

  // That a fork keeps the message ids is read from the sources. No column names its source.
  it(GOOSE_FORK_TEST, () => {
    const reads = forked();
    const source = holding(reads, FIRST);
    const forks = reads.filter(read => read.nativeId !== source.nativeId);
    expect(forks.map(read => [read.copyOf, read.unnamedParent, read.events])).toEqual([[source.nativeId, false, []]]);
    const ids = rowIds(place, source.nativeId);
    expect(ids.length).toBeGreaterThan(0);
    expect(rowIds(place, forks[0]?.nativeId ?? '')).toEqual(ids);
    for (const text of [FIRST, ANSWER_ONE, SECOND, ANSWER_TWO]) expect([text, times(reads, text)]).toEqual([text, 1]);
  });

  it(UNCHANGED_TEST, () => expectUnchanged(place, scratch, programs));
});
