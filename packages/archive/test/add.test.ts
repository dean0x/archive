import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES, err, ok, parseSessionId } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, SessionId, SideFile } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROJECT_ID, initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { linearRunner } from '../../../tests/helpers/agent-session.js';
import type { FormSpec } from '../../../tests/helpers/form-source.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { ADD_DAY_BYTES, ADD_DAY_SESSIONS, ADD_REFUSALS, HELD_REFUSALS, addSession, letInSession } from '../src/agents/add.js';
import type { AddOptions, AddReport, LetInOptions, LetInReport } from '../src/agents/add.js';
import { readCache, writeCache } from '../src/agents/cache.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { parsePublicForm } from '../src/agents/public-form.js';
import type { RootCache } from '../src/capture/source-root.js';
import type { SpawnFunction } from '../src/capture/spawn.js';
import { wakeRaised } from '../src/agents/wake.js';
import { forgetSessions } from '../src/forget.js';
import { storePath } from '../src/guards.js';
import { checkActiveProject } from '../src/project.js';
import type { ThreadRunner } from '../src/redact/runner.js';
import { LISTED_FILE_DROP, NO_CALL_DROP } from '../src/redact/secret-files.js';
import { readSideFile } from '../src/store/agent-file.js';
import { findHeader } from '../src/store/headers.js';
import { appendHeld } from '../src/store/held.js';
import { AGENTS_CACHE_PATH, AGENTS_PATH, HELD_PATH, pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';
import { readState, writeState } from '../src/store/state.js';
import { appendTombstone } from '../src/store/tombstones.js';

// The child of the crash tests runs the built package: run `npm run build` first.
const ingestChild = fileURLToPath(new URL('../../../tests/helpers/ingest-child.ts', import.meta.url));
const AT = '2026-12-29T09:00:00Z';
const NOW = Date.parse('2026-12-29T12:00:00Z');
const TODAY = '2026-12-29';

let p: ProjectRef;
let made = 0;
let closed = 0;
const others: string[] = [];

const makeRunner = (): ThreadRunner => {
  made += 1;
  return { redact: linearRunner.redact, close: () => { closed += 1; }, spent: () => false };
};

beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot()));
  made = 0;
  closed = 0;
});
afterEach(() => {
  rmSync(p.root, { recursive: true });
  for (const dir of others.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Line = Readonly<Record<string, unknown>>;
const prompt = (text: string, more: Line = {}): Line => ({ kind: 'prompt', text, ...more });
const answer = (text: string, more: Line = {}): Line => ({ kind: 'answer', text, ...more });
const call = (callId: string, input: unknown = { command: 'ls src' }, more: Line = {}): Line =>
  ({ kind: 'tool_call', tool: 'shell', call: callId, input, ...more });
const result = (callId: string, text = 'index.ts', more: Line = {}): Line => ({ kind: 'tool_result', call: callId, text, ...more });

interface Send {
  readonly session?: string;
  readonly folder?: string;
  readonly agent?: string;
}

const bytesOf = (rows: readonly Line[], send: Send = {}): Buffer => Buffer.from(
  [{ archive: 1, agent: send.agent ?? 'my-agent', session: send.session ?? 'run-42', folder: send.folder ?? p.root }, ...rows]
    .map(row => `${JSON.stringify(row)}\n`).join(''),
);

const add = (rows: readonly Line[], send: Send = {}, options: Partial<AddOptions> = {}): Promise<AddReport> =>
  addSession(p, bytesOf(rows, send), { env: {}, makeRunner, clock: () => NOW, ...options });

const stored = (added: number, known: number): Partial<AddReport> => ({ outcome: 'stored', added, known });
const refused = (code: string, detail: string): Partial<AddReport> => ({ outcome: 'refused', code, detail, partial: false }) as Partial<AddReport>;

const idOf = (session = 'run-42'): SessionId =>
  unwrap(sessionIdFor('add', 'my-agent' as Parameters<typeof sessionIdFor>[1], session));

function events(session = 'run-42'): ArchiveEvent[] {
  const header = unwrap(findHeader(p, idOf(session)));
  const file = storePath(p, unwrap(pathsForHeader(header)).events);
  return readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line) as ArchiveEvent);
}
const texts = (session = 'run-42'): string[] => events(session).map(event => event.text);
const header = (session = 'run-42') => unwrap(findHeader(p, idOf(session)));
const isStored = (session = 'run-42'): boolean => findHeader(p, idOf(session)).ok;

function side(session = 'run-42'): SideFile {
  const record = unwrap(readSideFile(p, unwrap(pathsForHeader(header(session)))));
  if (record.state !== 'known') throw new Error(record.state);
  return record.side;
}

const everything = (): Record<string, string> => snapshot(p.root);
const cache = () => unwrap(readCache(p));
const counted = () => cache().add;
const heldIds = (): string[] => {
  const path = storePath(p, AGENTS_CACHE_PATH);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { held: string[] }).held : [];
};
const seed = (count: { sessions?: number; bytes?: number; day?: string }): void => {
  writeFileSync(storePath(p, AGENTS_CACHE_PATH), `${JSON.stringify({
    v: 1, stamp: null, folders: [], sessions: {}, held: [],
    add: { day: count.day ?? TODAY, sessions: count.sessions ?? 0, bytes: count.bytes ?? 0 },
  })}\n`, { mode: 0o600 });
};
const managed = (): void => writeFileSync(join(p.root, NAMES.dataDir, NAMES.project), `${JSON.stringify({
  schema: 1, project_id: PROJECT_ID, created_at: '2026-12-14T00:00:00Z', remote: null, managed: true,
})}\n`);
const decision = (content: string): void => writeFileSync(storePath(p, AGENTS_PATH), content, { mode: 0o600 });

