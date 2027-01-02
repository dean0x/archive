import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { NAMES, SOURCE_KEYS, parseAgentKey } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, SessionId, SideFile } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  crushCall, crushFinish, crushList, crushResult, crushText, inventedCrush, inventedDatabase,
} from '../../../tests/helpers/agent-databases.js';
import type { InventedCrush } from '../../../tests/helpers/agent-databases.js';
import { DEEP, DEEP_TEXT, TOO_DEEP, deepJson, withDeep } from '../../../tests/helpers/deep-value.js';
import { linearRunner } from '../../../tests/helpers/agent-session.js';
import { fixedTable } from '../../../tests/helpers/agent-table.js';
import { installedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { settle } from '../../../tests/helpers/foreign-writer.js';
import { runGit } from '../../../tests/helpers/git.js';
import { eventsFileText } from '../../../tests/helpers/session-capture.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { readCache, updateCache, writeCache } from '../src/agents/cache.js';
import { readMarks } from '../src/agents/cache-read.js';
import { placeLines } from '../src/install/agent-places.js';
import { coverAllAgents, coverNewAgents } from '../src/agents/decision.js';
import type { ProjectPlaces } from '../src/agents/form.js';
import { ENCODED_DROP, sessionIdFor } from '../src/agents/identity.js';
import { gitQuestions } from '../src/agents/project-git.js';
import { AGENT_READERS } from '../src/agents/readers.js';
import type { AgentReader } from '../src/agents/readers.js';
import { canScan, scanAgents } from '../src/agents/scan.js';
import type { ScanReport } from '../src/agents/scan.js';
import { forgetSessions } from '../src/forget.js';
import { workFoldersOf } from '../src/git.js';
import { createAgentWork } from '../src/mcp/work.js';
import { clearWake, wakeRaised } from '../src/agents/wake.js';
import { checkActiveProject } from '../src/project.js';
import { LISTED_FILE_DROP } from '../src/redact/secret-files.js';
import { readSideFile } from '../src/store/agent-file.js';
import { findHeader } from '../src/store/headers.js';
import { pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';

/** The files that Git was asked about, and the folder or all folders where it gives no answer. */
const git = vi.hoisted(() => ({ asked: [] as string[], silent: false, mute: '' }));
/** How many programs the code under test ran and waited for, and whether they give no answer. */
const programs = vi.hoisted(() => ({ run: 0, silent: false }));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const run = actual.execFileSync as (...args: unknown[]) => unknown;
  return {
    ...actual,
    execFileSync: (...args: unknown[]) => {
      programs.run += 1;
      if (programs.silent) throw new Error('no answer');
      return run(...args);
    },
  };
});
vi.mock('../src/git.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/git.js')>();
  return {
    ...actual,
    gitTracked: (folder: string, name: string, ...more: string[]) => {
      git.asked.push([name, ...more].join(' '));
      return git.silent || folder === git.mute
        ? { ok: false as const, error: { code: 'GIT_FAILED' as const } } : actual.gitTracked(folder, name, ...more);
    },
  };
});
/** The files whose data was asked for through links. */
const stats = vi.hoisted(() => ({ of: [] as string[] }));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const stat = actual.statSync as (...args: unknown[]) => unknown;
  return {
    ...actual,
    statSync: (...args: unknown[]) => {
      stats.of.push(String(args[0]));
      return stat(...args);
    },
  };
});

const CRUSH = unwrap(parseAgentKey('crush'));
const TABLE = fixedTable('crush');
const SINCE = '2026-12-29T08:00:00.000Z';
const START = Date.parse('2026-12-29T09:00:00.000Z') / 1000;
const SESSION = '0b0e6c1e-1111-4222-8333-944455556666';
/** Invented values. No redaction rule masks their line, so only the rules for listed files and late output keep one out. */
const VALUE = '4821-0093';
const CONTROL = '7350-6612';
const line = (value: string): string => `the gate opens at ${value}`;

let p: ProjectRef;
/** A folder outside the project: the global data folder of Crush, and other projects. */
let outside: string;
let global: string;
let clock: number;

