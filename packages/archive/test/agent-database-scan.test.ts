import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { NAMES, err, ok, parseAgentKey } from '@internal/contract';
import type { ArchiveEvent, ErrorCode, ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DATABASE_FORMS, inventedDatabase } from '../../../tests/helpers/agent-databases.js';
import type { InventedDatabase } from '../../../tests/helpers/agent-databases.js';
import { linearRunner, replied, said } from '../../../tests/helpers/agent-session.js';
import { fixedTable } from '../../../tests/helpers/agent-table.js';
import { installedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { formSource } from '../../../tests/helpers/form-source.js';
import { runGit } from '../../../tests/helpers/git.js';
import { eventsFileText } from '../../../tests/helpers/session-capture.js';
import { readCache } from '../src/agents/cache.js';
import type { CacheEntry } from '../src/agents/cache.js';
import { agentSessionCounts } from '../src/agents/counts.js';
import { coverAllAgents, coverNewAgents } from '../src/agents/decision.js';
import type { FormRow, FormSource } from '../src/agents/form.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { ingestSession } from '../src/agents/ingest.js';
import type { AgentReader } from '../src/agents/readers.js';
import { scanAgents } from '../src/agents/scan.js';
import type { ScanOptions, ScanReport } from '../src/agents/scan.js';
import { clearWake, wakeRaised } from '../src/agents/wake.js';
import type { RootCache } from '../src/capture/source-root.js';
import { forgetSessions } from '../src/forget.js';
import { storePath } from '../src/guards.js';
import { createAgentWork } from '../src/mcp/work.js';
import { checkActiveProject } from '../src/project.js';
import { readSideFile } from '../src/store/agent-file.js';
import { findHeader } from '../src/store/headers.js';
import { AGENTS_CACHE_PATH, pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';

/** The paths of the files that Git was asked about. */
const asked = vi.hoisted(() => [] as string[]);
vi.mock('../src/git.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/git.js')>();
  return {
    ...actual,
    gitTracked: (folder: string, name: string) => {
      asked.push(name);
      return actual.gitTracked(folder, name);
    },
  };
});

const AGENT = unwrap(parseAgentKey('codex'));
const TABLE = fixedTable('codex');
const SINCE = '2026-12-29T08:00:00.000Z';
const AFTER = '2026-12-29T09:00:00.000Z';

/** One invented session of a database that the reader holds in memory. */
interface Invented {
  signal: string;
  rows: readonly FormRow[];
  size: number;
  startedAt: string;
  parent: string | null;
  head: ErrorCode | null;
  source: ErrorCode | null;
  folder: string | null;
}

let p: ProjectRef;
let folder: string;
let file: string;
let clock: number;
let sessions: Map<string, Invented>;
let calls: { head: string[]; source: string[] };

beforeEach(() => {
  p = unwrap(checkActiveProject(installedRoot(true)));
  unwrap(repairAtStart(p));
  runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
  folder = realpathSync(mkdtempSync(join(homedir(), 'database-')));
  file = join(folder, 'invented.db');
  writeFileSync(file, 'one');
  clock = Date.parse('2026-12-29T12:00:00.000Z');
  sessions = new Map();
  calls = { head: [], source: [] };
  asked.length = 0;
  unwrap(coverNewAgents(p, 'hook', { table: TABLE, clock: () => Date.parse(SINCE) }));
});
afterEach(() => {
  rmSync(p.root, { recursive: true, force: true });
  rmSync(folder, { recursive: true, force: true });
});

function add(id: string, over: Partial<Invented> = {}): Invented {
  const made: Invented = {
    signal: '1', rows: [said(`Invented request of ${id}.`)], size: 10, startedAt: AFTER, parent: null, head: null, source: null,
    folder: null, ...over,
  };
  sessions.set(id, made);
  return made;
}

const formOf = (id: string, one: Invented): FormSource => formSource({
  session: {
    agent: AGENT, way: 'reader', nativeId: id, folder: one.folder ?? p.root, startedAt: { at: one.startedAt, exact: true },
    productVersion: null, gitBranch: null, copyOf: null, parent: one.parent,
  },
  reader: '1', always: true, whole: true, files: { main: one.rows },
});