/** The full example of the design, with the folder of the test. */
const EXAMPLE: readonly Line[] = [
  prompt('Use tabs in this project.', { id: 'm1', time: AT, typed: true }),
  call('c1', { command: 'ls src' }, { time: '2026-12-29T09:00:04Z' }),
  result('c1', 'index.ts\nserver.ts'),
  answer('I changed the two files to tabs.', { id: 'm2', time: '2026-12-29T09:00:20Z' }),
];

describe('a send', () => {
  it('stores the rows as a session of an added agent', async () => {
    expect(await add(EXAMPLE)).toEqual({ ...stored(4, 0), sessionId: idOf(), cut: null });

    expect(events().map(event => [event.kind, event.tool, event.text])).toEqual([
      ['system', null, 'Use tabs in this project.'],
      ['tool_use', 'shell', '{"command":"ls src"}'],
      ['tool_result', 'shell', 'index.ts\nserver.ts'],
      ['assistant', null, 'I changed the two files to tabs.'],
    ]);
    expect(side()).toMatchObject({ way: 'add', agent: 'my-agent', reader: null, prompts: [[1, 1, 'claimed']] });
    expect(header()).toMatchObject({ title: 'Use tabs in this project.', cwd_rel: '.', started_at: '2026-12-29T09:00:00.000Z' });
    expect([made, closed]).toEqual([1, 1]);
    expect(existsSync(storePath(p, AGENTS_PATH))).toBe(false);
  });

  it('adds nothing and writes no file for the same lines again', async () => {
    await add(EXAMPLE);
    const before = everything();

    expect(await add(EXAMPLE)).toMatchObject(stored(0, 4));
    expect(everything()).toEqual(before);
  });

  it('counts the lines of the input, not the stored pieces', async () => {
    const long = 'word '.repeat(1_600);
    expect(long).toHaveLength(8_000);

    expect(await add([prompt(long)])).toMatchObject(stored(1, 0));
    expect(events()).toHaveLength(4);
    expect(texts().join('')).toBe(long);
    expect(await add([prompt(long)])).toMatchObject(stored(0, 1));
  });

  it('names a cut last line and stores the lines before it', async () => {
    const bytes = Buffer.concat([bytesOf([prompt('first')]), Buffer.from('{"kind":')]);

    expect(await addSession(p, bytes, { env: {}, makeRunner })).toMatchObject({ ...stored(1, 0), cut: 3 });
  });

  it('stores a new line with no time after the last stored time', async () => {
    await add([prompt('first', { id: 'a', time: AT })]);

    await add([prompt('second', { id: 'b' })]);

    expect(events().map(event => event.ts)).toEqual(['2026-12-29T09:00:00.000Z', '2026-12-29T09:00:00.000Z']);
    expect(side().estimated).toEqual([[2, 2]]);
  });
});

