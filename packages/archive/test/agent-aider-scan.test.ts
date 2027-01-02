import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync,
  truncateSync, utimesSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAgentKey } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, SessionId, SideFile } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AIDER_TIME, HISTORY_FILE, aiderAnswer, aiderCommand, aiderNotice, aiderPrompt, aiderSession, aiderStart, aiderTokens,
  aiderTurn, writeHistory,
} from '../../../tests/helpers/agent-aider.js';
import { CLAUDE_ONLY, fixedTable } from '../../../tests/helpers/agent-table.js';
import { installedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { runGit } from '../../../tests/helpers/git.js';
import { eventsFileText } from '../../../tests/helpers/session-capture.js';
import { inProcessRunner } from '../../../tests/helpers/transcript.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { coverNewAgents } from '../src/agents/decision.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { AGENT_READERS } from '../src/agents/readers.js';
import type { AgentReader } from '../src/agents/readers.js';
import { scanAgents } from '../src/agents/scan.js';
import type { ScanOptions, ScanReport } from '../src/agents/scan.js';
import { forgetSessions } from '../src/forget.js';
import { checkActiveProject } from '../src/project.js';
import { readSideFile } from '../src/store/agent-file.js';
import { findHeader, scanAllHeaders } from '../src/store/headers.js';
import { STATE_PATH, pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';

/** Set if Git gives no answer for a tracked file. */
const git = vi.hoisted(() => ({ silent: false }));
vi.mock('../src/git.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/git.js')>();
  return {
    ...actual,
    gitTracked: (folder: string, name: string) =>
      (git.silent ? { ok: false as const, error: { code: 'GIT_FAILED' as const } } : actual.gitTracked(folder, name)),
  };
});

const AIDER = unwrap(parseAgentKey('aider'));
const TABLE = fixedTable('aider');
const SINCE = '2026-12-29T08:00:00.000Z';
/** Invented values that no redaction rule masks. */
const VALUE = '4821-0093';
const CONTROL = '7350-6612';
/** An invented key that no redaction rule knows by its form. */
const PLAIN_KEY = 'zq7Kv93mLp0Wd4tRs8nBx2Hf';
/** An invented key with a form that a rule knows. It is put together here, so that no file holds it. */
const KNOWN_KEY = ['ghp', '_', 'R7kq2Lm9Xv4Tn8Bc1Wd6Zs3Hj5Pf0Ga7Yd2E'].join('');
const PART_CHARS = 6;

let p: ProjectRef;
let clock: number;
let zone: string | undefined;
/** A folder outside the project. */
let outside: string;