const reader: AgentReader = {
  agent: AGENT,
  version: '1',
  watched: () => [file, `${file}-wal`],
  list: () => ok({
    sessions: [...sessions].map(([id, one]) => ({
      id, files: [{ path: file, name: 'main', place: file, size: one.size, mtimeMs: 1, signal: one.signal }],
    })),
    limited: false,
  }),
  head({ id }) {
    calls.head.push(id);
    const one = sessions.get(id) as Invented;
    return one.head === null
      ? ok({ nativeId: id, folder: one.folder ?? p.root, startedAt: one.startedAt, parents: one.parent === null ? [] : [one.parent] })
      : err(one.head);
  },
  source({ id }) {
    calls.source.push(id);
    const one = sessions.get(id) as Invented;
    return one.source === null ? ok(formOf(id, one)) : err(one.source);
  },
  tooLarge: () => undefined,
};

const run = async (over: Partial<ScanOptions> = {}): Promise<ScanReport> => unwrap(await scanAgents(p, {
  env: { HOME: homedir(), CODEX_HOME: folder }, runner: () => linearRunner, table: TABLE, readers: [reader],
  now: () => (clock += 1_000), ...over,
}));

const idOf = (native: string): SessionId => unwrap(sessionIdFor('reader', AGENT, native));
const stored = (native: string): boolean => findHeader(p, idOf(native)).ok;
const entries = (): readonly CacheEntry[] => [...unwrap(readCache(p)).sessions.values()];
const tries = (): number[] => entries().flatMap(entry => (entry.kind === 'open' ? [entry.tries] : []));
const events = (native: string): ArchiveEvent[] => eventsFileText(p, idOf(native)).split('\n').slice(0, -1)
  .map(line => JSON.parse(line) as ArchiveEvent);
/** The texts of the events that the side file marks as not on the present branch. */
function undone(native: string): string[] {
  const paths = unwrap(pathsForHeader(unwrap(findHeader(p, idOf(native)))));
  const side = unwrap(readSideFile(p, paths));
  if (side.state !== 'known') throw new Error(side.state);
  return events(native).filter(event => side.side.undone.some(([first, last]) => event.seq >= first && event.seq <= last))
    .map(event => event.text);
}

describe('the sessions of one database', () => {
  it('reads again only the session whose change signal changed', async () => {
    add('one');
    const two = add('two');
    await run();
    calls.source.length = 0;
    two.signal = '2';
    two.rows = [...two.rows, replied('Invented answer.')];
    writeFileSync(file, 'two writes');

    await run();

    expect(calls.source).toEqual(['two']);
  });

  it('starts the tries of a session again after a write to the database, and not before', async () => {
    add('one', { head: 'IO_ERROR' });
    await run();
    await run();
    expect(tries()).toEqual([2]);
    writeFileSync(file, 'a write of another session');

    await run();

    expect(tries()).toEqual([1]);
  });

  it('counts the measure of each session against the bytes of a round', async () => {
    add('one');
    add('two');

    const report = await run({ limits: { bytes: 15 } });

    expect([calls.source.length, report.more, report.limits]).toEqual([1, true, ['round']]);
  });

  it('tests a database that is in the project one time in a round', async () => {
    file = join(p.root, 'invented.db');
    writeFileSync(file, 'one');
    add('one');
    add('two');
    add('three');

    await run();

    expect([asked.filter(name => name === basename(file)).length, stored('one'), stored('three')]).toEqual([1, true, true]);
  });
});