describe('a refusal', () => {
  const gone = (): string => join(p.root, 'not-there', 'below');
  const other = (): string => {
    const root = initializedRoot();
    others.push(root);
    return root;
  };

  /** The report and true if the whole project folder stayed as it was. */
  async function unchanged(send: () => Promise<AddReport>): Promise<[AddReport, boolean]> {
    const before = everything();
    const report = await send();
    return [report, JSON.stringify(everything()) === JSON.stringify(before)];
  }

  it('refuses a call inside the archive', async () => {
    const [report, same] = await unchanged(() => add(EXAMPLE, {}, { env: { [NAMES.internalEnv]: '1' } }));

    expect([report, same]).toEqual([refused('NOT_ACTIVE', ADD_REFUSALS.internal), true]);
  });

  it('refuses a broken form with its line and field', async () => {
    const [report, same] = await unchanged(() => add([prompt('a'), prompt('b', { time: 'now' })]));

    expect([report, same]).toEqual([refused('BAD_INPUT', 'line 3, field "time": not a UTC time'), true]);
  });

  it('refuses a form over a limit with the code for a large input', async () => {
    const [report, same] = await unchanged(() => add([prompt('x'.repeat(300_000))]));

    expect([report, same]).toEqual([refused('INPUT_TOO_LARGE', 'line 2: the line is over 256 KiB'), true]);
  });

  it('refuses a session line with no other line', async () => {
    const [report, same] = await unchanged(() => add([]));

    expect([report, same]).toEqual([refused('BAD_INPUT', 'line 1: no line after the session line'), true]);
  });

  it.each([
    ['another project', () => other(), ADD_REFUSALS.otherFolder],
    ['a folder that is gone', () => gone(), ADD_REFUSALS.goneFolder],
    ['a path that is not absolute', () => 'shop', ADD_REFUSALS.otherFolder],
  ])('refuses %s as the folder', async (_name, folder, detail) => {
    const given = folder();
    const [report, same] = await unchanged(() => add(EXAMPLE, { folder: given }));

    expect([report, same]).toEqual([refused('BAD_INPUT', detail), true]);
  });

  it('refuses a folder for which Git gives no answer', async () => {
    const roots: RootCache = new Map([[p.root, err('GIT_FAILED')]]);
    const [report, same] = await unchanged(() => add(EXAMPLE, {}, { roots }));

    expect([report, same]).toEqual([refused('GIT_FAILED', ADD_REFUSALS.noGit), true]);
  });

  it('refuses a managed project', async () => {
    managed();
    const [report, same] = await unchanged(() => add(EXAMPLE));

    expect([report, same]).toEqual([refused('NOT_ACTIVE', ADD_REFUSALS.managed), true]);
  });

  it('refuses a damaged decision file', async () => {
    decision('{"v":1,');
    const [report, same] = await unchanged(() => add(EXAMPLE));

    expect([report, same]).toEqual([refused('UNTRUSTED_FILE', ADD_REFUSALS.damaged), true]);
  });

  it('refuses an agent that the person has turned off', async () => {
    decision('{"v":1,"agents":{},"off":["my-agent"]}\n');
    const [report, same] = await unchanged(() => add(EXAMPLE));

    expect([report, same]).toEqual([refused('NOT_ACTIVE', ADD_REFUSALS.off), true]);
  });

  it('takes a decision file that turns off another agent', async () => {
    decision('{"v":1,"agents":{},"off":["codex"]}\n');

    expect(await add(EXAMPLE)).toMatchObject(stored(4, 0));
  });

  it('refuses a session with a tombstone', async () => {
    await add(EXAMPLE, { session: 'other-run' });
    unwrap(appendTombstone(p, { sessionId: idOf(), reason: 'forget', deletedAt: AT }));
    const [report, same] = await unchanged(() => add(EXAMPLE));

    expect([report, same]).toEqual([refused('BAD_INPUT', ADD_REFUSALS.forgotten), true]);
  });
});

