import {
  chmodSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAUDE_ONLY, fixedTable as table } from '../../../tests/helpers/agent-table.js';
import { initializedRoot, installedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { installFakeAgents } from '../../../tests/helpers/fake-agent.js';
import type { FakeAgents } from '../../../tests/helpers/fake-agent.js';
import { writeCache } from '../src/agents/cache.js';
import type { CacheEntry, KeptCounts } from '../src/agents/cache.js';
import { coverAllAgents } from '../src/agents/decision.js';
import { coverText, readDecision } from '../src/agents/decision-read.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { AGENT_TABLE } from '../src/agents/table.js';
import type { AgentTable } from '../src/agents/table.js';
import { AGENT_READERS } from '../src/agents/readers.js';
import type { AgentReader } from '../src/agents/readers.js';
import { scanAgents } from '../src/agents/scan.js';
import type { ScanReport } from '../src/agents/scan.js';
import { repairAtStart } from '../src/store/repair.js';
import { DatabaseSync } from 'node:sqlite';
import { HISTORY_FILE, aiderPrompt, aiderSession } from '../../../tests/helpers/agent-aider.js';
import { DATABASE_FORMS, crushList, inventedCrush, inventedDatabase } from '../../../tests/helpers/agent-databases.js';
import type { InventedDatabase } from '../../../tests/helpers/agent-databases.js';
import { linearRunner } from '../../../tests/helpers/agent-session.js';
import { settle } from '../../../tests/helpers/foreign-writer.js';
import { runGit } from '../../../tests/helpers/git.js';
import { logError } from '../src/errlog.js';
import { gitTracked } from '../src/git.js';
import { openForeign } from '../src/sqlite.js';
import { archivePath } from '../src/guards.js';
import { setUpEntries } from '../src/install/agent-entries.js';
import { doctor } from '../src/install/doctor.js';
import type { DoctorOptions } from '../src/install/doctor.js';
import { install } from '../src/install/install.js';
import { joinAgents } from '../src/install/join-agents.js';
import { listProject } from '../src/install/machine-file.js';
import { writeProjectMode } from '../src/install/project-mode.js';
import { withLock } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';
import { appendHeld } from '../src/store/held.js';
import { AGENTS_CACHE_PATH } from '../src/store/paths.js';

// Each call goes to the real function, and its path stays on record.
vi.mock('node:fs', { spy: true });
vi.mock('../src/git.js', { spy: true });
vi.mock('../src/sqlite.js', { spy: true });
const forgetOpened = (): void => { vi.mocked(openSync).mockClear(); vi.mocked(readFileSync).mockClear(); };
/** The paths below `folder` that were opened or read since the last `forgetOpened`. */
const openedBelow = (folder: string): readonly string[] =>
  [...vi.mocked(openSync).mock.calls, ...vi.mocked(readFileSync).mock.calls]
    .map(call => String(call[0])).filter(path => path.startsWith(folder + sep));

let home: string;
let entry: string;
let node: string;
let p: ProjectRef;
let fakes: FakeAgents;
const made: string[] = [];

const scratch = (prefix: string): string => {
  const path = realpathSync(mkdtempSync(join(homedir(), prefix)));
  made.push(path);
  return path;
};

beforeEach(() => {
  home = scratch('agents-home-');
  const bin = scratch('agents-bin-');
  [node, entry] = [join(bin, 'node'), join(bin, 'bin.js')];
  for (const path of [node, entry]) writeFileSync(path, '', { mode: 0o755 });
  fakes = installFakeAgents(['codex', 'pi']);
  const root = initializedRoot(false);
  made.push(root);
  p = unwrap(checkActiveProject(root));
  unwrap(install(p));
});
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

const TABLE = table('codex', 'pi');
const options = (over: Partial<DoctorOptions> = {}): DoctorOptions =>
  ({ probe: () => ok(undefined), env: { HOME: home, PATH: fakes.dir }, node, entry, table: TABLE, ...over });
const report = (over: Partial<DoctorOptions> = {}) => unwrap(doctor(p, options(over)));
const notes = (over: Partial<DoctorOptions> = {}): readonly string[] => report(over).otherAgentsNotes ?? [];
const agent = (key: string, over: Partial<DoctorOptions> = {}) => report(over).otherAgents?.agents.find(one => one.agent === key);

const present = (...folders: string[]): void => {
  for (const folder of folders) mkdirSync(join(home, folder), { recursive: true, mode: 0o755 });
};
const setUp = () => unwrap(setUpEntries(p, {
  env: { HOME: home, PATH: fakes.dir }, source: { node, entry }, table: TABLE, noWait: true,
}));
/** A project that `init` joined: decision, list and entries. */
const join_ = (): void => {
  unwrap(coverAllAgents(p, { table: TABLE }));
  unwrap(listProject(p, home));
  setUp();
};
const decisionFile = (): string => join(p.root, archivePath(NAMES.agentsFile));
const turnOff = (...off: string[]): void => {
  const read = readDecision(p);
  const agents = read.state === 'valid' ? read.decision.agents : {};
  writeFileSync(decisionFile(), JSON.stringify({ v: 1, agents, off }), { mode: 0o600 });
};
const coverOf = (key: string): string => {
  const read = readDecision(p);
  return coverText(read.state === 'valid' ? read.decision.agents[key] : undefined);
};
const counts = (key: string, over: Partial<KeptCounts> = {}): KeptCounts => ({
  cover: coverOf(key), stored: 0, waiting: 0, folderGone: 0, noAnswer: 0, held: 0, overLimit: 0, tooLarge: 0, unknownRows: 0,
  ...over,
});
const AT = '2026-12-29T10:00:00.000Z';
const sessionId = (name: string): SessionId =>
  unwrap(sessionIdFor('reader', 'codex' as Parameters<typeof sessionIdFor>[1], name));
const held = (names: readonly string[]): Map<string, CacheEntry> => new Map(names.map((name, at) => [
  at.toString(16).padStart(32, '0'),
  { kind: 'ours', id: sessionId(name), start: AT, from: [], state: 'held', sig: '', cover: '', pass: '' },
]));
const cache = (kept: Record<string, KeptCounts>, sessions = new Map<string, CacheEntry>()): void => {
  unwrap(writeCache(p, { sessions, folders: [], stamp: AT, counts: kept, listed: new Set(sessions.keys()) }));
};
const older = (count: number, product = 'Codex'): string => count === 1
  ? `1 older ${product} session is not in the archive. To add it, run: archive init`
  : `${count} older ${product} sessions are not in the archive. To add them, run: archive init`;
const heldLine = (name: string): string =>
  `A session is like a forgotten one, so it is not stored. To store it, run: archive add --held ${sessionId(name)}`;
const NOT_LISTED = 'This project is not on the list of this machine, so the other agents do not get its history. Run archive init.';
const snapshot = (...roots: string[]): Record<string, string> => Object.fromEntries(roots.flatMap(root =>
  readdirSync(root, { recursive: true, encoding: 'utf8', withFileTypes: true }).filter(found => !found.isDirectory())
    .map(found => join(found.parentPath, found.name)).map(path => [path, readFileSync(path, 'base64')])));

describe('the older sessions that wait', () => {
  beforeEach(() => {
    present('.codex/sessions', '.pi/agent/sessions');
    join_();
  });

  it.each([1, 3])('gives one line for %d of an active agent', count => {
    cache({ codex: counts('codex', { waiting: count }), pi: counts('pi') });

    expect(notes()).toEqual([older(count)]);
  });

  it('gives one line for each agent that has some', () => {
    cache({ codex: counts('codex', { waiting: 2 }), pi: counts('pi', { waiting: 1 }) });

    expect(notes()).toEqual([older(2), older(1, 'Pi')]);
  });

  it('gives none for an agent that is off', () => {
    cache({ codex: counts('codex', { waiting: 2 }) });
    turnOff('codex');

    expect(notes().filter(line => line.includes('older'))).toEqual([]);
  });
});

describe('the held sessions', () => {
  beforeEach(() => {
    present('.codex/sessions');
    join_();
  });

  it('gives one line for each', () => {
    cache({}, held(['one', 'two']));

    expect(notes()).toEqual([heldLine('one'), heldLine('two')]);
  });

  it('gives at most 10 lines and then the count of the rest', () => {
    const names = Array.from({ length: 13 }, (_, at) => `thread-${at}`);
    cache({}, held(names));

    expect(notes()).toEqual([...names.slice(0, 10).map(heldLine), 'and 3 more']);
    expect(report().otherAgents?.held).toEqual({ ids: names.slice(0, 10).map(sessionId), count: 13 });
  });

  it('gives no line for a session that the person let in', () => {
    cache({}, held(['one', 'two']));
    unwrap(appendHeld(p, [{ v: 1, let_in: sessionId('one') }]));

    expect(notes()).toEqual([heldLine('two')]);
    expect(report().otherAgents?.held).toEqual({ ids: [sessionId('two')], count: 1 });
  });

  it('says that no new session is stored while the held list can not be read', () => {
    writeFileSync(join(p.root, archivePath('held.jsonl')), 'not a line\n', { mode: 0o600 });

    expect(notes()).toEqual(['held.jsonl has a line that can not be read, so no new session of another agent is stored.']);
  });
});

describe('the state of the project', () => {
  beforeEach(() => present('.codex/sessions'));

  it('says that the decision file can not be read', () => {
    join_();
    writeFileSync(decisionFile(), '{', { mode: 0o600 });

    expect(notes()).toEqual(['agents.json can not be read, so the archive stores no session of another agent.']);
  });

  it('says that the project is not on the list of this machine', () => {
    unwrap(coverAllAgents(p, { table: TABLE }));

    expect(notes()).toContain(NOT_LISTED);
  });

  it('keeps only the line of the machine file when that file is not safe to use', () => {
    join_();
    chmodSync(join(home, NAMES.machineDir, NAMES.machineFile), 0o666);

    expect(notes()).toEqual(['The machine file is not safe to use, so no entry of another agent is changed.']);
  });

  it('gives no line about the list while no other agent is active, or all are off', () => {
    expect(notes({ table: CLAUDE_ONLY })).not.toContain(NOT_LISTED);
    unwrap(coverAllAgents(p, { table: TABLE }));
    turnOff('codex', 'pi');

    expect(notes()).not.toContain(NOT_LISTED);
  });

  it('says that the off list does not stop Claude Code', () => {
    join_();
    turnOff('claude-code');

    expect(notes()).toEqual([
      'The entry claude-code in the off list of agents.json does not stop Claude Code. To stop it, run: archive uninstall',
    ]);
  });

  it('gives no field and none of these lines in a managed project', () => {
    join_();
    cache({ codex: counts('codex', { waiting: 2 }) }, held(['one']));
    unwrap(withLock(p, 0, 2_000, () => writeProjectMode(p, true)));
    p = unwrap(checkActiveProject(p.root));

    expect([report().otherAgents, report().otherAgentsNotes]).toEqual([undefined, undefined]);
  });

  it('never opens the cache in a managed project for a session with busy writes in the log', () => {
    join_();
    cache({}, new Map([['0'.repeat(32), {
      kind: 'ours', id: sessionId('one'), start: AT, from: [], state: 'next-wake', sig: '', cover: '', pass: '',
    }]]));
    for (let line = 0; line < 3; line += 1) unwrap(logError(p, { code: 'LOCK_BUSY', sessionId: sessionId('one') }));
    expect(report().waitingNote).toContain(sessionId('one').slice(0, 8));
    unwrap(withLock(p, 0, 2_000, () => writeProjectMode(p, true)));
    p = unwrap(checkActiveProject(p.root));
    forgetOpened();

    expect(report().waitingNote).toBeUndefined();
    expect(openedBelow(join(p.root, NAMES.dataDir)).filter(path => path === join(p.root, AGENTS_CACHE_PATH))).toEqual([]);
  });
});

describe('the field of the other agents', () => {
  it('has one item for each agent of the table but Claude Code, also with none of them active', () => {
    const field = report({ table: CLAUDE_ONLY }).otherAgents;

    expect(field?.agents.map(one => one.agent)).toEqual(AGENT_TABLE.map(row => row.key).filter(key => key !== 'claude-code'));
    expect(field?.agents.filter(one => one.state !== 'not-read')).toEqual([]);
    expect(field).toMatchObject({ lastRead: null, held: { ids: [], count: 0 } });
    expect(field?.agents.find(one => one.agent === 'codex'))
      .toEqual({ agent: 'codex', found: 'not-found', state: 'not-read', class: 2, proof: null });
  });

  it('gives the words and the counts of an active agent, and null with no count', () => {
    present('.codex/sessions', '.pi/agent/sessions');
    join_();
    cache({ codex: counts('codex', { stored: 4, waiting: 1, tooLarge: 2 }) });

    expect(report().otherAgents?.lastRead).toBe(AT);
    expect(agent('codex')).toEqual({
      agent: 'codex', found: 'found', state: 'active', class: 2, proof: null, entry: { mcp: 'ours' },
      stored: 4, waiting: 1, folderGone: 0, noAnswer: 0, overLimit: 0, tooLarge: 2, unknownRows: 0, startedElsewhere: 0,
    });
    expect(agent('pi')).toMatchObject({ stored: null, waiting: null, tooLarge: null, startedElsewhere: null });
  });

  it('gives the proven version of a row that has one', () => {
    const proven = TABLE.map(row => row.key === 'codex' ? { ...row, proof: '1.2.3' } : row);

    expect(agent('codex', { table: proven })?.proof).toBe('1.2.3');
  });

  it('gives off for an agent that is off, with no entry and no count', () => {
    present('.codex/sessions');
    join_();
    turnOff('codex');

    expect(agent('codex')).toEqual({ agent: 'codex', found: 'found', state: 'off', class: 2, proof: null });
  });
});

const missingSettingsLine = (product: string, key: string): string =>
  `${product} has no settings folder, so it gets no entry. ` +
  `Start ${product} once or make the folder ~/.config/${key}. Then run archive init again.`;

describe('a missing settings folder', () => {
  it.each([
    ['opencode', 'OpenCode', 'opencode.db'],
    ['crush', 'Crush', 'projects.json'],
  ])('names the folder of %s only when it finds sessions', (key, product, file) => {
    const env = { HOME: home, PATH: fakes.dir };
    const over = { table: table(key), env };
    const missing = () => notes(over).filter(line => line.startsWith(`${product} has no settings folder`));

    expect(missing()).toEqual([]);
    present(`.local/share/${key}`);
    writeFileSync(join(home, '.local/share', key, file), '{}');

    const joined = joinAgents(p, { ...over, source: { node, entry } });
    const expected = [missingSettingsLine(product, key)];
    expect(joined?.entries.flatMap(item => item.note ?? [])).toEqual(expected);
    expect(missing()).toEqual(expected);
    expect(agent(key, over)).toMatchObject({ found: 'found', entry: { mcp: 'none' } });
  });
});

describe('the word of an entry', () => {
  const piFile = (): string => join(home, '.pi/agent/mcp.json');
  const word = (key: string, over: Partial<DoctorOptions> = {}) => agent(key, over)?.entry?.mcp;

  beforeEach(() => present('.codex/sessions', '.pi/agent/sessions'));

  it('is none with no entry and ours after init, by program and by file', () => {
    expect([word('codex'), word('pi')]).toEqual(['none', 'none']);

    join_();

    expect([word('codex'), word('pi')]).toEqual(['ours', 'ours']);
  });

  it('is changed, then taken-out', () => {
    join_();
    writeFileSync(piFile(), '{"mcpServers":{"archive":{"command":"other"}}}');
    writeFileSync(join(home, '.codex/config.toml'), '[mcp_servers.archive]\ncommand = "other"\nargs = []\n');
    expect([word('codex'), word('pi')]).toEqual(['changed', 'changed']);

    writeFileSync(piFile(), '{"mcpServers":{}}');
    writeFileSync(join(home, '.codex/config.toml'), '');
    expect([word('codex'), word('pi')]).toEqual(['taken-out', 'taken-out']);
  });

  it('is not-ours for an entry that this tool did not write', () => {
    writeFileSync(piFile(), '{"mcpServers":{"archive":{"command":"other"}}}');

    expect(word('pi')).toBe('not-ours');
  });

  it('is program-gone when the program of our entry is not there', () => {
    join_();
    rmSync(node);

    expect([word('codex'), word('pi')]).toEqual(['program-gone', 'program-gone']);
  });

  it('is unknown with no program to ask, a file that can not be read, and no agent folder is none', () => {
    writeFileSync(piFile(), '{');
    expect([word('codex', { env: { HOME: home, PATH: '' } }), word('pi')]).toEqual(['unknown', 'unknown']);

    rmSync(join(home, '.pi'), { recursive: true });
    expect(word('pi')).toBe('none');
  });

  it('starts each program one time for each entry', () => {
    join_();
    const before = fakes.calls().length;

    report();

    expect(fakes.calls().slice(before).map(call => call.argv.slice(0, 2))).toEqual([['mcp', 'get']]);
  });

  it('starts no program and opens no settings file for an agent that is not active', () => {
    join_();
    const before = fakes.calls().length;
    const unreadable = join(home, '.codex/config.toml');
    writeFileSync(unreadable, 'x');
    chmodSync(unreadable, 0o000);
    forgetOpened();

    report({ table: CLAUDE_ONLY });

    // The record holds what the report opens: files of the project, and none of either agent.
    expect(openedBelow(p.root).length).toBeGreaterThan(0);
    expect([...openedBelow(join(home, '.codex')), ...openedBelow(join(home, '.pi'))]).toEqual([]);
    chmodSync(unreadable, 0o600);
    expect(fakes.calls().length).toBe(before);
  });
});

describe('what the report never holds', () => {
  const PRIVATE = 'invented-private-words';

  it('holds no text of a session or of settings, no path of another project, and changes no byte', () => {
    present('.codex/sessions', '.pi/agent/sessions');
    join_();
    writeFileSync(join(home, '.codex/sessions', `rollout-${PRIVATE}.jsonl`), `{"text":"${PRIVATE}"}\n`);
    writeFileSync(join(home, '.pi/agent/mcp.json'), `{"mcpServers":{"archive":{"command":"${PRIVATE}"}}}`);
    const other = initializedRoot(false);
    made.push(other);
    const otherRef = unwrap(checkActiveProject(other));
    unwrap(install(otherRef));
    unwrap(listProject(otherRef, home));
    cache({ codex: counts('codex', { waiting: 1, tooLarge: 1 }) }, new Map<string, CacheEntry>([
      ['a'.repeat(32), { kind: 'large', sig: 'b'.repeat(64), name: `rollout-${PRIVATE}.jsonl.zst` }],
    ]));
    const before = snapshot(home, p.root);

    const text = JSON.stringify(report());

    expect([text.includes(PRIVATE), text.includes(other), text.includes(home), text.includes(p.root)])
      .toEqual([false, false, false, false]);
    expect(snapshot(home, p.root)).toEqual(before);
  });
});

// The agents whose sessions are in a database, with the counts and the faults of a real scan.

describe.each(DATABASE_FORMS)('the report for a %s database', form => {
  const PRIVATE = 'invented-private-words';
  let db: InventedDatabase;
  let clock: number;

  beforeEach(() => {
    db = inventedDatabase(form, scratch('agent-database-'));
    const gooseRoot = db.env['GOOSE_PATH_ROOT'];
    if (gooseRoot !== undefined) {
      mkdirSync(join(gooseRoot, 'config'), { recursive: true, mode: 0o755 });
      writeFileSync(join(gooseRoot, 'config', 'config.yaml'), 'GOOSE_MODE: auto\n');
    }
    const root = installedRoot(true);
    made.push(root);
    p = unwrap(checkActiveProject(root));
    runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
    clock = Date.parse('2026-12-29T12:00:00.000Z');
  });

  const env = (): NodeJS.ProcessEnv => ({ HOME: home, PATH: fakes.dir, ...db.env });
  const only = (): AgentTable => table(db.agent);
  const joined = (): void => {
    unwrap(repairAtStart(p));
    unwrap(coverAllAgents(p, { table: only() }));
    unwrap(listProject(p, home));
  };
  /** Each scan is one hour after the one before. */
  const scan = async (readers?: readonly AgentReader[]): Promise<ScanReport> => {
    clock += 3_600_000;
    return unwrap(await scanAgents(p, {
      env: env(), runner: () => linearRunner, table: only(), now: () => clock,
      ...(readers === undefined ? {} : { readers }),
    }));
  };
  const given = () => report({ env: env(), table: only() });
  const item = () => given().otherAgents?.agents.find(one => one.agent === db.agent);
  /** A project with one stored session of the database. */
  async function scanned(): Promise<string> {
    const native = db.add('ses_1', { folder: p.root, at: AT });
    db.prompt('ses_1', `An invented request of ${PRIVATE}.`);
    joined();
    await scan();
    return unwrap(sessionIdFor('reader', db.agent, native));
  }

  it('gives the counts of the last scan', async () => {
    await scanned();

    expect(item()).toMatchObject({
      state: 'active', found: 'found', stored: 1, waiting: 0, tooLarge: 0, unknownRows: 0, startedElsewhere: 0,
    });
    expect(given().otherAgents?.lastRead).toBe('2026-12-29T13:00:00.000Z');
  });

  it.each<readonly [number, string]>([
    [1, 'session began in another folder and is not stored.'],
    [2, 'sessions began in another folder and are not stored.'],
  ])('counts %d that began in another folder, in the field and in a line', async (count, words) => {
    await scanned();
    const elsewhere = scratch('elsewhere-');
    const added = Array.from({ length: count }, (_, at) => `ses_${at + 2}`);
    for (const session of added) {
      db.add(session, { folder: elsewhere, at: AT });
      db.prompt(session, `An invented request of ${PRIVATE}.`);
    }
    await scan();
    for (const session of added) {
      db.move(session, p.root);
      db.prompt(session, 'An invented request in this project.');
    }

    await scan();

    const product = only().find(row => row.key === db.agent)?.product;
    // OpenCode 2.x names each move, so a session that moved here is stored from the move on.
    const parted = form === 'opencode-2';
    expect(item()).toMatchObject(parted ? { stored: 1 + count, startedElsewhere: 0 } : { stored: 1, startedElsewhere: count });
    expect(given().otherAgentsNotes?.includes(`${count} ${product} ${words}`) === true).toBe(!parted);
  });

  it('names a session that waits after several reads found the database busy', async () => {
    const id = await scanned();
    db.prompt('ses_1', 'A later request.');
    const reader = AGENT_READERS.find(one => one.agent === db.agent) as AgentReader;
    const busy: readonly AgentReader[] = [{ ...reader, source: () => err('LOCK_BUSY') }];

    for (let round = 0; round < 3; round += 1) await scan(busy);

    expect(given().waitingNote).toMatch(new RegExp(
      `^1 session waits, because the store or a file of its agent was busy, .*: ${id.slice(0, 8)}\\. The next capture tries it again\\.$`, 'u',
    ));
  });

  it('gives the code of a database that another program holds, and no text of it', async () => {
    await scanned();
    const other = new DatabaseSync(db.file);
    try {
      other.exec('PRAGMA locking_mode = EXCLUSIVE; CREATE TABLE invented_lock (id)');
      await scan();
    } finally {
      other.close();
    }

    expect(given().errorLog).toMatchObject({ last: { code: 'LOCK_BUSY' } });
    expect(JSON.stringify(given())).not.toContain(PRIVATE);
  });

  it('gives the code of a database that can not be read, and no text of it', async () => {
    await scanned();
    writeFileSync(db.file, `not a database, only an invented line of ${PRIVATE}`);
    settle(db.file);

    await scan();

    expect(given().errorLog).toMatchObject({ last: { code: 'BAD_INPUT' } });
    expect(item()).toMatchObject({ state: 'active', found: 'found' });
    expect(JSON.stringify(given())).not.toContain(PRIVATE);
  });

  it('gives no counts after a list that failed, and gives them after the next good scan', async () => {
    await scanned();
    const reader = AGENT_READERS.find(one => one.agent === db.agent) as AgentReader;

    await scan([{ ...reader, list: () => err('LOCK_BUSY') }]);

    expect(item()).toMatchObject({ state: 'active', stored: null, waiting: null, tooLarge: null, unknownRows: null });
    const entryNote = db.agent === 'goose' ? 'Goose has no search entry. To add it, run: archive init'
      : missingSettingsLine('OpenCode', 'opencode');
    expect(given().otherAgentsNotes).toEqual([entryNote]);
    await scan();
    expect(item()).toMatchObject({ stored: 1, waiting: 0, tooLarge: 0, unknownRows: 0 });
  });
});

/** The lines about the files that an agent keeps in each project. */
const placeLines = (over: Partial<DoctorOptions> = {}): readonly string[] =>
  notes(over).filter(line => /^The archive (?:does not read|reads no)|^and \d+ more$/u.test(line));

describe('the files that an agent keeps in each project', () => {
  const PLACED = table('crush', 'aider');
  const over = { table: PLACED };
  let outside: string;

  beforeEach(() => {
    const root = initializedRoot(true);
    made.push(root);
    runGit(root, ['commit', '--allow-empty', '-m', 'first']);
    p = unwrap(checkActiveProject(root));
    unwrap(install(p));
    outside = scratch('agents-outside-');
  });

  const listCrush = (...data: readonly string[]): void => {
    crushList(join(home, '.local/share/crush'), data.map(data_dir => ({ path: p.root, data_dir })));
  };
  const crushIn = (folder: string): string => {
    inventedCrush(folder);
    return folder;
  };
  const history = (folder: string, words = 'Invented request.'): void =>
    writeFileSync(join(folder, HISTORY_FILE), aiderSession([aiderPrompt(words)]));
  const tracked = (folder: string, name: string): void => void runGit(folder, ['add', '--force', name]);
  const line = (product: string, where: string, why: string): string =>
    `The archive does not read the ${product} sessions ${where}: ${why}.`;

  it('gives one line for each place that is not read, with the reason, and counts them in the field', () => {
    crushIn(join(p.root, '.crush'));
    tracked(p.root, '.crush/crush.db');
    const shared = crushIn(join(p.root, '.shared'));
    const away = crushIn(join(outside, 'data'));
    mkdirSync(join(p.root, '.linked'));
    symlinkSync(join(away, 'crush.db'), join(p.root, '.linked', 'crush.db'));
    const closed = crushIn(join(p.root, '.closed'));
    const other = scratch('agents-other-');
    crushList(join(home, '.local/share/crush'), [
      ...[shared, away, join(p.root, '.linked'), closed].map(data_dir => ({ path: p.root, data_dir })),
      { path: other, data_dir: shared },
    ]);
    history(p.root);
    tracked(p.root, HISTORY_FILE);
    chmodSync(closed, 0o000);

    const given = report(over);
    chmodSync(closed, 0o700);

    expect((given.otherAgentsNotes ?? []).filter(note => note.startsWith('The archive does not read')).toSorted()).toEqual([
      line('Aider', 'in the project folder', 'Git tracks it'),
      line('Crush', 'in .closed of the project folder', 'Git or the disk gave no answer about it'),
      line('Crush', 'in .crush of the project folder', 'Git tracks it'),
      line('Crush', 'in .linked of the project folder', 'it is a link'),
      line('Crush', 'in .shared of the project folder', 'more than one project uses it'),
      line('Crush', 'in a folder outside the project', 'it is not in this project'),
    ]);
    expect(given.otherAgents?.agents.flatMap(one => (one.refused === undefined ? [] : [[one.agent, one.refused]])))
      .toEqual([['crush', 5], ['aider', 1]]);
    const said = JSON.stringify(given);
    expect([p.root, outside, other, home].map(path => said.includes(path))).toEqual([false, false, false, false]);
  });

  it('names a place of a work folder as a path below it', () => {
    const tree = scratch('agents-tree-');
    runGit(p.root, ['worktree', 'add', '--detach', tree]);
    history(tree);
    tracked(tree, HISTORY_FILE);
    crushIn(join(tree, '.crush'));
    tracked(tree, '.crush/crush.db');

    expect(placeLines(over).toSorted()).toEqual([
      line('Aider', 'in a work folder', 'Git tracks it'),
      line('Crush', 'in .crush of a work folder', 'Git tracks it'),
    ]);
  });

  it('gives at most 10 lines for an agent and then the count of the rest', () => {
    listCrush(...Array.from({ length: 12 }, (_, at) => crushIn(join(outside, `data${at}`))));

    expect(placeLines(over)).toEqual([
      ...Array<string>(10).fill(line('Crush', 'in a folder outside the project', 'it is not in this project')), 'and 2 more',
    ]);
    expect(agent('crush', over)?.refused).toBe(12);
  });

  it('says to start Crush for a database that its list does not name for this project', () => {
    crushIn(join(p.root, '.crush'));
    listCrush();

    expect(placeLines(over)).toEqual([line('Crush', 'in .crush of the project folder',
      'the project list of Crush does not name it for this project. Start Crush one time in the project')]);
  });

  it('names the project list of Crush when it can not be used', () => {
    crushIn(join(p.root, '.crush'));
    crushList(join(home, '.local/share/crush'), '{"projects": [');

    expect(placeLines(over)).toEqual([line('Crush', 'in .crush of the project folder',
      'the archive can not use the project list of Crush (projects.json)')]);
  });

  it('gives no line for a file that is read, and no text of a file', () => {
    listCrush(crushIn(join(p.root, '.crush')));
    history(p.root, 'invented-private-words');

    const given = report(over);

    expect(placeLines(over)).toEqual([]);
    expect([agent('crush', over)?.refused, agent('aider', over)?.refused]).toEqual([0, 0]);
    expect(JSON.stringify(given)).not.toContain('invented-private-words');
  });

  const ALONE = { table: table('codex', 'aider') };

  it('says nothing of other agents on a machine where only Aider is active and no work folder has its file', () => {
    expect([notes(ALONE), report(ALONE).otherAgents?.agents.filter(one => one.entry !== undefined)]).toEqual([[], []]);
  });

  it.each<readonly [string, string, () => string]>([
    ['the project folder', 'in the project folder', () => p.root],
    ['a linked work folder', 'in a work folder', () => {
      const tree = scratch('agents-tree-');
      runGit(p.root, ['worktree', 'add', '--detach', tree]);
      return tree;
    }],
  ])('takes Aider as used from a history file in %s, and says nothing of the machine list', (_how, where, folder) => {
    const at = folder();
    history(at);
    tracked(at, HISTORY_FILE);

    expect(notes(ALONE)).toEqual([line('Aider', where, 'Git tracks it')]);
    expect(agent('aider', ALONE)?.refused).toBe(1);
  });

  it('says nothing of a history file of Aider that is off', () => {
    history(p.root);
    tracked(p.root, HISTORY_FILE);
    unwrap(coverAllAgents(p, ALONE));
    turnOff('aider');

    expect([placeLines(ALONE), notes(ALONE).includes(NOT_LISTED), agent('aider', ALONE)?.refused])
      .toEqual([[], false, undefined]);
  });

  it('opens no history file and no database', () => {
    listCrush(crushIn(join(p.root, '.crush')));
    history(p.root);
    forgetOpened();
    vi.mocked(openForeign).mockClear();

    report(over);

    expect(openedBelow(p.root).filter(path => /crush\.db|\.aider\./u.test(path))).toEqual([]);
    expect(vi.mocked(openForeign).mock.calls).toEqual([]);
  });

  it.each<readonly [string, AgentTable, () => void]>([
    ['not active', CLAUDE_ONLY, () => undefined],
    ['off', PLACED, () => { unwrap(coverAllAgents(p, { table: PLACED })); turnOff('crush', 'aider'); }],
  ])('gives no line and asks Git nothing about a file of an agent that is %s', (_name, rows, set) => {
    crushIn(join(p.root, '.crush'));
    tracked(p.root, '.crush/crush.db');
    history(p.root);
    tracked(p.root, HISTORY_FILE);
    set();
    vi.mocked(gitTracked).mockClear();

    expect(placeLines({ table: rows })).toEqual([]);
    const asked = vi.mocked(gitTracked).mock.calls.map(call => call[1]);
    expect(asked.filter(name => name === 'crush.db' || name === HISTORY_FILE)).toEqual([]);
  });
});

describe('a project with no Git', () => {
  const PLACED = table('crush', 'aider');
  const noGit = (product: string): string =>
    `The archive reads no ${product} sessions here, because it can not ask Git if their file belongs to this project.`;

  it('says for each agent on this machine that no session of it is read', () => {
    crushList(join(home, '.local/share/crush'), []);
    writeFileSync(join(p.root, HISTORY_FILE), aiderSession([aiderPrompt('Invented request.')]));
    vi.mocked(gitTracked).mockClear();

    expect(placeLines({ table: PLACED })).toEqual([noGit('Crush'), noGit('Aider')]);
    expect(agent('crush', { table: PLACED })?.refused).toBeUndefined();
    expect(vi.mocked(gitTracked).mock.calls.filter(call => call[1] === HISTORY_FILE)).toEqual([]);
  });

  it('says nothing of an agent that is not here', () => {
    expect(placeLines({ table: PLACED })).toEqual([]);
  });
});

describe('an agent that has no search of the archive', () => {
  const ROWS = table('cline', 'aider');
  const LINE = 'Cline has no search of the archive, because it starts one server for all projects. '
    + 'In the project folder, run: archive recall search <words>';
  const searchLines = (rows: AgentTable = ROWS): readonly string[] =>
    notes({ table: rows }).filter(note => note.includes('has no search of the archive'));

  beforeEach(() => writeFileSync(join(p.root, HISTORY_FILE), aiderSession([aiderPrompt('Invented request.')])));

  it('has one line with the command, and an agent that names no reason has none', () => {
    present('.cline/data/sessions');

    expect(searchLines()).toEqual([LINE]);
  });

  it('has none when it is not on this machine', () => {
    expect(searchLines()).toEqual([]);
  });

  it('has none when it is off, or not active', () => {
    present('.cline/data/sessions');
    unwrap(coverAllAgents(p, { table: ROWS }));
    turnOff('cline');

    expect([searchLines(), searchLines(CLAUDE_ONLY)]).toEqual([[], []]);
  });
});