describe('a session of a database that could not be read', () => {
  const logged = (): number =>
    readFileSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.errorLog), 'utf8').split('\n').length - 1;

  it.each<readonly ['head' | 'source', string]>([
    ['head', 'its start'], ['source', 'a read of its rows'],
  ])('is tried again after a change of the database, and not before, for a fault of %s: %s', async way => {
    const one = add('one', { [way]: 'BAD_INPUT' });
    await run();
    await run();
    expect([calls[way].length, logged()]).toEqual([1, 1]);

    writeFileSync(file, 'a write of another session');
    await run();
    await run();
    expect([calls[way].length, logged()]).toEqual([2, 1]);

    one[way] = null;
    writeFileSync(`${file}-wal`, 'a write that is only in the log');
    await run();
    expect(stored('one')).toBe(true);
  });

  it('is read again by a look at the known sessions after a change of the database', async () => {
    const one = add('one', { source: 'BAD_INPUT' });
    await run();
    await run({ knownOnly: true });
    expect(calls.source).toEqual(['one']);
    one.source = null;
    writeFileSync(file, 'a write of another session');

    await run({ knownOnly: true });

    expect([calls.source, stored('one')]).toEqual([['one', 'one'], true]);
  });
});

describe.each(DATABASE_FORMS)('a session of a %s database that moves to another folder', form => {
  let db: InventedDatabase;
  let elsewhere: string;
  // OpenCode 2.x names each move, so each project stores the rows of its own time.
  const parted = form === 'opencode-2';
  /** The stored texts after a session that began here got one more prompt while it was elsewhere. */
  const afterAway = parted ? ['First here.'] : ['First here.', 'Said elsewhere.'];

  beforeEach(() => {
    db = inventedDatabase(form, folder);
    elsewhere = realpathSync(mkdtempSync(join(homedir(), 'elsewhere-')));
    unwrap(coverAllAgents(p, { table: fixedTable(db.agent), clock: () => Date.parse(SINCE) }));
  });
  afterEach(() => {
    rmSync(elsewhere, { recursive: true, force: true });
  });

  const scan = async (over: Partial<ScanOptions> = {}): Promise<ScanReport> => unwrap(await scanAgents(p, {
    env: { HOME: homedir(), ...db.env }, runner: () => linearRunner, table: fixedTable(db.agent),
    now: () => (clock += 1_000), ...over,
  }));
  const sessionOf = (native: string): SessionId => unwrap(sessionIdFor('reader', db.agent, native));
  const isStored = (native: string): boolean => findHeader(p, sessionOf(native)).ok;
  const texts = (native: string): string[] => eventsFileText(p, sessionOf(native)).split('\n').slice(0, -1)
    .map(line => (JSON.parse(line) as ArchiveEvent).text);
  const kinds = (): string[] => entries().map(entry => (entry.kind === 'ours' ? entry.state : entry.kind)).toSorted();
  const elsewhereCount = (report: ScanReport): number | undefined => report.agents[db.agent]?.startedElsewhere;
  const dropCache = (): void => rmSync(storePath(p, AGENTS_CACHE_PATH));
  /** A session that began in the project, with one prompt, after one scan. */
  async function begun(): Promise<string> {
    const native = db.add('ses_1', { folder: p.root, at: AFTER });
    db.prompt('ses_1', 'First here.');
    await scan();
    return native;
  }

  it('stays in its first project after a move, with the new rows that are of it', async () => {
    const native = await begun();
    db.move('ses_1', elsewhere);
    db.prompt('ses_1', 'Said elsewhere.');

    const report = await scan();

    expect([texts(native), kinds(), elsewhereCount(report)]).toEqual([afterAway, ['done'], undefined]);
  });

  it('goes on after a visit to another folder, with each row one time', async () => {
    const native = await begun();
    db.move('ses_1', elsewhere);
    await scan();
    db.move('ses_1', p.root);
    db.prompt('ses_1', 'Again here.');

    await scan();

    expect(texts(native)).toEqual(['First here.', 'Again here.']);
  });

  it('goes on in its first project after a new cache while it is away', async () => {
    const native = await begun();
    db.move('ses_1', elsewhere);
    db.prompt('ses_1', 'Said elsewhere.');
    dropCache();

    await scan();

    expect([texts(native), kinds()]).toEqual([afterAway, ['done']]);
  });

  it('stays forgotten after a move and a new cache, and is not counted', async () => {
    const native = await begun();
    unwrap(forgetSessions(p, [sessionOf(native)]));
    db.move('ses_1', elsewhere);
    db.prompt('ses_1', 'Said elsewhere.');
    dropCache();
    await scan();
    db.move('ses_1', p.root);

    const report = await scan();

    expect([isStored(native), elsewhereCount(report)]).toEqual([false, undefined]);
  });

  it.each(['an old cache', 'a new cache'])(
    'does not mark a stored session as one of another project while its stored file can not be read, with %s',
    async cache => {
      const native = await begun();
      const header = unwrap(pathsForHeader(unwrap(findHeader(p, sessionOf(native))))).header;
      const path = storePath(p, header);
      const good = readFileSync(path);
      writeFileSync(path, 'no header of a session');
      db.move('ses_1', elsewhere);
      db.prompt('ses_1', 'Said elsewhere.');
      if (cache === 'a new cache') dropCache();
      await scan();
      const damaged = kinds();
      writeFileSync(path, good);
      writeFileSync(`${db.file}-wal`, '');

      await scan();

      expect([damaged.includes('other'), texts(native)]).toEqual([false, afterAway]);
    });

  it('follows its present folder while it is not stored', async () => {
    const older = db.add('ses_1', { folder: p.root, at: AFTER });
    db.prompt('ses_1', 'Older.');
    db.add('ses_2', { folder: p.root, at: '2026-12-29T10:00:00.000Z' });
    db.prompt('ses_2', 'Newer.');
    await scan({ limits: { files: 1 } });
    db.move('ses_1', elsewhere);

    await scan();

    expect([isStored(older), kinds()]).toEqual([false, ['done', 'other']]);
  });

  it.runIf(parted)('is stored from the move on when it began in another folder, and is not counted', async () => {
    const native = db.add('ses_1', { folder: elsewhere, at: AFTER });
    db.prompt('ses_1', 'Hello.');
    await scan();
    db.move('ses_1', p.root);
    db.prompt('ses_1', 'Work in this project.');

    const report = await scan();

    expect([texts(native), kinds(), elsewhereCount(report)]).toEqual([['Work in this project.'], ['done'], undefined]);
  });

  it.skipIf(parted)('is not stored when it began in another folder, and is counted', async () => {
    const native = db.add('ses_1', { folder: elsewhere, at: AFTER });
    db.prompt('ses_1', 'Hello.');
    const first = await scan();
    db.move('ses_1', p.root);
    db.prompt('ses_1', 'Work in this project.');

    const second = await scan();

    expect([isStored(native), kinds(), elsewhereCount(first), elsewhereCount(second)])
      .toEqual([false, ['other'], undefined, 1]);
    expect(unwrap(agentSessionCounts(p))[db.agent]?.startedElsewhere).toBe(1);
  });

  it.skipIf(parted)('counts a session that is now below the project, and asks about no folder of another project', async () => {
    db.add('ses_1', { folder: elsewhere, at: AFTER });
    db.prompt('ses_1', 'Stays away.');
    db.add('ses_2', { folder: elsewhere, at: AFTER });
    db.prompt('ses_2', 'Comes here.');
    await scan();
    mkdirSync(join(p.root, 'below'));
    db.move('ses_2', join(p.root, 'below'));
    const roots: RootCache = new Map();

    const report = await scan({ roots });

    expect([elsewhereCount(report), roots.has(elsewhere), roots.size > 0]).toEqual([1, false, true]);
  });
});