describe('a second send of a stored session', () => {
  const first = [prompt('first words'), answer('done')];

  it('is refused with new lines, a line with no id and another first line, before a write', async () => {
    await add(first);
    const before = everything();

    const report = await add([prompt('yes', { id: 'm3' }), answer('again')]);

    expect(report).toEqual(refused('BAD_INPUT', ADD_REFUSALS.unsafe));
    expect(everything()).toEqual(before);
  });

  it('is stored if each line has an id or a call', async () => {
    await add(first);

    expect(await add([prompt('yes', { id: 'm3' }), call('c9')])).toMatchObject(stored(2, 0));
    expect(texts()).toEqual(['first words', 'done', 'yes', '{"command":"ls src"}']);
  });

  it('is stored from the first line with no id at all, and equal lines stay', async () => {
    await add([prompt('yes'), prompt('yes')]);

    expect(await add([prompt('yes'), prompt('yes'), prompt('yes')])).toMatchObject(stored(1, 2));
    expect(texts()).toEqual(['yes', 'yes', 'yes']);
  });

  it('is taken with no new line, also with no id and another first line', async () => {
    await add(first);

    expect(await add([answer('done')])).toMatchObject(stored(0, 1));
  });

  it('keeps the marks, the title and the counts when it holds only new lines', async () => {
    await add([prompt('first words', { id: 'a' }), result('lost', 'x', { id: 'r' })]);
    expect(side().dropped.results_without_call).toBe(1);

    await add([prompt('second words', { id: 'b' }), result('gone', 'y', { id: 's' })]);

    expect(side().prompts).toEqual([[1, 1, 'claimed'], [3, 1, 'claimed']]);
    expect(side().dropped.results_without_call).toBe(2);
    expect(header().title).toBe('first words');
    const source = unwrap(pathsForHeader(header())).source;
    expect(JSON.parse(readFileSync(storePath(p, source), 'utf8')).unknown_entries).toBe(2);
  });

  it('counts each drop one time after a full send', async () => {
    await add([prompt('first words', { id: 'a' }), result('lost', 'x', { id: 'r' })]);
    await add([result('gone', 'y', { id: 's' })]);
    const before = everything();

    const report = await add([prompt('first words', { id: 'a' }), result('lost', 'x', { id: 'r' }), result('gone', 'y', { id: 's' })]);

    expect(report).toMatchObject(stored(0, 3));
    expect(side().dropped.results_without_call).toBe(2);
    expect(everything()).toEqual(before);
  });

  it.each([
    ['clean', { command: 'ls src' }, 'index.ts'],
    ['of a secret file', { command: 'cat .env' }, LISTED_FILE_DROP],
  ])('gives a result the verdict of a call %s of an earlier send', async (_name, input, text) => {
    const made = call('c1', input);
    await add([prompt('first words', { id: 'a' }), made]);
    await add([prompt('more', { id: 'b' })]);

    expect(await add([result('c1', 'index.ts', { id: 'r' })])).toMatchObject(stored(1, 0));
    expect(texts().at(-1)).toBe(text);

    const full = [prompt('first words', { id: 'a' }), made, prompt('more', { id: 'b' }), result('c1', 'index.ts', { id: 'r' })];
    expect(await add(full)).toMatchObject(stored(0, 4));
    expect(events()).toHaveLength(4);
  });

  it('keeps the drop of a result that came before its call', async () => {
    const rows = [result('c1', 'early', { id: 'r' }), call('c1')];
    await add(rows);
    expect(texts()[0]).toBe(NO_CALL_DROP);
    const before = everything();

    expect(await add(rows)).toMatchObject(stored(0, 2));
    expect(everything()).toEqual(before);
  });

  it('lets one of two first sends at the same time with other first lines and no id store', async () => {
    const reports = await Promise.all([add([prompt('left words')]), add([prompt('right words')])]);

    expect(reports.map(report => report.outcome).sort()).toEqual(['refused', 'stored']);
    expect(events()).toHaveLength(1);
    expect(counted()).toMatchObject({ sessions: 1 });
  });

  it('adds each new line one time for two equal sends at the same time', async () => {
    await add(first);
    const before = counted()!.bytes;
    const rows = [...first, prompt('more', { id: 'm' }), prompt('most', { id: 'n' })];

    const reports = await Promise.all([add(rows), add(rows)]);

    expect(reports.reduce((sum, report) => sum + (report.outcome === 'stored' ? report.added : 100), 0)).toBe(2);
    expect(events()).toHaveLength(4);
    expect(counted()).toEqual({ day: TODAY, sessions: 1, bytes: before + bytesOf(rows).length });
  });
});