beforeEach(() => {
  git.silent = false;
  git.mute = '';
  programs.silent = false;
  p = unwrap(checkActiveProject(installedRoot(true)));
  unwrap(repairAtStart(p));
  runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
  outside = realpathSync(mkdtempSync(join(homedir(), 'crush-outside-')));
  global = join(outside, 'global');
  mkdirSync(global);
  clock = Date.parse('2026-12-29T12:00:00.000Z');
  git.asked.length = 0;
  unwrap(coverNewAgents(p, 'hook', { table: TABLE, clock: () => Date.parse(SINCE) }));
  crushList(global, [ownEntry()]);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(p.root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const reader = (): AgentReader => AGENT_READERS.find(one => one.agent === CRUSH) as AgentReader;
const listFile = (): string => join(global, 'projects.json');

/** The places that the reader takes for the project. */
function places(): ProjectPlaces {
  const made = reader().projectPlaces;
  if (made === undefined) throw new Error('the reader has no places of a project');
  return unwrap(made([listFile()], { p, folders: unwrap(workFoldersOf(p.root)) }));
}
const refused = (): readonly string[] => places().refused.map(one => one.reason);

/** A database in `folder` with one session of one prompt. */
function database(folder: string, id = SESSION, words = 'Invented request.'): InventedCrush {
  const made = inventedCrush(folder);
  made.session(id, START);
  made.message(id, 'user', [crushText(words), crushFinish('stop')]);
  return made;
}
const own = (): string => join(p.root, '.crush');
/** The entry that Crush writes for a start in the project folder. */
const ownEntry = (): { path: string; data_dir: string } => ({ path: p.root, data_dir: own() });

const env = (): NodeJS.ProcessEnv => ({ HOME: homedir(), CRUSH_GLOBAL_DATA: global });
const run = async (): Promise<ScanReport> => unwrap(await scanAgents(p, {
  env: env(), runner: () => linearRunner, table: TABLE, now: () => (clock += 1_000),
}));
const idOf = (native = SESSION): SessionId => unwrap(sessionIdFor('reader', CRUSH, native));
const stored = (native = SESSION): boolean => findHeader(p, idOf(native)).ok;
const events = (native = SESSION): ArchiveEvent[] => eventsFileText(p, idOf(native)).split('\n').slice(0, -1)
  .map(one => JSON.parse(one) as ArchiveEvent);
const texts = (native = SESSION): string[] => events(native).map(event => event.text);
function side(native = SESSION): SideFile {
  const found = unwrap(readSideFile(p, unwrap(pathsForHeader(unwrap(findHeader(p, idOf(native)))))));
  if (found.state !== 'known') throw new Error(found.state);
  return found.side;
}
const undone = (): string[] => {
  const ranges = side().undone;
  return events().filter(event => ranges.some(([first, last]) => event.seq >= first && event.seq <= last))
    .map(event => event.text);
};
/** Every name and byte of the data folder. */
const everything = (): string => Object.entries(snapshot(join(p.root, NAMES.dataDir)))
  .map(([name, value]) => `${name}\n${value.startsWith('file ')
    ? Buffer.from(value.split(' ')[2] as string, 'base64').toString('latin1') : value}`)
  .join('\n');

describe('the databases of a project', () => {
  it('takes each database of the project that the list names', () => {
    database(join(p.root, '.state'));
    database(join(p.root, 'below', '.crush'));
    database(own());
    const other = join(outside, 'other');
    database(join(other, '.crush'));
    crushList(global, [
      ownEntry(),
      { path: p.root, data_dir: join(p.root, '.state') },
      { path: join(p.root, 'below'), data_dir: join(p.root, 'below', '.crush') },
      { path: other, data_dir: join(other, '.crush') },
    ]);

    expect(places()).toEqual({
      places: [own(), join(p.root, '.state'), join(p.root, 'below', '.crush')].map(folder => join(folder, 'crush.db'))
        .toSorted(),
      refused: [],
    });
  });

  it('takes one database one time, also by a link', () => {
    database(own());
    symlinkSync(own(), join(p.root, 'link'));
    crushList(global, [
      { path: p.root, data_dir: own() },
      { path: join(p.root, 'link'), data_dir: join(p.root, 'link') },
    ]);

    expect(places().places).toEqual([join(own(), 'crush.db')]);
  });

  it('takes the database of a linked worktree', () => {
    const tree = join(outside, 'tree');
    runGit(p.root, ['worktree', 'add', '--detach', tree]);
    database(join(tree, '.crush'));
    crushList(global, [{ path: tree, data_dir: join(tree, '.crush') }]);

    expect(places()).toEqual({ places: [join(tree, '.crush', 'crush.db')], refused: [] });
  });

  it('takes the database in the project that an entry names by a link', () => {
    database(own());
    symlinkSync(own(), join(p.root, 'alias'));
    crushList(global, [{ path: p.root, data_dir: join(p.root, 'alias') }]);

    expect(places()).toEqual({ places: [join(own(), 'crush.db')], refused: [] });
  });

  it('takes the database of a start folder that is typed in other letters', context => {
    const typed = join(dirname(p.root), basename(p.root).toUpperCase());
    // Only a file system that takes both forms can show it.
    if (!existsSync(typed)) context.skip();
    database(own());
    crushList(global, [{ path: typed, data_dir: join(typed, '.crush') }]);

    expect(places()).toEqual({ places: [join(own(), 'crush.db')], refused: [] });
  });

  it.each<readonly [string, () => void]>([
    ['there is no list', () => rmSync(listFile())],
    ['the list names no entry', () => void crushList(global, [])],
    ['Crush keeps its list in another place', () => {
      rmSync(listFile());
      crushList(join(outside, 'moved'), [ownEntry(), { path: outside, data_dir: own() }]);
    }],
    ['only a start folder with no database is listed', () =>
      void crushList(global, [{ path: p.root, data_dir: join(p.root, '.state') }])],
  ])('reads no database in the project folder that no entry of it names, as %s', (_name, arrange) => {
    database(own());
    arrange();

    expect([places().places, refused(), places().unread]).toEqual([[], ['unlisted'], undefined]);
  });

  it('gives nothing of another repository inside the project', () => {
    const nested = join(p.root, 'vendor', 'lib');
    mkdirSync(nested, { recursive: true });
    runGit(nested, ['init']);
    database(join(nested, '.crush'));
    crushList(global, [{ path: nested, data_dir: join(nested, '.crush') }]);
    expect(places()).toEqual({ places: [], refused: [] });

    crushList(global, [{ path: p.root, data_dir: join(nested, '.crush') }]);

    expect([places().places, refused()]).toEqual([[], ['outside']]);
  });

  it('reads no config of the project', () => {
    database(join(p.root, 'moved'));
    writeFileSync(join(p.root, 'crush.json'), JSON.stringify({ options: { data_directory: join(p.root, 'moved') } }));

    expect(places()).toEqual({ places: [], refused: [] });
  });

  describe('a database that is refused', () => {
    it('is one outside the project', () => {
      database(join(outside, 'data'));
      crushList(global, [{ path: p.root, data_dir: join(outside, 'data') }]);

      expect([places().places, refused()]).toEqual([[], ['outside']]);
    });

    it('is one that a link puts outside the project', () => {
      database(join(outside, 'data'));
      symlinkSync(join(outside, 'data'), own());

      expect([places().places, refused()]).toEqual([[], ['outside']]);
    });

    it('is a file that is a link', () => {
      database(join(outside, 'data'));
      mkdirSync(own());
      symlinkSync(join(outside, 'data', 'crush.db'), join(own(), 'crush.db'));

      expect([places().places, refused()]).toEqual([[], ['linked']]);
    });

    it.each<readonly [string, () => string]>([
      ['another project', () => join(outside, 'other')],
      ['a folder outside that is gone', () => join(outside, 'gone')],
    ])('is one that the list gives to %s too', (_name, other) => {
      database(own());
      mkdirSync(join(outside, 'other'));
      symlinkSync(own(), join(outside, 'alias'));
      crushList(global, [{ path: p.root, data_dir: own() }, { path: other(), data_dir: join(outside, 'alias') }]);

      expect([places().places, refused()]).toEqual([[], ['shared']]);
    });

    it('is not one that a gone folder of the project names too', () => {
      database(own());
      crushList(global, [{ path: p.root, data_dir: own() }, { path: join(p.root, 'gone'), data_dir: own() }]);

      expect(places()).toEqual({ places: [join(own(), 'crush.db')], refused: [] });
    });

    it.each(['crush.db', 'crush.db-wal'])('is one whose %s Git tracks', name => {
      database(own());
      if (name.endsWith('wal')) writeFileSync(join(own(), name), '');
      runGit(p.root, ['add', '--force', `.crush/${name}`]);

      expect([places().places, refused()]).toEqual([[], ['tracked']]);
    });

    it('is one of a project with no Git, which gives no answer', () => {
      const plain = unwrap(checkActiveProject(installedRoot(false)));
      database(join(plain.root, '.crush'));

      const given = unwrap(reader().projectPlaces?.([listFile()], { p: plain, folders: [plain.root] }) as
        ReturnType<NonNullable<AgentReader['projectPlaces']>>);

      expect([given.places, given.refused.map(one => one.reason)]).toEqual([[], ['no-answer']]);
      rmSync(plain.root, { recursive: true, force: true });
    });

    it('is one of which Git gives no answer', () => {
      database(own());
      git.silent = true;

      expect([places().places, refused(), places().unread]).toEqual([[], ['no-answer'], 'GIT_FAILED']);
    });
  });

  describe('a project list that can not be taken', () => {
    const entry = () => ({ path: p.root, data_dir: join(p.root, '.state') });
    const writes: ReadonlyArray<readonly [string, () => void, string]> = [
      ['no JSON', () => crushList(global, '{"projects": ['), 'BAD_INPUT'],
      ['no list', () => crushList(global, '{"projects": {}}'), 'BAD_INPUT'],
      ['too large', () => crushList(global, `{"projects": [], "pad": "${'x'.repeat(5 * 1024 * 1024)}"}`), 'INPUT_TOO_LARGE'],
      ['too long', () => crushList(global, Array.from({ length: 10_001 }, () => entry())), 'INPUT_TOO_LARGE'],
      ['a link', () => {
        writeFileSync(join(outside, 'list'), JSON.stringify({ projects: [entry()] }));
        rmSync(listFile());
        symlinkSync(join(outside, 'list'), listFile());
      }, 'UNTRUSTED_FILE'],
      ['a data folder that is not absolute', () => crushList(global, [ownEntry(), { path: p.root, data_dir: '.state' }]),
        'BAD_INPUT'],
      ['a data folder in no normal form',
        () => crushList(global, [ownEntry(), { path: outside, data_dir: `${p.root}/./.crush` }]), 'BAD_INPUT'],
      ['an entry with no data folder', () => crushList(global, `{"projects": [{"path": ${JSON.stringify(outside)}}]}`),
        'BAD_INPUT'],
    ];

    it.each(writes)('gives no database, says so and says why, for %s', (_name, write, code) => {
      database(own());
      database(join(p.root, '.state'));
      write();

      expect(places()).toEqual({ places: [], refused: [{ folder: own(), reason: 'no-list' }], unread: code });
    });

    it.each(['relative', '/a/../b'])('counts an entry with the start folder %s as one of another project', path => {
      database(own());
      crushList(global, [ownEntry(), { path, data_dir: own() }]);

      expect([places().places, refused(), places().unread]).toEqual([[], ['shared'], undefined]);
    });
  });
});

describe('the scan of the Crush databases', () => {
  it('can run with no project list', () => {
    rmSync(listFile());

    expect(canScan(p, { env: env(), table: TABLE })).toBe(true);
  });

  it('keeps the stored session, with no mark, of a database that the list names no more', async () => {
    database(own());
    await run();
    crushList(global, []);

    const report = await run();

    expect([report.refused, stored(), texts(), undone()]).toEqual([{ crush: 1 }, true, ['Invented request.'], []]);
  });

  it('stores the sessions of the project, and a second full read adds no event', async () => {
    const db = database(own());
    db.message(SESSION, 'assistant', [crushCall('c1', 'bash', { command: 'ls' }), crushFinish('tool_use')]);
    db.message(SESSION, 'tool', [crushResult('c1', 'parser.ts\n')]);
    const other = join(outside, 'other');
    database(join(other, '.crush'), 'elsewhere', 'Text of another project.');
    crushList(global, [ownEntry(), { path: other, data_dir: join(other, '.crush') }]);

    const first = await run();
    const before = texts();
    db.change(one => one.exec(`UPDATE sessions SET updated_at = updated_at + 5 WHERE id = '${SESSION}'`));
    const second = await run();

    expect([first.added, second.added, texts()]).toEqual([3, 0, before]);
    expect(before).toEqual(['Invented request.', '{"command":"ls"}', 'parser.ts\n']);
    expect([first.agents['crush']?.stored, first.refused]).toEqual([1, undefined]);
    expect(everything()).not.toContain('Text of another project.');
  });

  it('drops a call with a deep input and its result, and stores each other text', async () => {
    const db = database(own());
    // The input of a call is a text with its own JSON, so the database takes it at any depth.
    db.message(SESSION, 'assistant', [crushCall('c1', 'invented', deepJson(TOO_DEEP)), crushFinish('tool_use')]);
    db.message(SESSION, 'tool', [crushResult('c1', 'Invented result.')]);
    db.message(SESSION, 'user', [crushText('Invented prompt after.'), crushFinish('stop')]);

    await run();

    expect(texts()).toEqual(['Invented request.', LISTED_FILE_DROP, LISTED_FILE_DROP, 'Invented prompt after.']);
    expect([everything().includes(DEEP_TEXT), everything().includes('Invented result.')]).toEqual([false, false]);
  });

  it('stores each other message of a session with a deep part of an unknown kind', async () => {
    const db = database(own());
    db.message(SESSION, 'assistant', withDeep(JSON.stringify([{ type: 'invented', data: DEEP }, crushFinish()])));
    db.message(SESSION, 'user', [crushText('Invented prompt after.'), crushFinish('stop')]);

    await run();

    expect(texts()).toEqual(['Invented request.', 'Invented prompt after.']);
    expect(side().unknown).toMatchObject([{ type: 'crush.damaged', count: 1 }]);
    expect(everything()).not.toContain(DEEP_TEXT);
  });

  it('asks Git one time for a database, not for each session', async () => {
    const db = database(own());
    for (const id of ['two', 'three']) {
      db.session(id, START);
      db.message(id, 'user', [crushText(`Invented request ${id}.`), crushFinish('stop')]);
    }

    await run();

    // One call for the database and its log, and one of the scan before it reads the database.
    expect(git.asked.toSorted()).toEqual(['crush.db', 'crush.db crush.db-wal']);
  });

  it.each<readonly [string, () => void, string]>([
    ['is shared', () => crushList(global, [{ path: outside, data_dir: own() }]), 'shared'],
    ['is tracked', () => void runGit(p.root, ['add', '--force', '.crush/crush.db']), 'tracked'],
    ['has no answer of Git', () => void (git.silent = true), 'no-answer'],
  ])('stores nothing of a database that %s, and says it', async (_name, arrange, reason) => {
    database(own());
    arrange();

    const report = await run();

    expect([report.added, stored(), report.refused]).toEqual([0, false, { crush: 1 }]);
    // With no answer, the count is not known. A refusal is an answer.
    expect(report.agents['crush']?.stored).toBe(reason === 'no-answer' ? undefined : 0);
    const log = join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.errorLog);
    expect(everything()).not.toContain('Invented request.');
    if (reason === 'no-answer') expect(readFileSync(log, 'utf8')).not.toContain('.crush');
  });

  it('reads the other databases when one can not be read, and gives no count', async () => {
    database(own());
    const broken = inventedCrush(join(p.root, '.old'), undefined, 'delete');
    crushList(global, [ownEntry(), { path: p.root, data_dir: join(p.root, '.old') }]);

    const report = await run();

    expect([stored(), report.agents['crush'], report.limits]).toEqual([true, undefined, ['listing']]);
    expect([unwrap(readCache(p)).counts?.['crush'], broken.file]).toEqual([undefined, join(p.root, '.old', 'crush.db')]);
  });

  it('gives no count for a project list that is broken and no database', async () => {
    crushList(global, '{"projects": [');

    const report = await run();

    expect([report.agents['crush'], report.limits]).toEqual([undefined, ['listing']]);
  });

  it('stores one session for an id in two databases, with each row one time', async () => {
    const db = database(own());
    const copy = join(p.root, '.copy');
    mkdirSync(copy);
    writeFileSync(join(copy, 'crush.db'), readFileSync(db.file));
    settle(join(copy, 'crush.db'));
    db.message(SESSION, 'user', [crushText('Invented later request.'), crushFinish('stop')]);
    crushList(global, [ownEntry(), { path: p.root, data_dir: copy }]);

    await run();

    expect([texts(), undone()]).toEqual([['Invented request.', 'Invented later request.'], []]);
  });

  it('does not bring a forgotten session back from the same session in a second database', async () => {
    const db = database(own(), SESSION, 'Keep the secret lighthouse plan.');
    db.message(SESSION, 'assistant', [crushText('The harbor step is kept.'), crushFinish('end_turn')]);
    await run();
    expect(texts()).toHaveLength(2);
    unwrap(forgetSessions(p, [idOf()]));
    const second = join(p.root, '.copy');
    mkdirSync(second);
    writeFileSync(join(second, 'crush.db'), readFileSync(db.file));
    settle(join(second, 'crush.db'));
    crushList(global, [ownEntry(), { path: p.root, data_dir: second }]);
    const both = await run();
    rmSync(own(), { recursive: true });

    const alone = await run();

    const all = everything();
    expect([both.added, alone.added, stored(), all.includes('lighthouse'), all.includes('harbor')])
      .toEqual([0, 0, false, false, false]);
  });

  it('keeps the stored session of a database that is gone', async () => {
    database(own());
    await run();
    renameSync(join(own(), 'crush.db'), join(own(), 'away'));

    const report = await run();

    expect([report.agents['crush']?.stored, stored()]).toEqual([0, true]);
  });

  it('adds nothing for a row that changes after its finish part', async () => {
    const db = database(own());
    const id = db.message(SESSION, 'assistant', [
      crushText('Invented answer.'), crushCall('c1', 'bash', { command: 'ls' }, { finished: false }), crushFinish('tool_use'),
    ]);
    await run();
    const before = texts();

    db.change(one => one.prepare('UPDATE messages SET parts = ?, updated_at = updated_at + 9 WHERE id = ?').run(JSON.stringify([
      crushText('Invented answer.'), crushCall('c1', 'bash', { command: 'ls' }), crushFinish('canceled'),
    ]), id));
    const second = await run();

    expect([second.added, texts()]).toEqual([0, before]);
  });

  it('stores an answer one time when the person runs a command while it is written', async () => {
    const db = database(own());
    const id = db.message(SESSION, 'assistant', [crushText('Invented ans')]);
    db.message(SESSION, 'user', [
      { type: 'shell_command', data: { command: 'git status', output: 'clean', exit_code: 0 } }, crushFinish('stop'),
    ]);
    await run();
    expect(texts()).toEqual(['Invented request.']);

    db.change(one => one.prepare('UPDATE messages SET parts = ?, updated_at = updated_at + 9 WHERE id = ?')
      .run(JSON.stringify([crushText('Invented answer in full.'), crushFinish()]), id));
    await run();

    expect([texts(), undone()])
      .toEqual([['Invented request.', 'Invented answer in full.', '{"command":"git status"}', 'clean'], []]);
  });

  it('marks a summary that was taken back as undone, and keeps its text', async () => {
    const db = database(own());
    db.message(SESSION, 'assistant', [crushText('Invented summary.'), crushFinish()], { id: 'sum', summary: true });
    await run();

    db.change(one => one.exec("DELETE FROM messages WHERE id = 'sum'; UPDATE sessions SET updated_at = updated_at + 5"));
    await run();

    expect([texts(), undone()]).toEqual([['Invented request.', 'Invented summary.'], ['Invented summary.']]);
  });

  it('takes nothing from the tables and folders of files', async () => {
    const db = database(own());
    db.change(one => {
      one.prepare('INSERT INTO files (id, session_id, path, content) VALUES (?, ?, ?, ?)').run('f', SESSION, VALUE, VALUE);
      one.prepare('INSERT INTO read_files (session_id, path) VALUES (?, ?)').run(SESSION, VALUE);
      one.prepare('INSERT INTO compaction_ledger (id, session_id, seq, kind, text) VALUES (?, ?, 1, ?, ?)')
        .run('l', SESSION, 'note', VALUE);
      one.prepare('UPDATE sessions SET todos = ?, title = ?').run(VALUE, VALUE);
    });
    mkdirSync(join(own(), 'compaction', SESSION), { recursive: true });
    mkdirSync(join(own(), 'logs'));
    for (const name of [join('compaction', SESSION, '1.txt'), join('logs', 'crush.log'), 'crush.json']) {
      writeFileSync(join(own(), name), VALUE);
    }

    await run();

    expect([stored(), everything().includes(VALUE)]).toEqual([true, false]);
  });

  it('keeps no value of a listed file', async () => {
    const db = database(own());
    db.message(SESSION, 'user', [
      { type: 'shell_command', data: { command: 'cat .env', output: line(VALUE), exit_code: 0 } },
      crushText('Invented look.', { context: line(VALUE) }),
      { type: 'binary', data: { Path: '.env', MIMEType: 'text/plain', Data: Buffer.from(line(VALUE)).toString('base64') } },
    ]);
    db.message(SESSION, 'assistant', [
      crushCall('r', 'view', { file_path: '.env' }),
      crushCall('w', 'write', { file_path: 'app/.env', content: line(VALUE) }),
      crushCall('e', 'edit', { file_path: '.env', edits: [{ old_string: line(VALUE), new_string: 'x' }] }),
      crushCall('b', 'bash', { command: 'cat .env', working_dir: 'app' }),
      crushCall('cut', 'write', `{"file_path":".env","content":"${line(VALUE)}`, { finished: false }),
      crushCall('u', 'hologram_read', { target: '.env' }),
      // A name that is listed only below the folder of the call.
      crushCall('d', 'bash', { command: 'cat config.json', working_dir: 'app/.docker' }),
      crushCall('t', 'terminal', { action: 'send', text: 'cat .env' }),
      crushFinish('tool_use'),
    ]);
    for (const call of ['r', 'w', 'e', 'b', 'cut', 'u', 'd', 't']) db.message(SESSION, 'tool', [crushResult(call, line(VALUE))]);
    db.message(SESSION, 'assistant', [crushCall('ok', 'bash', { command: 'ls' }), crushFinish('tool_use')]);
    db.message(SESSION, 'tool', [crushResult('ok', line(CONTROL))]);

    await run();

    const all = everything();
    expect([all.includes(VALUE), all.includes(LISTED_FILE_DROP), all.includes(CONTROL)]).toEqual([false, true, true]);
  });

  /** The text of a search result, in the form that Crush 1.2.1 writes it. */
  const found = (...files: readonly (readonly [string, string])[]): string => `Found ${files.length} matches\n${
    files.map(([file, value]) => `${file}:\n  Line 3, Char 1: ${line(value)}\n`).join('\n')}`;

  it.each(['/w/deploy/prod.tfvars', 'app/.env'])(
    'cuts a search result from the found lines of the listed file %s', async file => {
      const db = database(own());
      db.message(SESSION, 'assistant', [crushCall('g', 'grep', { pattern: 'gate', path: '.' }), crushFinish('tool_use')]);
      db.message(SESSION, 'tool', [crushResult('g', found(['/w/parser.ts', CONTROL], [file, VALUE]))]);

      await run();

      const all = everything();
      expect([all.includes(VALUE), all.includes(LISTED_FILE_DROP), all.includes(CONTROL)]).toEqual([false, true, true]);
    });

  it.each([
    ['one long line that ends as a file line', 'a:'.repeat(500_000), ''],
    ['many lines', '/w/a.ts:\n  Line 1: x\n'.repeat(50_000), '/w/a.ts:\n  Line 1: x\n'],
    ['one long line with no end of a file line', 'a'.repeat(1_000_000), ENCODED_DROP],
  ])('stores a result for a 1,000,000-character search within ten seconds, as %s', async (_what, text, expected) => {
    const db = database(own());
    db.message(SESSION, 'assistant', [crushCall('g', 'grep', { pattern: 'gate', path: '.' }), crushFinish('tool_use')]);
    db.message(SESSION, 'tool', [crushResult('g', text)]);

    const began = performance.now();
    await run();
    const elapsed = performance.now() - began;

    expect(events().some(event => event.kind === 'tool_result' &&
      (expected === '' ? event.text === '' : event.text.startsWith(expected)))).toBe(true);
    expect(elapsed).toBeLessThan(10_000);
  });

  it.each<readonly [string, object]>([
    ['bash', { command: 'ls', Command: 'cat .env' }],
    ['view', { file_path: 'parser.ts', File_Path: '.env' }],
    ['grep', { pattern: 'gate', path: 'src', Path: '.env' }],
    ['bash', { command: 'ls', 'command\u017F': 'cat .env' }],
    ['job_output', { shell_id: '001' }],
    ['job_kill', { shell_id: '001' }],
    ['terminal', { action: 'read' }],
    ['agent', { prompt: 'Invented task.' }],
    ['agent_dispatch', { prompt: 'Invented task.', label: 'tests' }],
    ['agent_send', { label: 'tests', message: 'Invented.' }],
    ['agent_status', { label: 'tests' }],
    ['agentic_fetch', { prompt: 'Invented task.' }],
    ['recall', { query: 'gate' }],
    ['crush_info', {}],
    ['mcp__archive__search', { query: 'gate' }],
    ['mcp__archive__show', { citation: '0b0e6c1e#1' }],
    ['mcp_archive_search', { query: 'gate' }],
    ['bash', { command: `crush session show ${SESSION}` }],
    ['bash', { command: 'crush stats --all' }],
    ['bash', { command: 'crush projects' }],
    ['bash', { command: 'crush logs' }],
    ['bash', { command: 'sqlite3 .crush/crush.db "select parts from messages"' }],
    ['bash', { command: `tail -n 9 ${join('.crush', 'logs', 'crush.log')}` }],
    ['view', { file_path: `.crush/compaction/${SESSION}/1.txt` }],
    ['view', { file_path: `compaction/${SESSION}/1.txt` }],
    ['grep', { pattern: 'gate', path: '.crush' }],
    ['view', { file_path: '/home/u/.local/share/crush/projects.json' }],
  ])('drops the output of %s %j', async (name, input) => {
    const db = database(own());
    db.message(SESSION, 'assistant', [crushCall('drop', name, input), crushFinish('tool_use')]);
    db.message(SESSION, 'tool', [crushResult('drop', line(VALUE))]);
    db.message(SESSION, 'assistant', [crushCall('ok', 'view', { file_path: 'parser.ts' }), crushFinish('tool_use')]);
    db.message(SESSION, 'tool', [crushResult('ok', line(CONTROL))]);

    await run();

    const all = everything();
    expect([all.includes(VALUE), all.includes(CONTROL)]).toEqual([false, true]);
  });

  it('links a child session to its parent', async () => {
    const db = database(own());
    db.session('sub', START + 60, SESSION);
    db.message('sub', 'user', [crushText('Invented task of the model.'), crushFinish('stop')]);

    await run();

    expect([stored('sub'), side('sub').parent]).toEqual([true, idOf()]);
  });

  it.each(['before init', 'after init'])('stores nothing of a session below one that is not read, %s', async when => {
    if (when === 'after init') unwrap(coverAllAgents(p, { table: TABLE, clock: () => Date.parse(SINCE) }));
    const db = database(own(), SESSION, line(CONTROL));
    db.session(`title-${SESSION}`, START + 30, SESSION);
    db.session('child', START + 60, `title-${SESSION}`);
    db.message('child', 'user', [crushText(line(VALUE)), crushFinish('stop')]);
    db.session('grandchild', START + 90, 'child');
    db.message('grandchild', 'user', [crushText(line(VALUE)), crushFinish('stop')]);

    await run();

    expect([stored('child'), everything().includes(CONTROL), everything().includes(VALUE)]).toEqual([false, true, false]);
  });

  it('gives a fact and no session for a database that the reader refuses, with no new cache field', async () => {
    database(own());
    crushList(global, [{ path: outside, data_dir: own() }]);

    const report = await run();

    expect(report.refused).toEqual({ crush: 1 });
    expect(Object.keys(unwrap(readCache(p)).counts?.['crush'] ?? {})).not.toContain('refused');
  });
});

describe('a database that another project used too', () => {
  const OTHER = 'Invented words of the other project.';
  let other: string;
  let db: InventedCrush;
  const bothNamed = (): void => void crushList(global, [ownEntry(), { path: other, data_dir: own() }]);
  /** The other project starts with its own data folder, so Crush replaces its entry. */
  const onlyOwnNamed = (): void => void crushList(global, [{ path: other, data_dir: join(other, '.crush') }, ownEntry()]);
  const kept = (): number => unwrap(readMarks(p)).shared.length;

  beforeEach(() => {
    other = join(outside, 'other');
    mkdirSync(other);
    db = database(own(), SESSION, OTHER);
    bothNamed();
  });

  /** One session of one prompt that starts at a second of the clock, which each look of a scan moves on. */
  const startsAt = (id: string, at: number, parent?: string): void => {
    db.session(id, at, parent);
    db.message(id, 'user', [crushText(`Invented request of ${id}.`), crushFinish('stop')]);
  };
  const nowSeconds = (): number => Math.floor(clock / 1_000);
  const since = (): readonly (number | undefined)[] => unwrap(readMarks(p)).shared.map(one => one.since);

  const archive = (name: string): string => join(p.storeDir, NAMES.archiveDir, name);
  const cachePath = (): string => archive(NAMES.agentsCache);
  const withOpenCode = () => {
    const table = fixedTable('crush', 'opencode');
    unwrap(coverNewAgents(p, 'hook', { table, clock: () => Date.parse(SINCE) }));
    const open = inventedDatabase('opencode-1', outside);
    const scan = async () => unwrap(await scanAgents(p, {
      env: { ...env(), OPENCODE_DB: open.file }, runner: () => linearRunner, table, now: () => (clock += 1_000),
    }));
    return { open, scan };
  };

  it('writes the 0.4.0 cache fields after a scan with both kinds of mark', async () => {
    const { open, scan } = withOpenCode();
    open.add('ses_elsewhere', { folder: other, at: new Date(START * 1000).toISOString() });
    open.prompt('ses_elsewhere', 'Invented request.');
    await scan();
    open.move('ses_elsewhere', p.root);

    expect((await scan()).agents['opencode']?.startedElsewhere).toBe(1);

    const cache = JSON.parse(readFileSync(cachePath(), 'utf8'));
    expect(Object.keys(cache).sort()).toEqual(['counts', 'folders', 'held', 'sessions', 'stamp', 'unread', 'v']);
    expect(Object.keys(cache.counts.opencode).sort()).toEqual([
      'cover', 'folderGone', 'held', 'noAnswer', 'overLimit', 'stored', 'tooLarge', 'unknownRows', 'waiting',
    ]);
  });

  it('keeps a mark for a local data folder that only another project names', async () => {
    const state = join(p.root, '.state');
    database(state, 'elsewhere', OTHER);
    crushList(global, [{ path: other, data_dir: state }]);
    await run();
    crushList(global, [{ path: p.root, data_dir: state }]);

    await run();

    expect(everything().includes(OTHER)).toBe(false);
  });

  it('keeps the mark when 0.4.0 replaces the cache', async () => {
    await run();
    writeFileSync(cachePath(), '{"v":1,"stamp":null,"folders":[],"sessions":{},"held":[]}\n');
    onlyOwnNamed();

    await run();

    expect(everything().includes(OTHER)).toBe(false);
  });

  it('refuses Crush only when the marks file is damaged', async () => {
    const { open, scan } = withOpenCode();
    open.add('ses_ours', { folder: p.root, at: new Date(START * 1000).toISOString() });
    open.prompt('ses_ours', 'Invented OpenCode request.');
    onlyOwnNamed();
    writeFileSync(archive(NAMES.agentsMarks), '{', { mode: 0o600 });

    const report = await scan();

    const row = TABLE.find(one => one.key === 'crush') as (typeof TABLE)[number];
    expect(report.refused).toEqual({ crush: 1 });
    expect([stored(), everything().includes('Invented OpenCode request.')]).toEqual([false, true]);
    expect(placeLines(p, env(), homedir())(row).notes.join(' ')).toContain('agents-marks.json');
  });

  it('gives the sessions that start after a scan saw it with this project only, and no older one', async () => {
    await run();
    expect(since()).toEqual([undefined]);
    onlyOwnNamed();
    startsAt('before', nowSeconds());

    const first = await run();

    expect([first.added, first.refused, since()]).toEqual([0, { crush: 1 }, [expect.any(Number)]]);
    const [from] = since() as [number];
    startsAt('same-second', from);
    startsAt('after', from + 1);
    startsAt('child-of-old', from + 2, SESSION);
    startsAt('child-of-new', from + 2, 'after');
    await run();
    await run();

    expect([SESSION, 'before', 'same-second', 'after', 'child-of-old', 'child-of-new'].map(id => stored(id)))
      .toEqual([false, false, false, true, false, true]);
    expect([since(), refused(), everything().includes(OTHER)]).toEqual([[from], [], false]);
  });

  it('starts again with no time when the other project uses it again', async () => {
    await run();
    onlyOwnNamed();
    await run();
    const [from] = since() as [number];
    bothNamed();
    startsAt('of-other', from + 1);

    await run();

    expect([since(), refused(), stored('of-other')]).toEqual([[undefined], ['shared'], false]);
    clock += 60_000;
    onlyOwnNamed();
    await run();
    const [again] = since() as [number];
    startsAt('after', again + 1);
    await run();
    expect([again > from + 1, stored('of-other'), stored('after')]).toEqual([true, false, true]);
  });

  it('keeps the time when the project moves, or when a copy is put back', async () => {
    await run();
    onlyOwnNamed();
    await run();
    const [from] = since() as [number];
    const moved = `${p.root}-moved`;
    renameSync(p.root, moved);
    p = unwrap(checkActiveProject(moved));
    onlyOwnNamed();
    await run();
    const bytes = readFileSync(join(own(), 'crush.db'));
    renameSync(join(own(), 'crush.db'), join(outside, 'away'));
    writeFileSync(join(own(), 'crush.db'), bytes);
    settle(join(own(), 'crush.db'));
    await run();

    db = { ...db, ...inventedCrush(own(), '') };
    startsAt('after', from + 1);
    await run();

    expect([new Set(since()), stored(), stored('after')]).toEqual([new Set([from]), false, true]);
  });

  it('gets no time while an entry of the list has no answer', async () => {
    await run();
    const state = join(p.root, '.state');
    database(state);
    // Git is asked about 100 folders at most.
    crushList(global, [ownEntry(), ...Array.from({ length: 101 }, (_, at) => {
      const folder = join(p.root, 'work', String(at));
      mkdirSync(folder, { recursive: true });
      return { path: folder, data_dir: state };
    })]);

    await run();

    expect([since(), refused()]).toEqual([[undefined], ['shared-before', 'no-answer']]);
  });

  it('gives a session that a database with no time holds too from that one only', async () => {
    await run();
    onlyOwnNamed();
    await run();
    database(join(p.root, '.state'), SESSION, 'Invented request of this project.');
    crushList(global, [ownEntry(), { path: p.root, data_dir: join(p.root, '.state') }]);

    await run();

    expect([texts(), everything().includes(OTHER)]).toEqual([['Invented request of this project.'], false]);
  });

  it('is not read when a copy of it is put back in its place', async () => {
    await run();
    onlyOwnNamed();
    const bytes = readFileSync(join(own(), 'crush.db'));
    renameSync(join(own(), 'crush.db'), join(outside, 'away'));
    writeFileSync(join(own(), 'crush.db'), bytes);
    settle(join(own(), 'crush.db'));

    expect(refused()).toEqual(['shared-before']);
  });

  it('leaves a database in another folder of the project as it is', async () => {
    await run();
    database(join(p.root, '.state'), 'later');
    crushList(global, [{ path: p.root, data_dir: join(p.root, '.state') }]);

    await run();

    expect([stored(), stored('later')]).toEqual([false, true]);
  });

  it('is kept by a round with no session, and by a look at the known sessions', async () => {
    rmSync(own(), { recursive: true });
    inventedCrush(own());

    unwrap(await scanAgents(p, { env: env(), runner: () => linearRunner, table: TABLE, knownOnly: true }));

    expect(kept()).toBe(1);
  });

  it('is kept by the other writers of the cache, and one time', async () => {
    await run();
    unwrap(updateCache(p, present => ({ cache: { ...present, tried: 1 }, value: undefined })));
    await run();

    expect([kept(), unwrap(readCache(p)).tried]).toEqual([1, 1]);
  });

  it('takes no time that is no time', () => {
    const digest = '0'.repeat(32);
    const keptWith = (at: number) => {
      writeFileSync(archive(NAMES.agentsMarks), JSON.stringify({
        v: 1, shared: [{ path: digest, file: digest, since: at }], startedElsewhere: {},
      }), { mode: 0o600 });
      return readMarks(p).ok;
    };

    expect([keptWith(8_640_000_000_000), keptWith(8_640_000_000_001)]).toEqual([true, false]);
  });

  it('reads a full marks file with a time per database and a count per agent', () => {
    const shared = Array.from({ length: 200 }, (_, at) => ({
      path: at.toString(16).padStart(32, '0'), file: at.toString(16).padStart(32, '1'), since: 8_640_000_000_000,
    }));
    const startedElsewhere = Object.fromEntries(SOURCE_KEYS.map(agent => [agent, Number.MAX_SAFE_INTEGER]));
    unwrap(writeCache(p, { sessions: new Map(), folders: [], stamp: null, listed: new Set(), shared, startedElsewhere }));
    const path = archive(NAMES.agentsMarks);
    const compact = readMarks(p);
    writeFileSync(path, JSON.stringify(JSON.parse(readFileSync(path, 'utf8')), null, 8));

    expect([compact.ok, readMarks(p).ok]).toEqual([true, true]);
    expect([unwrap(compact).shared.length, Object.keys(unwrap(compact).startedElsewhere).length])
      .toEqual([200, SOURCE_KEYS.length]);
  });

  it('keeps at most 200, and the oldest one goes first', () => {
    const of = (at: number) => ({ path: at.toString(16).padStart(32, '0'), file: at.toString(16).padStart(32, '1') });
    const change = { sessions: new Map(), folders: [], stamp: null, listed: new Set<string>() };
    unwrap(writeCache(p, { ...change, shared: Array.from({ length: 200 }, (_, at) => of(at)) }));

    unwrap(writeCache(p, { ...change, shared: [of(200)] }));

    const { shared } = unwrap(readMarks(p));
    expect([shared.length, shared[0], shared.at(-1)]).toEqual([200, of(1), of(200)]);
  });

  it.each<readonly [string, () => void]>([
    ['Git tracks it', () => {
      onlyOwnNamed();
      runGit(p.root, ['add', '--force', '.crush/crush.db']);
    }],
    ['Git gives no answer', () => {
      onlyOwnNamed();
      git.silent = true;
    }],
    ['the list can not be taken', () => void crushList(global, '{"projects": [')],
  ])('keeps nothing of a database that is refused as %s', async (_name, arrange) => {
    arrange();

    await run();

    expect(kept()).toBe(0);
  });

  it('says it in doctor, which writes nothing', async () => {
    const row = TABLE.find(one => one.key === 'crush') as (typeof TABLE)[number];
    const lines = () => placeLines(p, env(), homedir())(row).notes;
    expect(lines()).toHaveLength(1);
    expect(kept()).toBe(0);
    await run();
    onlyOwnNamed();
    const before = snapshot(join(p.root, NAMES.dataDir));

    expect(lines()).toEqual([
      'The archive does not read the Crush sessions in .crush of the project folder: another project used this database ' +
        'before. After its next scan, the archive reads sessions that start later.',
    ]);
    expect(snapshot(join(p.root, NAMES.dataDir))).toEqual(before);

    await run();

    expect(lines()).toEqual([
      `The archive reads only the Crush sessions in .crush of the project folder that started after ${
        new Date((since()[0] as number) * 1_000).toISOString()}: another project used this database before.`,
    ]);
  });
});

/** A second database of the project in `.copy`, with the same session and one message that only it holds. */
function secondDatabase(): InventedCrush {
  const made = inventedCrush(join(p.root, '.copy'));
  made.session(SESSION, START);
  made.message(SESSION, 'user', [crushText('Invented request of the copy.'), crushFinish('stop')], { id: 'only-copy' });
  crushList(global, [ownEntry(), { path: p.root, data_dir: join(p.root, '.copy') }]);
  return made;
}

/** How the second database is away for a round, and how it comes back. */
const AWAY: ReadonlyArray<readonly [string, (copy: InventedCrush) => void, (copy: InventedCrush) => void]> = [
  [
    'its list fails',
    copy => copy.change(one => one.exec('PRAGMA journal_mode = delete')),
    copy => copy.change(one => one.exec('PRAGMA journal_mode = wal')),
  ],
  ['Git gives no answer for it', () => { git.mute = join(p.root, '.copy'); }, () => { git.mute = ''; }],
  [
    'a session row of it can not be listed',
    copy => copy.change(one => one.exec("UPDATE sessions SET created_at = 'soon'")),
    copy => copy.change(one => one.exec(`UPDATE sessions SET created_at = ${START}`)),
  ],
];

describe.each(AWAY)('a database of two that is away for a round, as %s', (_how, away, back) => {
  const ALL = ['Invented request of the copy.', 'Invented request.', 'Invented summary.'];
  let db: InventedCrush;
  let copy: InventedCrush;

  beforeEach(async () => {
    db = database(own());
    db.message(SESSION, 'assistant', [crushText('Invented summary.'), crushFinish()], { id: 'sum', summary: true });
    copy = secondDatabase();
    await run();
  });

  it('marks nothing as undone, and adds nothing twice', async () => {
    away(copy);
    await run();
    expect([texts().toSorted(), undone()]).toEqual([ALL, []]);

    db.message(SESSION, 'user', [crushText('Invented later request.'), crushFinish('stop')]);
    await run();
    const more = [...ALL, 'Invented later request.'].toSorted();
    expect([texts().toSorted(), undone()]).toEqual([more, []]);

    back(copy);
    await run();
    expect([texts().toSorted(), undone()]).toEqual([more, []]);
  });

  it('marks a summary that was taken back in that round when the database is there again', async () => {
    away(copy);
    db.change(one => one.exec("DELETE FROM messages WHERE id = 'sum'; UPDATE sessions SET updated_at = updated_at + 5"));
    await run();
    expect(undone()).toEqual([]);

    back(copy);
    await run();

    expect([texts().toSorted(), undone()]).toEqual([ALL, ['Invented summary.']]);
  });
});

it('marks a summary of a session of one database when the other one is there again', async () => {
  const db = database(own());
  db.message(SESSION, 'assistant', [crushText('Invented summary.'), crushFinish()], { id: 'sum', summary: true });
  const other = database(join(p.root, '.copy'), 'another', 'Invented other request.');
  crushList(global, [ownEntry(), { path: p.root, data_dir: join(p.root, '.copy') }]);
  await run();

  other.change(one => one.exec('PRAGMA journal_mode = delete'));
  db.change(one => one.exec("DELETE FROM messages WHERE id = 'sum'; UPDATE sessions SET updated_at = updated_at + 5"));
  await run();
  expect(undone()).toEqual([]);

  other.change(one => one.exec('PRAGMA journal_mode = wal'));
  await run();

  expect(undone()).toEqual(['Invented summary.']);
});

describe('the Git calls for the project list', () => {
  /** Entries of folders of the project, each with the data folder `data`, else its own one with no database. */
  const entries = (count: number, data?: string): { path: string; data_dir: string }[] =>
    Array.from({ length: count }, (_, at) => {
      const folder = join(p.root, 'work', String(at));
      mkdirSync(folder, { recursive: true });
      return { path: folder, data_dir: data ?? join(folder, '.crush') };
    });
  /** A data folder of the project with a database, which many entries can name. */
  const state = (): string => {
    database(join(p.root, '.state'));
    return join(p.root, '.state');
  };

  /** The places, and the count of the programs that were run for them. */
  function counted(silent = false) {
    const folders = unwrap(workFoldersOf(p.root));
    programs.run = 0;
    programs.silent = silent;
    const made = reader().projectPlaces;
    if (made === undefined) throw new Error('the reader has no places of a project');
    const given = unwrap(made([listFile()], { p, folders }));
    return { places: given.places, reasons: given.refused.map(one => one.reason), unread: given.unread, ran: programs.run };
  }

  it('are not made for entries with no database', () => {
    database(own());
    const { ran } = counted();
    crushList(global, [ownEntry(), ...entries(100)]);

    const given = counted();

    expect([given.ran, given.places]).toEqual([ran, [join(own(), 'crush.db')]]);
  });

  it('are made for at most 100 entries, and a database that a further one names is refused', () => {
    database(own());
    crushList(global, [...entries(130, state()), { path: join(p.root, 'work', '129'), data_dir: own() }]);

    const { ran, ...given } = counted();

    expect(given).toEqual({ places: [], reasons: ['no-answer', 'no-answer'], unread: 'GIT_FAILED' });
    expect(ran).toBeLessThan(120);
  });

  it('reach each entry of a list with fewer', () => {
    database(own());
    crushList(global, [...entries(60, state()), { path: join(p.root, 'work', '59'), data_dir: own() }]);

    const given = counted();

    expect([given.places, given.unread])
      .toEqual([[own(), join(p.root, '.state')].map(folder => join(folder, 'crush.db')), undefined]);
  });

  it('stop after the first one with no answer', () => {
    database(own());
    crushList(global, entries(20, state()));

    const given = counted(true);

    expect([given.places, given.reasons, given.ran]).toEqual([[], ['no-answer'], 1]);
  });

  it('get no answer after 15 s in all', () => {
    let now = 0;
    const questions = gitQuestions({ p, folders: [p.root] }, [p.root], () => now);
    const first = questions.placeOwner(p.root);
    now = 14_999;
    const second = questions.tracked(p.root, 'invented');
    now = 15_000;

    expect([first, second, questions.tracked(p.root, 'invented'), questions.placeOwner(p.root)])
      .toEqual(['this-project', false, undefined, undefined]);
  });
});

it('looks at no database of another project while this one has none', () => {
  const other = join(outside, 'other');
  database(join(other, '.crush'));
  crushList(global, [ownEntry(), { path: other, data_dir: join(other, '.crush') }]);
  stats.of.length = 0;

  expect(places()).toEqual({ places: [], refused: [] });
  expect(stats.of.filter(path => path.startsWith(other))).toEqual([]);
});

describe('the look of the server at the Crush databases', () => {
  /** A server of the project that is past its first looks. A call makes one look, `true` if it woke the reader. */
  function served(): () => boolean {
    const timers: (() => void)[] = [];
    const work = createAgentWork({
      p, row: TABLE.find(row => row.key === 'crush') as (typeof TABLE)[number], table: TABLE, served: () => true,
      after: (_ms, task) => { timers.push(task); return () => undefined; },
    }, { env: env() });
    work.start();
    const look = (): boolean => {
      unwrap(clearWake(p));
      timers.at(-1)?.();
      return unwrap(wakeRaised(p));
    };
    // The looks go on for a new session that is not stored, so the quiet ones come after a few.
    for (let quiet = 0; quiet < 6; quiet += 1) look();
    return look;
  }

  it('asks Git nothing, at its start and at each look', () => {
    database(own());
    crushList(global, [{ path: p.root, data_dir: own() }]);
    programs.run = 0;

    const look = served();

    expect([look(), programs.run]).toEqual([false, 0]);
  });

  it('sees a database that appears in the project with no entry, also in a linked worktree', async () => {
    const tree = join(outside, 'tree');
    runGit(p.root, ['worktree', 'add', '--detach', tree]);
    // A scan keeps the work folders that Git names.
    database(join(p.root, '.state'));
    crushList(global, [{ path: p.root, data_dir: join(p.root, '.state') }]);
    await run();
    const look = served();
    expect(look()).toBe(false);

    database(own());
    expect(look()).toBe(true);
    for (let quiet = 0; quiet < 6; quiet += 1) look();
    database(join(tree, '.crush'));

    expect(look()).toBe(true);
  });

  it('sees a write that is only in the log, and a new database in the list', () => {
    const db = database(own());
    crushList(global, [{ path: p.root, data_dir: own() }]);
    const look = served();
    expect(look()).toBe(false);

    writeFileSync(`${db.file}-wal`, 'x');
    expect(look()).toBe(true);

    for (let quiet = 0; quiet < 6; quiet += 1) look();
    database(join(p.root, '.state'));
    crushList(global, [{ path: p.root, data_dir: own() }, { path: p.root, data_dir: join(p.root, '.state') }]);

    expect(look()).toBe(true);
  });
});