describe('a look at a parent that fails for a short time', () => {
  it.each(['LOCK_BUSY', 'IO_ERROR', 'CONCURRENT_CHANGE'] as const)('decides the child again after %s', async code => {
    add('child', { parent: 'parent', startedAt: AFTER });
    const parent = add('parent', { head: code, startedAt: AFTER });
    await run();
    expect(entries().filter(entry => entry.kind === 'ours')).toEqual([]);
    parent.head = null;

    await run();

    expect([stored('parent'), stored('child')]).toEqual([true, true]);
  });

  it('keeps a child of a parent that is not listed as waiting', async () => {
    add('child', { parent: 'gone' });

    await run();

    expect(entries().map(entry => (entry.kind === 'ours' ? entry.state : entry.kind))).toEqual(['waiting']);
  });
});

describe('a busy database', () => {
  it('tries no other session of it in the round, and counts no try for them', async () => {
    add('one', { head: 'LOCK_BUSY' });
    add('two');
    add('three');

    const report = await run();

    expect([calls.head, tries(), entries().length, report.more]).toEqual([['one'], [1], 1, false]);
  });

  it('reads no other session of it after a read that found it busy', async () => {
    add('one', { startedAt: '2026-12-29T11:00:00.000Z', source: 'LOCK_BUSY' });
    const two = add('two');

    await run();
    expect(calls.source).toEqual(['one']);
    two.source = null;
    (sessions.get('one') as Invented).source = null;
    await run();

    expect([stored('one'), stored('two')]).toEqual([true, true]);
  });
});