describe('the limits of one UTC day', () => {
  const size = (): number => bytesOf(EXAMPLE).length;

  it('has the limits of the form', () => {
    expect([ADD_DAY_SESSIONS, ADD_DAY_BYTES]).toEqual([200, 64 * 1024 * 1024]);
  });

  it('counts a new session and the bytes of the input', async () => {
    await add(EXAMPLE);

    expect(counted()).toEqual({ day: TODAY, sessions: 1, bytes: size() });
  });

  it('takes the 200th session and refuses the next one, with no write', async () => {
    seed({ sessions: ADD_DAY_SESSIONS - 1 });
    expect(await add(EXAMPLE)).toMatchObject(stored(4, 0));
    const before = everything();

    const report = await add(EXAMPLE, { session: 'next' });

    expect(report).toEqual(refused('INPUT_TOO_LARGE', ADD_REFUSALS.dayLimit));
    expect(everything()).toEqual(before);
  });

  it('takes new lines of a stored session at the limit of sessions, and a send with nothing new', async () => {
    await add(EXAMPLE);
    seed({ sessions: ADD_DAY_SESSIONS });

    expect(await add([prompt('more', { id: 'm9' })])).toMatchObject(stored(1, 0));
    const before = everything();
    expect(await add(EXAMPLE)).toMatchObject(stored(0, 4));
    expect(everything()).toEqual(before);
  });

  it('takes exactly 64 MiB and refuses one byte more, with no write', async () => {
    seed({ bytes: ADD_DAY_BYTES - size() + 1 });
    const before = everything();
    expect(await add(EXAMPLE)).toEqual(refused('INPUT_TOO_LARGE', ADD_REFUSALS.dayLimit));
    expect(everything()).toEqual(before);

    seed({ bytes: ADD_DAY_BYTES - size() });
    expect(await add(EXAMPLE)).toMatchObject(stored(4, 0));
    expect(counted()).toEqual({ day: TODAY, sessions: 1, bytes: ADD_DAY_BYTES });
  });

  it('starts at zero on another day', async () => {
    seed({ day: '2026-12-28', sessions: ADD_DAY_SESSIONS, bytes: ADD_DAY_BYTES });

    expect(await add(EXAMPLE)).toMatchObject(stored(4, 0));
    expect(counted()).toEqual({ day: TODAY, sessions: 1, bytes: size() });
  });

  it('lets one of two sends at the same time take the last session', async () => {
    seed({ sessions: ADD_DAY_SESSIONS - 1 });

    const reports = await Promise.all([add(EXAMPLE, { session: 'left' }), add(EXAMPLE, { session: 'right' })]);

    expect(reports.map(report => report.outcome).sort()).toEqual(['refused', 'stored']);
    expect([isStored('left'), isStored('right')].filter(Boolean)).toHaveLength(1);
    expect(counted()).toMatchObject({ sessions: ADD_DAY_SESSIONS });
  });

  it('keeps the count when a scan writes the cache', async () => {
    await add(EXAMPLE);

    unwrap(writeCache(p, { sessions: new Map(), folders: [p.root], stamp: AT, listed: new Set() }));

    expect(counted()).toEqual({ day: TODAY, sessions: 1, bytes: size() });
  });
});

describe('a held session', () => {
  // Two messages in a row of a forgotten session hold a new one back.
  const OLD: readonly Line[] = [
    prompt('please never deploy on a friday evening'), prompt('and keep the two release notes short'),
  ];

  async function forgotten(): Promise<void> {
    await add(OLD, { session: 'old-run' });
    unwrap(forgetSessions(p, [idOf('old-run')]));
  }

  it('stores nothing and goes on the held list', async () => {
    await forgotten();
    const count = counted();

    const report = await add([...OLD, answer('ok')]);

    expect(report).toEqual({ outcome: 'held', sessionId: idOf(), cut: null });
    expect(isStored()).toBe(false);
    expect(heldIds()).toEqual([idOf()]);
    expect(counted()).toEqual(count);
    const before = everything();
    expect((await add([...OLD, answer('ok')])).outcome).toBe('held');
    expect(everything()).toEqual(before);
  });

  it('stays on the list when the cache is full', async () => {
    await forgotten();
    await add(OLD);
    const many = new Map(Array.from({ length: 40_000 }, (_, i) =>
      [createHash('sha256').update(String(i)).digest('hex').slice(0, 32), { kind: 'other' } as const]));

    unwrap(writeCache(p, { sessions: many, folders: [], stamp: null, listed: new Set(many.keys()) }));

    expect(heldIds()).toEqual([idOf()]);
  });

  it('is stored after it is let in, and leaves the list', async () => {
    await forgotten();
    await add(OLD);
    unwrap(appendHeld(p, [{ v: 1, let_in: idOf() }]));

    expect(await add(OLD)).toMatchObject(stored(2, 0));
    expect(heldIds()).toEqual([]);
  });
});