beforeEach(() => {
  git.silent = false;
  outside = realpathSync(mkdtempSync(join(homedir(), 'aider-outside-')));
  zone = process.env['TZ'];
  process.env['TZ'] = 'UTC';
  p = unwrap(checkActiveProject(installedRoot(true)));
  unwrap(repairAtStart(p));
  runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
  clock = Date.parse('2026-12-29T12:00:00.000Z');
  unwrap(coverNewAgents(p, 'hook', { table: TABLE, clock: () => Date.parse(SINCE) }));
});
afterEach(() => {
  if (zone === undefined) delete process.env['TZ'];
  else process.env['TZ'] = zone;
  rmSync(p.root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const run = async (more: Partial<ScanOptions> = {}): Promise<ScanReport> => unwrap(await scanAgents(p, {
  env: { HOME: homedir() }, runner: () => inProcessRunner, table: TABLE, now: () => (clock += 1_000), ...more,
}));

/** The ids of the stored sessions. */
const ids = (): SessionId[] => unwrap(scanAllHeaders(p)).map(header => header.session_id);
/** The texts of the events of all stored sessions. */
const texts = (): string[] => ids().flatMap(id => (findHeader(p, id).ok
  ? eventsFileText(p, id).split('\n').slice(0, -1).map(line => (JSON.parse(line) as { text: string }).text) : []));

/** Each name and byte of the project and the home folder, but for the history files, which are the source. */
const everything = (): string => [p.root, homedir()].flatMap(folder => Object.entries(snapshot(folder)))
  .filter(([name]) => !name.endsWith(HISTORY_FILE))
  .map(([name, value]) => `${name}\n${value.startsWith('file ')
    ? Buffer.from(value.split(' ')[2] as string, 'base64').toString('latin1') : value}`)
  .join('\n');

/** The parts of a key of `PART_CHARS` characters that the store, a side file, a log or the report hold. */
function heldParts(key: string, report: ScanReport): string[] {
  const held = `${everything()}\n${JSON.stringify(report)}`.toLowerCase();
  const parts = Array.from({ length: key.length - PART_CHARS + 1 }, (_, at) => key.slice(at, at + PART_CHARS));
  return parts.filter(part => held.includes(part.toLowerCase()));
}

describe.each([['no known form', PLAIN_KEY], ['a known form', KNOWN_KEY]])('a key of %s on the command line', (_form, key) => {
  it('is not stored from the command line after the start line', async () => {
    const flags = `--api-key provider=${key} --set-env NAME=${key} --openai-api-key ${key} --anthropic-api-key=${key}`;
    writeHistory(p.root,
      aiderSession([aiderTurn('Invented request.', 'Invented answer.')], AIDER_TIME, flags),
      // A line break in a value: only the first line of the notice has the mark.
      aiderSession([aiderTurn('Invented second request.', 'Invented second answer.')], '2026-12-29 09:10:00',
        `--set-env BANNER=first line\nsecond ${key} --set-env NAME=${key}  \n\n${key} src/a.ts`));

    const report = await run();

    expect(texts()).toContain('Invented answer.');
    expect(texts()).toContain('Invented second answer.');
    expect(heldParts(key, report)).toEqual([]);
  });

  it('is not stored from a second start with a second command line', async () => {
    writeHistory(p.root, aiderStart(), aiderCommand(`--api-key provider=${key}`),
      aiderSession([aiderTurn('Invented request.', 'Invented answer.')], AIDER_TIME, `--set-env NAME=${key}`));

    const report = await run();

    expect(texts()).toContain('Invented answer.');
    expect(heldParts(key, report)).toEqual([]);
  });

  it('is not stored from the lines of /settings and of --verbose', async () => {
    const settings = [
      'Settings:', `  --api-key: provider=${key}`, `  --set-env: NAME=${key}  `, `  ${key}`, '', `AIDER_SET_ENV: ${key}`,
      `  --openai-api-key: ${key}`, '', `${key}`, 'Model settings of gpt-4o:',
    ].join('\n');
    writeHistory(p.root, aiderSession([
      aiderNotice(settings),
      aiderPrompt('/settings'), aiderNotice(settings), aiderNotice('Aider v0.86.2'),
      aiderTurn('Invented request.', 'Invented answer.'),
    ], AIDER_TIME, '--verbose'));

    const report = await run();

    expect(texts()).toContain('Invented answer.');
    expect(heldParts(key, report)).toEqual([]);
  });
});

describe('a key in a line that the reader keeps', () => {
  it('is redacted in a path and in a commit message', async () => {
    writeHistory(p.root, aiderSession([
      aiderPrompt('Invented request.'), aiderAnswer('Invented answer.'), aiderTokens(),
      aiderNotice(`Applied edit to src/${KNOWN_KEY}/a.ts`),
      aiderNotice(`Commit 1a2b3c4 feat: use ${KNOWN_KEY} and set ZQ_API_KEY=${PLAIN_KEY}`),
      aiderNotice(`Commit 2b3c4d5 feat: set ZQ_API_KEY=${PLAIN_KEY}\n\nZQ_API_KEY=${PLAIN_KEY}\n${KNOWN_KEY}`),
    ]));

    const report = await run();

    expect(texts().filter(text => text.startsWith('Applied edit to src/'))).toHaveLength(1);
    expect(texts().filter(text => /^Commit (?:1a2b3c4|2b3c4d5) feat: /u.test(text))).toHaveLength(2);
    expect([heldParts(KNOWN_KEY, report), heldParts(PLAIN_KEY, report)]).toEqual([[], []]);
  });
});

/** The stored session that started at this local time, or an id that no session has. A native id needs the store key. */
const idOf = (time = AIDER_TIME): SessionId => {
  const startedAt = new Date(time.replace(' ', 'T')).toISOString();
  return unwrap(scanAllHeaders(p)).find(header => header.started_at === startedAt)?.session_id ??
    unwrap(sessionIdFor('reader', AIDER, 'not stored'));
};
/** The stored session that holds this text. */
const holding = (text: string): SessionId => ids().find(id => said(id).includes(text)) as SessionId;
const stored = (time?: string): boolean => findHeader(p, idOf(time)).ok;
const events = (id = idOf()): ArchiveEvent[] => (findHeader(p, id).ok
  ? eventsFileText(p, id).split('\n').slice(0, -1).map(line => JSON.parse(line) as ArchiveEvent) : []);
const said = (id = idOf()): string[] => events(id).map(event => event.text);
function side(id = idOf()): SideFile {
  const found = unwrap(readSideFile(p, unwrap(pathsForHeader(unwrap(findHeader(p, id))))));
  if (found.state !== 'known') throw new Error(found.state);
  return found.side;
}
/** Each event and each mark of all stored sessions. The key of an event is of one project, so it is not here. */
const held = (): unknown => ids().toSorted().map(id => ({
  id, undone: side(id).undone, events: events(id).map(({ seq, kind, text }) => [seq, kind, text]),
}));
const history = (): string => join(p.root, HISTORY_FILE);
/** The ids of the sessions whose rows were asked for. */
let asked: string[];
const watched = (): AgentReader => {
  const reader = AGENT_READERS.find(one => one.agent === AIDER) as AgentReader;
  return { ...reader, source: (session, key, owner) => { asked.push(session.id); return reader.source(session, key, owner); } };
};
const turn = aiderTurn('Invented request.', 'Invented answer.');
const first = aiderSession([turn]);
const next = aiderSession([aiderTurn('Invented next.', 'Invented next answer.')], '2026-12-29 09:10:00');

describe('the scan of an Aider history', () => {
  beforeEach(() => {
    asked = [];
  });

  it('stores each session once, and reads only the one that text was added to', async () => {
    writeHistory(p.root, first, next);
    utimesSync(history(), new Date(0), new Date(0));
    const one = await run({ readers: [watched()] });
    const two = await run({ readers: [watched()] });

    const times = (): string[] => asked.map(id => id.slice(0, AIDER_TIME.length));
    expect([one.added, two.added, times()]).toEqual([4, 0, ['2026-12-29 09:10:00', '2026-12-29 09:00:00']]);
    // The archive writes nothing to the file.
    expect([statSync(history()).mtimeMs, readFileSync(history(), 'utf8')]).toEqual([0, first + next]);

    asked = [];
    writeHistory(p.root, aiderTurn('Invented third.', 'Invented third answer.'));

    expect([(await run({ readers: [watched()] })).added, times()]).toEqual([2, ['2026-12-29 09:10:00']]);
    expect([side().undone, one.agents['aider']?.stored]).toEqual([[], 2]);
  });

  it('reads a changed session in a look between the full scans', async () => {
    writeHistory(p.root, first);
    await run();
    writeHistory(p.root, aiderTurn('Invented later.', 'Invented later answer.'));

    expect((await run({ knownOnly: true })).added).toBe(2);
  });

  it('adds no event and marks nothing in a second read of all of it', async () => {
    writeHistory(p.root, first);
    await run();
    const before = held();
    // A changed version of the file gives a read of each session.
    utimesSync(history(), new Date(), new Date());
    writeHistory(p.root, next);
    await run();

    expect([(held() as unknown[]).length, said(), side().undone]).toEqual([2, ['Invented request.', 'Invented answer.'], []]);
    expect(held()).toEqual(expect.arrayContaining(before as unknown[]));
  });

  it('gives, after each byte prefix of a history, the events of one read of the whole', { timeout: 240_000 }, async () => {
    const whole = Buffer.from(aiderSession([
      aiderPrompt('Do é.\n\nNow.'),
      aiderAnswer('<think>\nhm\n</think>\n\nOne.\n\n> q\n\nTwo.'),
      aiderNotice('Tokens: 1 sent, 2 cost.\nCost: $1.'), aiderNotice('Commit 1a2b3c4 f: a\nbody'),
      aiderAnswer('Three.'), aiderTokens(),
    ]) + aiderSession([aiderTurn('/ask why', 'Four.')], '2026-12-29 09:10:00'));
    writeFileSync(history(), whole);
    await run();
    // Each store has a key of its own, so the ids of two stores differ.
    const content = (): string[] => (held() as { id: string }[]).map(({ id: _, ...rest }) => JSON.stringify(rest)).toSorted();
    const once = content();
    const marks = (): unknown => ids().map(id => side(id).undone);
    expect(marks()).toEqual([[], []]);
    rmSync(p.root, { recursive: true, force: true });
    p = unwrap(checkActiveProject(installedRoot(true)));
    unwrap(repairAtStart(p));
    runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
    unwrap(coverNewAgents(p, 'hook', { table: TABLE, clock: () => Date.parse(SINCE) }));

    for (let length = 1; length <= whole.length; length += 1) {
      writeFileSync(history(), whole.subarray(0, length));
      await run();
    }

    expect(content()).toEqual(once);
    expect(marks()).toEqual([[], []]);
    expect(said().length).toBeGreaterThan(4);
  });

  it('never gives a wrong event while a second program adds to the file', { timeout: 120_000 }, async () => {
    const turns = Array.from({ length: 6 }, (_, n) => aiderTurn(`Invented request ${n}.`, `Invented answer ${n}.\n\nMore.`));
    const whole = turns.flatMap((_, n) => [`Invented request ${n}.`, `Invented answer ${n}.\n\nMore.`]);
    const text = join(outside, 'text');
    writeFileSync(text, aiderSession(turns));
    const writer = fileURLToPath(new URL('../../../tests/helpers/history-writer.ts', import.meta.url));
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', writer, history(), text],
      { stdio: 'pipe', timeout: 60_000, killSignal: 'SIGKILL' });
    const closed = once(child, 'close');
    const seen = new Set<number>();
    try {
      await once(child.stdout, 'data');
      for (let tries = 0; tries < 60; tries += 1) {
        await new Promise(resolve => setTimeout(resolve, 10));
        await run();
        if (!stored()) continue;
        seen.add(said().length);
        expect(said()).toEqual(whole.slice(0, said().length));
        expect(side().undone).toEqual([]);
      }
    } finally {
      child.stdin.end();
      await closed;
    }

    await run();

    expect([seen.size > 0, said(), side().undone]).toEqual([true, whole, []]);
  });

  it('keeps the text of a session that a hand cut from the file, and marks a part that it cut', async () => {
    writeHistory(p.root, first, next);
    await run();

    writeFileSync(history(), aiderSession([aiderTurn('Invented request.', 'Invented other answer.')]));
    await run();

    expect(said()).toEqual(['Invented request.', 'Invented answer.', 'Invented other answer.']);
    expect([side().undone, said(idOf('2026-12-29 09:10:00')), side(idOf('2026-12-29 09:10:00')).undone])
      .toEqual([[[2, 2]], ['Invented next.', 'Invented next answer.'], []]);
  });

  it('keeps the mark of a stored answer when a later answer of the turn has an end tag with no start', async () => {
    writeHistory(p.root, aiderStart(), aiderCommand(), aiderPrompt('Invented request.'),
      aiderAnswer('<think>\nInvented thought.\n</think>\n\nInvented first answer.'), aiderTokens());
    await run();
    expect(said()).toContain('Invented first answer.');

    writeHistory(p.root, aiderAnswer('Invented more thought.\n</think>\n\nInvented second answer.'), aiderTokens());
    await run();

    expect(said().filter(text => text.startsWith('Invented')))
      .toEqual(['Invented request.', 'Invented first answer.', 'Invented second answer.']);
    expect([said().join().includes('thought'), side().undone]).toEqual([false, []]);
  });

  it('keeps the event of a later row when a row before it is a dropped copy', async () => {
    const plan = 'Invented plan.';
    writeHistory(p.root, aiderSession([
      aiderTurn('Invented request.', plan), aiderPrompt(plan), aiderAnswer('Invented edit.'), aiderTokens(),
      aiderTurn(plan + ' Again.', 'Invented end.'),
    ]));
    await run();
    const before = held();

    writeHistory(p.root, aiderTurn('Invented last.', 'Invented last answer.'));
    await run();

    expect(said()).toEqual([
      'Invented request.', plan, 'Invented edit.', `${plan} Again.`, 'Invented end.', 'Invented last.',
      'Invented last answer.',
    ]);
    expect([side().undone, (before as unknown[]).length]).toEqual([[], 1]);
  });

  it('forgets one session of the file for good, and reads the others', async () => {
    writeHistory(p.root, first, next);
    await run();
    unwrap(forgetSessions(p, [idOf()]));
    writeHistory(p.root, aiderTurn('Invented third.', 'Invented third answer.'));

    await run();

    expect([stored(), said(idOf('2026-12-29 09:10:00')).length]).toEqual([false, 4]);
  });

  it('forgets a session again that came back after the state file was lost', async () => {
    writeHistory(p.root, first);
    await run();
    const before = idOf();
    unwrap(forgetSessions(p, [before]));
    rmSync(join(p.root, STATE_PATH));
    unwrap(repairAtStart(p));
    await run();
    const back = ids();
    expect([back.length, back.includes(before), texts().includes('Invented request.')]).toEqual([1, false, true]);

    unwrap(forgetSessions(p, back));
    await run();

    expect([ids(), everything().includes('Invented request')]).toEqual([[], false]);
  });

  it('stores no value of the env file from an answer', async () => {
    writeHistory(p.root, aiderSession([aiderTurn(`Gate ${CONTROL}.`, `.env\n\`\`\`\nKEY=${VALUE}\n\`\`\``)]));

    await run();

    expect([everything().includes(CONTROL), everything().includes(VALUE)]).toEqual([true, false]);
  });

  it('stores no line of the output of /git, /lint, /map and /paste as an answer', async () => {
    const env = `diff --git a/.env b/.env\n@@ -1 +1 @@\n-KEY=${VALUE}  \n+KEY=${VALUE}\n\n> KEY=${VALUE}\nKEY=${VALUE}`;
    const code = `src/a.ts:1: error\n\n  1| const a = "${VALUE}";\n  2| ${VALUE}`;
    const commands = [
      ['/git show HEAD:.env', aiderNotice(env)], ['/git diff', aiderNotice(env)], ['/lint', aiderNotice(code)],
      ['/map', aiderNotice(`Here are summaries:\n\nsrc/a.ts:\n│const a = ${VALUE}\n⋮`)],
      ['/paste', `${aiderNotice(env)}${aiderAnswer(`Invented paste answer ${VALUE}.`)}${aiderTokens()}`],
    ].map(([command = '', output = '']) => `${aiderPrompt(command)}${output}`);
    writeHistory(p.root, aiderSession([...commands, turn]));

    await run();

    expect(said()).toEqual(['/git show HEAD:.env', '/git diff', '/lint', '/map', '/paste', 'Invented request.', 'Invented answer.']);
  });
});

describe('the work folders of an Aider project', () => {
  it('stores the sessions of one second in two work folders, and keeps them when a folder goes', async () => {
    const tree = join(outside, 'tree');
    runGit(p.root, ['worktree', 'add', '--detach', tree]);
    writeHistory(p.root, first);
    writeHistory(tree, aiderSession([aiderTurn('Invented other.', 'Invented other answer.')]));
    await run();
    const before = held();

    runGit(p.root, ['worktree', 'remove', '--force', tree]);
    const after = await run();

    expect([(before as unknown[]).length, after.added, said(holding('Invented other.'))])
      .toEqual([2, 0, ['Invented other.', 'Invented other answer.']]);
    expect(held()).toEqual(before);
  });

  it('stores a copy of the file in another work folder no second time', async () => {
    const tree = join(outside, 'tree');
    runGit(p.root, ['worktree', 'add', '--detach', tree]);
    writeHistory(p.root, first);
    writeHistory(tree, first);

    const report = await run();

    expect([ids(), report.agents['aider']?.stored]).toEqual([[idOf()], 1]);
  });

  const long = aiderSession([
    aiderTurn('Invented first long request.', 'Invented first answer.'),
    aiderTurn('Invented second long request.', 'Invented second answer.'),
  ]);
  /** Fewer than two long prompts, so the held list of `forget` can not know it: only its id stops it. */
  const short = aiderSession([aiderTurn('Invented first.', 'Invented second answer.')]);
  const gone = (): void => rmSync(history());

  it.each<readonly [string, string, () => void]>([
    ['beside the file of the main checkout', long, () => undefined],
    ['with the file of the main checkout gone', long, gone],
    ['with one short prompt and the file of the main checkout gone', short, gone],
  ])('does not bring a forgotten session back from a copy of the file in another work folder, %s', async (_name, text, then) => {
    writeHistory(p.root, text);
    await run();
    expect(ids()).toHaveLength(1);
    unwrap(forgetSessions(p, [idOf()]));
    const tree = join(outside, 'tree');
    runGit(p.root, ['worktree', 'add', '--detach', tree]);
    writeHistory(tree, text);
    then();

    await run();

    expect([ids(), everything().includes('Invented first'), everything().includes('Invented second')])
      .toEqual([[], false, false]);
  });

  const addTree = (name = 'tree'): string => {
    const tree = join(outside, name);
    runGit(p.root, ['worktree', 'add', '--detach', tree]);
    return tree;
  };
  const times = (words: string): number => ids().flatMap(id => said(id)).filter(text => text === words).length;
  const marks = (): unknown[] => ids().flatMap(id => side(id).undone);

  it('stores nothing a second time after a move of a linked work folder', async () => {
    const tree = addTree();
    writeHistory(tree, first);
    await run();
    runGit(p.root, ['worktree', 'move', tree, join(outside, 'moved')]);

    await run();

    expect([times('Invented request.'), times('Invented answer.'), ids().length]).toEqual([1, 1, 1]);
  });

  it('does not bring a forgotten session back after a move of a linked work folder', async () => {
    const tree = addTree();
    writeHistory(tree, first);
    await run();
    unwrap(forgetSessions(p, ids()));
    runGit(p.root, ['worktree', 'move', tree, join(outside, 'moved')]);

    await run();

    expect(ids()).toEqual([]);
  });

  it('stores nothing a second time when the main file goes and a work folder has a copy of it', async () => {
    const tree = addTree();
    writeHistory(p.root, first);
    writeHistory(tree, first);
    await run();
    expect(times('Invented request.')).toBe(1);
    gone();

    await run();

    expect([times('Invented request.'), times('Invented answer.'), ids().length]).toEqual([1, 1, 1]);
  });

  it('stores a copy in two linked work folders one time', async () => {
    writeHistory(addTree(), first);
    writeHistory(addTree('second'), first);

    await run();

    expect([times('Invented request.'), times('Invented answer.'), ids().length]).toEqual([1, 1, 1]);
  });

  it('keeps two sessions of one second apart when a hand removes the first one', async () => {
    const second = aiderSession([aiderTurn('Invented second request.', 'Invented second answer.')]);
    writeHistory(p.root, first, second);
    await run();
    writeFileSync(history(), second);

    await run();

    expect([times('Invented second request.'), marks(), ids().length]).toEqual([1, [], 2]);
  });

  /** Store the main file and the file of a work folder, then look again while the main file can not be read. */
  async function withoutMain(main: string, copy: string): Promise<void> {
    const tree = addTree();
    writeHistory(p.root, main);
    writeHistory(tree, copy);
    await run();
    chmodSync(history(), 0o000);
    // A changed copy gives a read of the session that it holds.
    utimesSync(join(tree, HISTORY_FILE), new Date(), new Date());
    await run();
    chmodSync(history(), 0o600);
    await run();
  }

  it('marks nothing and stores no row two times while the main file can not be read, with an older copy', async () => {
    await withoutMain(aiderSession([turn, aiderTurn('Invented later.', 'Invented later answer.')]), first);

    expect([times('Invented request.'), times('Invented later.'), marks(), ids().length]).toEqual([1, 1, [], 1]);
  });

  it('stores no row two times while the main file can not be read, with another text of the same second', async () => {
    await withoutMain(first, aiderSession([aiderTurn('Invented request.', 'Invented other answer.')]));

    expect([times('Invented answer.'), times('Invented other answer.'), marks(), ids().length]).toEqual([1, 1, [], 2]);
  });

  it('adds nothing after the main checkout got a new name', async () => {
    writeHistory(p.root, first);
    await run();
    const moved = `${p.root}-renamed`;
    renameSync(p.root, moved);
    p = unwrap(checkActiveProject(moved));

    const report = await run();

    expect([report.added, ids(), side().undone]).toEqual([0, [idOf()], []]);
  });
});

describe('a history file that is not read', () => {
  const refusals = (report: ScanReport): unknown => [report.added, ids(), report.refused?.['aider']];

  it('is one that Git tracks', async () => {
    writeHistory(p.root, first);
    runGit(p.root, ['add', '--force', HISTORY_FILE]);

    expect(refusals(await run())).toEqual([0, [], 1]);
  });

  it('is one that Git tracks after its sessions were stored: nothing is added and nothing is marked', async () => {
    writeHistory(p.root, first);
    await run();
    const before = held();
    runGit(p.root, ['add', '--force', HISTORY_FILE]);
    writeHistory(p.root, next);

    expect(refusals(await run())).toEqual([0, [idOf()], 1]);
    expect(held()).toEqual(before);
  });

  it('is one of another repository that now stands in the place of a work folder', async () => {
    const tree = join(outside, 'tree');
    runGit(p.root, ['worktree', 'add', '--detach', tree]);
    rmSync(join(tree, '.git'));
    runGit(tree, ['init']);
    writeHistory(tree, first);

    expect(refusals(await run())).toEqual([0, [], 1]);
  });

  it('is a link', async () => {
    writeHistory(outside, first);
    symlinkSync(join(outside, HISTORY_FILE), history());

    expect(refusals(await run())).toEqual([0, [], 1]);
  });

  it('is one of which Git gives no answer, and no count says 0', async () => {
    writeHistory(p.root, first);
    git.silent = true;

    const report = await run();

    expect([report.added, ids(), report.agents['aider'], report.refused?.['aider']]).toEqual([0, [], undefined, 1]);
  });

  it('is one of a project with no Git', async () => {
    rmSync(p.root, { recursive: true, force: true });
    p = unwrap(checkActiveProject(installedRoot(false)));
    unwrap(repairAtStart(p));
    unwrap(coverNewAgents(p, 'hook', { table: TABLE, clock: () => Date.parse(SINCE) }));
    writeHistory(p.root, first);

    expect(refusals(await run())).toEqual([0, [], 1]);
  });

  it('is one over the limit, and no count says 0', async () => {
    writeFileSync(history(), Buffer.alloc(0));
    truncateSync(history(), 64 * 1024 * 1024 + 1);

    const report = await run();

    expect([report.added, ids(), report.agents['aider']]).toEqual([0, [], undefined]);
  });

  it('gets no read, no write and no line while Aider is not active', async () => {
    writeHistory(p.root, first);
    utimesSync(history(), new Date(0), new Date(0));
    const reader = AGENT_READERS.find(one => one.agent === AIDER) as AgentReader;
    let looked = 0;
    const spy: AgentReader = {
      ...reader,
      list: (places, limits, key) => { looked += 1; return reader.list(places, limits, key); },
      projectPlaces: (places, scope) => { looked += 1; return reader.projectPlaces!(places, scope); },
    };
    unwrap(coverNewAgents(p, 'hook', { table: CLAUDE_ONLY, clock: () => Date.parse(SINCE) }));

    const report = await run({ table: CLAUDE_ONLY, readers: [spy] });

    expect([looked, report.added, ids(), existsSync(join(p.root, '.archive', 'archive', 'errors.log'))])
      .toEqual([0, 0, [], false]);
    expect([statSync(history()).mtimeMs, readFileSync(history(), 'utf8')]).toEqual([0, first]);
  });
});

describe('the start of an Aider session and the decision', () => {
  it.each([
    // Local time reads as 10:00 UTC, and the start in UTC is 3 hours before the decision.
    ['west of UTC', 'America/New_York', '2026-12-29 05:00:00', '2026-12-29 09:00:00'],
    // Local time reads as 05:00 UTC, which is before the decision.
    ['east of UTC', 'Asia/Tokyo', '2026-12-29 14:00:00', '2026-12-29 18:00:00'],
  ])('%s, takes the earlier reading, so an older session waits', async (_name, tz, older, newer) => {
    process.env['TZ'] = tz;
    writeHistory(p.root, aiderSession([turn], older), aiderSession([turn], newer));

    const report = await run();

    expect([stored(older), stored(newer), report.agents['aider']?.waiting]).toEqual([false, true, 1]);
  });
});