describe('a read that says that it holds each row', () => {
  const session = (rows: readonly FormRow[], whole: boolean): FormSource => formSource({
    session: {
      agent: AGENT, way: 'reader', nativeId: 'one', folder: p.root, startedAt: { at: AFTER, exact: true },
      productVersion: null, gitBranch: null, copyOf: null, parent: null,
    },
    reader: '1', always: true, whole, files: { main: rows },
  });
  const ingest = async (rows: readonly FormRow[], whole = true) =>
    unwrap(await ingestSession(p, session(rows, whole), { runner: linearRunner }));
  const rows = [said('Invented first request.'), replied('Invented first answer.'), said('Invented second request.')];

  it('marks a stored event that no row gave as undone, and keeps its text', async () => {
    await ingest(rows);

    await ingest(rows.slice(0, 1));

    expect([undone('one'), events('one').length]).toEqual([['Invented first answer.', 'Invented second request.'], 3]);
  });

  it('takes the mark off a row that comes back', async () => {
    await ingest(rows);
    await ingest(rows.slice(0, 1));

    await ingest(rows);

    expect(undone('one')).toEqual([]);
  });

  it('marks each event as undone when no row is left', async () => {
    await ingest(rows);

    await ingest([]);

    expect(undone('one')).toHaveLength(3);
  });

  it('marks nothing for a source that does not say so', async () => {
    await ingest(rows, false);

    await ingest(rows.slice(0, 1), false);

    expect(undone('one')).toEqual([]);
  });

  it('marks nothing when the read stops before its end', async () => {
    await ingest(rows);
    const whole = session(rows.slice(0, 1), true);
    const cut: FormSource = {
      ...whole,
      open: offsets => {
        const opened = whole.open(offsets);
        return opened.ok ? ok({ ...opened.value, next: () => err('LOCK_BUSY') }) : opened;
      },
    };

    const result = await ingestSession(p, cut, { runner: linearRunner });

    expect([result.ok, undone('one')]).toEqual([false, []]);
  });
});

describe('the look of the server at a database', () => {
  it('sees a write that is only in the log of the database', () => {
    const armed: (() => void)[] = [];
    const row = TABLE.find(one => one.key === AGENT);
    if (row === undefined) throw new Error('no row');
    const work = createAgentWork(
      { p, row, table: TABLE, served: () => true, after: (_ms, fire) => { armed.push(fire); return () => undefined; } },
      { env: { HOME: homedir(), CODEX_HOME: folder }, readers: [{ ...reader, list: () => err('INTERNAL') }] },
    );
    const look = (): boolean => {
      armed.shift()?.();
      const raised = unwrap(wakeRaised(p));
      unwrap(clearWake(p));
      return raised;
    };
    work.start();
    unwrap(clearWake(p));
    // With no new session in the store, the first quiet looks wake too. After them only a change does.
    for (let quiet = 0; quiet < 6; quiet += 1) look();
    expect(look()).toBe(false);

    writeFileSync(`${file}-wal`, 'a write');

    expect(look()).toBe(true);
  });
});