describe('a session that is let in', () => {
  const OLD: readonly Line[] = [
    prompt('please never deploy on a friday evening'), prompt('and keep the two release notes short'),
  ];
  const starts: (readonly string[])[] = [];
  const spawn: SpawnFunction = (_command, args, options) => {
    starts.push([...args.slice(1), String(options.env?.[NAMES.startReasonEnv])]);
    return { on: () => undefined, unref: () => undefined } as unknown as ReturnType<SpawnFunction>;
  };
  const entry = '/invented/bin.js';
  const letIn = (id: unknown = idOf(), options: Partial<LetInOptions> = {}): LetInReport =>
    letInSession(p, id as string, { env: {}, entry, spawn, ...options });
  const lines = (): string[] => {
    const path = storePath(p, HELD_PATH);
    return readFileSync(path, 'utf8').trimEnd().split('\n').filter(line => line.includes('let_in'));
  };
  const no = (code: string, detail: string) => ({ outcome: 'refused', code, detail });

  beforeEach(async () => {
    starts.length = 0;
    await add(OLD, { session: 'old-run' });
    unwrap(forgetSessions(p, [idOf('old-run')]));
    expect((await add(OLD)).outcome).toBe('held');
  });

  it('gets one line and starts the worker with the reason command', () => {
    expect(letIn()).toEqual({ outcome: 'let-in', sessionId: idOf(), way: 'add', started: true });

    expect(lines()).toEqual([JSON.stringify({ v: 1, let_in: idOf() })]);
    expect(starts).toEqual([[entry, NAMES.captureWorkerCommand, 'command']]);
    expect(unwrap(wakeRaised(p))).toBe(false);
  });

  it('gets no second line at a second call, and starts the worker again', () => {
    letIn();

    expect(letIn()).toMatchObject({ outcome: 'let-in', started: true });
    expect([lines().length, starts.length]).toEqual([1, 2]);
  });

  it('keeps its line if the worker does not start', () => {
    const failed: SpawnFunction = () => {
      throw new Error('no start');
    };

    expect(letIn(idOf(), { spawn: failed })).toMatchObject({ outcome: 'let-in', started: false });
    expect(lines()).toHaveLength(1);
  });

  it('raises the wake flag for a held session of a reader, so that the next scan reads it', () => {
    const id = unwrap(sessionIdFor('reader', 'codex' as Parameters<typeof sessionIdFor>[1], 'thread-1'));
    unwrap(writeCache(p, {
      sessions: new Map([['b'.repeat(32), {
        kind: 'ours', id, start: AT, from: [], state: 'held', sig: '', cover: '', pass: '',
      }]]),
      folders: [], stamp: null, listed: new Set(),
    }));

    expect(letIn(id)).toMatchObject({ outcome: 'let-in', way: 'reader' });
    expect(unwrap(wakeRaised(p))).toBe(true);
  });

  /** The report, and true if the whole project stayed as it was and no worker started. */
  function unchanged(run: () => LetInReport): [LetInReport, boolean] {
    const before = everything();
    const report = run();
    return [report, JSON.stringify(everything()) === JSON.stringify(before) && starts.length === 0];
  }

  it.each<[string, () => unknown]>([
    ['a prefix', () => idOf().slice(0, 8)],
    ['a native id', () => 'run-42'],
    ['a citation', () => `${idOf()}#1`],
    ['an id of Claude Code', () => '11111111-1111-4111-8111-111111111111'],
    ['a list', () => [idOf()]],
  ])('is refused for %s', (_name, id) => {
    expect(unchanged(() => letIn(id()))).toEqual([no('BAD_INPUT', HELD_REFUSALS.id), true]);
  });

  it('is refused for an id that is not held', () => {
    expect(unchanged(() => letIn(idOf('unknown-run')))).toEqual([no('NOT_FOUND', HELD_REFUSALS.notHeld), true]);
  });

  it('is refused for a session with stored events', async () => {
    const older = readFileSync(storePath(p, AGENTS_CACHE_PATH), 'utf8');
    letIn();
    await add(OLD);
    starts.length = 0;
    // An older cache can still name the session as held.
    writeFileSync(storePath(p, AGENTS_CACHE_PATH), older);

    expect(unchanged(() => letIn())).toEqual([no('BAD_INPUT', HELD_REFUSALS.stored), true]);
  });

  it('is refused for a session with a tombstone', () => {
    unwrap(appendTombstone(p, { sessionId: idOf(), reason: 'forget', deletedAt: AT }));

    expect(unchanged(() => letIn())).toEqual([no('BAD_INPUT', ADD_REFUSALS.forgotten), true]);
  });

  it.each<[string, () => void, string, string, NodeJS.ProcessEnv]>([
    ['inside the archive', () => undefined, 'NOT_ACTIVE', ADD_REFUSALS.internal, { [NAMES.internalEnv]: '1' }],
    ['in a damaged decision', () => decision('{'), 'UNTRUSTED_FILE', ADD_REFUSALS.damaged, {}],
    ['for an agent that is off', () => decision('{"v":1,"agents":{},"off":["my-agent"]}\n'), 'NOT_ACTIVE', ADD_REFUSALS.off, {}],
    ['in a managed project', managed, 'NOT_ACTIVE', ADD_REFUSALS.managed, {}],
  ])('is refused %s', (_name, arrange, code, detail, env) => {
    arrange();

    expect(unchanged(() => letIn(idOf(), { env }))).toEqual([no(code, detail), true]);
  });
});

describe('the redaction thread', () => {
  it('replaces a spent runner and closes each one', async () => {
    const spent: boolean[] = [];
    const runner = (): ThreadRunner => {
      const index = spent.push(false) - 1;
      return {
        redact: (text, cap) => {
          spent[index] = true;
          return linearRunner.redact(text, cap);
        },
        close: () => { closed += 1; },
        spent: () => spent[index]!,
      };
    };

    expect(await add(EXAMPLE, {}, { makeRunner: runner })).toMatchObject(stored(4, 0));
    expect(spent.length).toBeGreaterThan(1);
    expect(closed).toBe(spent.length);
  });

  it('closes the runner of a send that fails, and gives its count back', async () => {
    // The ids pass, so the send is counted before the first prompt fails.
    const runner = (): ThreadRunner => ({
      ...makeRunner(),
      redact: (text, cap) => (text.includes('tabs') ? Promise.resolve(err('IO_ERROR')) : linearRunner.redact(text, cap)),
    });

    expect(await add(EXAMPLE, {}, { makeRunner: runner })).toEqual({
      outcome: 'refused', code: 'IO_ERROR', detail: null, partial: false,
    });
    expect(closed).toBe(1);
    expect(counted()).toEqual({ day: TODAY, sessions: 0, bytes: 0 });
  });
});

describe('a change of the project during a send', () => {
  /** Makes the change before the redaction of the text number `at`. */
  const changing = (at: number, change: () => void) => (): ThreadRunner => {
    let calls = 0;
    return {
      ...makeRunner(),
      redact: (text, cap) => {
        calls += 1;
        if (calls === at) change();
        return linearRunner.redact(text, cap);
      },
    };
  };
  const changes: readonly (readonly [string, () => void])[] = [
    ['the project becomes managed', managed],
    ['the off list names the agent', () => decision('{"v":1,"agents":{},"off":["my-agent"]}\n')],
    ['the decision file is damaged', () => decision('{')],
  ];

  it.each(changes)('stores nothing when %s before the first write', async (_name, change) => {
    expect(await add(EXAMPLE, {}, { makeRunner: changing(1, change) }))
      .toEqual(refused('NOT_ACTIVE', ADD_REFUSALS.inactive));

    expect(isStored()).toBe(false);
  });

  it.each(changes)('stores no second batch when %s after the first one', async (_name, change) => {
    const rows = Array.from({ length: 1_100 }, (_, n) => prompt(`line ${n}`, { id: `m${n}` }));

    const report = await add(rows, {}, { makeRunner: changing(1_050, change) });

    expect(report).toEqual({ ...refused('NOT_ACTIVE', ADD_REFUSALS.inactive), partial: true });
    expect([texts().includes('line 0'), texts().includes('line 1049'), texts().includes('line 1099')])
      .toEqual([true, false, false]);
  });

  it('goes on when the off list names another agent', async () => {
    const other = (): void => decision('{"v":1,"agents":{},"off":["codex"]}\n');

    expect(await add(EXAMPLE, {}, { makeRunner: changing(1, other) })).toMatchObject(stored(4, 0));
  });
});

describe('a stop between two batches', () => {
  // More rows than one batch holds.
  const rows: readonly Line[] = [
    prompt('first words', { time: AT }), call('h1', { command: 'cat .env' }),
    ...Array.from({ length: 1_100 }, (_, i) => answer(`answer ${i}`, { id: `a${i}` })),
    prompt('last words of the run'), result('h1', 'A=1'),
  ];

  /** A first send in a child that kills itself before `step` of its batch number `batch`. */
  function killed(step: string, batch: number) {
    unwrap(repairAtStart(p));
    const parsed = parsePublicForm(bytesOf(rows));
    if (!parsed.ok) throw new Error('not a form');
    const spec: FormSpec = {
      session: {
        agent: parsed.value.agent, way: 'add', nativeId: parsed.value.session, folder: p.root,
        startedAt: { at: AT, exact: true }, productVersion: null, gitBranch: null, copyOf: null, parent: null,
      },
      reader: null, files: { main: parsed.value.rows }, always: true,
    };
    const file = join(p.root, 'spec.json');
    writeFileSync(file, JSON.stringify(spec), { mode: 0o600 });
    const args = ['--disable-warning=ExperimentalWarning', ingestChild, file, 'crash', step, String(batch)];
    const verdict = spawnWithStdin(process.execPath, args, { input: '', cwd: p.root });
    unlinkSync(file);
    return verdict;
  }

  /** What the store holds of the session, without the file times. */
  const state = () => ({
    events: events().map(event => [event.seq, event.kind, event.text, event.source_uid]), side: side(),
    title: header().title, count: header().event_count,
  });

  /** The same send into a new project with the same key. */
  async function oneSend(): Promise<ReturnType<typeof state>> {
    const stopped = p;
    const key = unwrap(readState(p)).hmac_key;
    const root = initializedRoot();
    others.push(root);
    p = unwrap(checkActiveProject(root));
    try {
      unwrap(repairAtStart(p));
      unwrap(writeState(p, { ...unwrap(readState(p)), hmac_key: key }));
      await addSession(p, bytesOf(rows, { folder: p.root }), { env: {}, makeRunner, clock: () => NOW });
      return state();
    } finally {
      p = stopped;
    }
  }

  it.each(['side', 'append', 'source'])('gives the state of one send after a full send again (%s)', async step => {
    expect(killed(step, 2)).toMatchObject({ kind: 'failed', signal: 'SIGKILL' });
    expect(events().length).toBeGreaterThan(0);

    const report = await add(rows);

    expect(report.outcome).toBe('stored');
    expect(state()).toEqual(await oneSend());
  }, 60_000);

  it('gives the prompts their marks again after a lost side file and a stop in the full send', async () => {
    await add(rows.slice(0, 2));
    unlinkSync(storePath(p, unwrap(pathsForHeader(header())).side));
    expect(killed('side', 2)).toMatchObject({ kind: 'failed', signal: 'SIGKILL' });

    await add(rows);

    expect(side().prompts).toEqual([[1, 1, 'claimed'], [1_103, 1, 'claimed']]);
  }, 60_000);

  it('says that a part is stored when a send fails after its first batch', async () => {
    let calls = 0;
    const runner = (): ThreadRunner => ({
      ...makeRunner(),
      redact: (text, cap) => (++calls > 1_050 ? Promise.resolve(err('IO_ERROR')) : Promise.resolve(ok(unwrap(
        { ok: true, value: { text: text.slice(0, cap), truncated: false, redactions: 0 } },
      )))),
    });

    const report = await add(rows, {}, { makeRunner: runner });

    expect(report).toEqual({ outcome: 'refused', code: 'IO_ERROR', detail: null, partial: true });
    expect(parseSessionId(header().session_id).ok).toBe(true);
    expect(await add(rows)).toMatchObject({ outcome: 'stored' });
    expect(events()).toHaveLength(rows.length);
  }, 60_000);
});
