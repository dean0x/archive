import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SIDE_LIST_MAX, err, ok } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, SessionId, SideFile } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agentSession, agentSource, called, gone, linearRunner, replied, resulted, said,
} from '../../../tests/helpers/agent-session.js';
import type { AgentSpec, Said } from '../../../tests/helpers/agent-session.js';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import type { ForgetSelection } from '../src/agents/copies.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { ingestSession } from '../src/agents/ingest.js';
import type { FormRow } from '../src/agents/form.js';
import { forgetSessions, planForget } from '../src/forget.js';
import { storePath } from '../src/guards.js';
import { copyGroups } from '../src/lookup.js';
import { checkActiveProject } from '../src/project.js';
import { readSideFile } from '../src/store/agent-file.js';
import { appendHeld, readHeld } from '../src/store/held.js';
import { findHeader } from '../src/store/headers.js';
import { HELD_PATH, STATE_PATH, pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';
import { readTombstones } from '../src/store/tombstones.js';

// The reads of events files, counted.
const scans = vi.hoisted(() => ({ count: 0 }));
vi.mock('../src/store/jsonl.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/store/jsonl.js')>();
  return {
    ...actual,
    scanEventsFile: (...args: Parameters<typeof actual.scanEventsFile>) => {
      scans.count += 1;
      return actual.scanEventsFile(...args);
    },
  };
});

let p: ProjectRef;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot()));
  unwrap(repairAtStart(p));
});
afterEach(() => rmSync(p.root, { recursive: true }));

const FIRST = 'move the deploy script to the tools folder';
const SECOND = 'then run it once against the staging copy';
const THIRD = 'write the release notes for that change';
const long = (word: string): string => `${word} step of the migration plan. `.repeat(160);
const SHORT = 'go on';

const imported = (...texts: string[]): FormRow[] => texts.map(text => said(text, { imported: true }));
const typed = (...texts: string[]): FormRow[] => texts.map(text => said(text));
const codex = (nativeId: string, rows: readonly FormRow[], over: Partial<AgentSpec> = {}): AgentSpec =>
  ({ agent: 'codex', nativeId, rows, ...over });
const pi = (nativeId: string, rows: readonly FormRow[], over: Partial<AgentSpec> = {}): AgentSpec =>
  ({ agent: 'pi', nativeId, rows, ...over });
const stored = async (spec: AgentSpec): Promise<SessionId> => (await agentSession(p, spec)).sessionId;
const of = (nativeId: string, agent = 'codex') => ({ agent, nativeId });

function plan(...names: string[]): Extract<ForgetSelection, { kind: 'plan' }> {
  const selected = unwrap(planForget(p, names));
  if (selected.kind !== 'plan') throw new Error('the name fits two sessions');
  return selected;
}
const forget = (...names: string[]): void => void unwrap(forgetSessions(p, plan(...names).sessions));

function texts(id: SessionId): string[] {
  const at = unwrap(pathsForHeader(unwrap(findHeader(p, id))));
  return readFileSync(storePath(p, at.events), 'utf8').split('\n').slice(0, -1)
    .map(line => (JSON.parse(line) as ArchiveEvent).text);
}
const hasRecord = (id: SessionId): boolean => findHeader(p, id).ok;
const idOf = (agent: 'codex' | 'pi', nativeId: string): SessionId =>
  unwrap(sessionIdFor('reader', agent as never, nativeId));

/** Every file of the project that holds the text. */
const filesWith = (text: string): number => readdirSync(p.root, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && readFileSync(join(entry.parentPath, entry.name)).includes(text)).length;

describe('a likely copy', () => {
  it('is a session with two equal messages in a row of the forgotten one', async () => {
    await stored(codex('a', [...typed(FIRST), replied('done'), ...typed(SECOND)]));
    const copy = await stored(pi('b', typed(THIRD, FIRST, SHORT, SECOND)));

    expect(plan('a')).toMatchObject({ sessions: [idOf('codex', 'a')], kept: [], likely: [copy], possible: [] });
  });

  it.each([
    ['one equal message', [FIRST, THIRD]],
    ['two equal messages that are not in a row', [FIRST, THIRD, SECOND]],
    ['two equal messages in another order', [SECOND, FIRST]],
  ])('is not a session with %s', async (_name, messages) => {
    await stored(codex('a', typed(FIRST, SECOND)));
    await stored(pi('b', typed(...messages)));

    expect(plan('a').likely).toEqual([]);
  });

  it('is not made by two equal messages under 20 characters', async () => {
    await stored(codex('a', typed(SHORT, 'run the tests', FIRST)));
    await stored(pi('b', typed(SHORT, 'run the tests', THIRD)));

    expect(plan('a').likely).toEqual([]);
  });
});

describe('a certain copy', () => {
  it('is deleted with the original if all its turns are imported', async () => {
    // Read before its original, so it holds the imported turns.
    const copy = await stored(pi('b', [...imported(FIRST), replied('done', { imported: true })], { copyOf: of('a') }));
    const original = await stored(codex('a', typed(FIRST)));

    expect(plan('a')).toMatchObject({ sessions: [original, copy], kept: [] });
  });

  it.each([
    ['a message of its own', [...imported(FIRST), ...typed(SECOND)]],
    ['an answer of its own', [...imported(FIRST), replied('an own answer')]],
    ['only turns of its own', typed(SECOND)],
  ])('stays, and is named, with %s', async (_name, rows) => {
    const copy = await stored(pi('b', rows, { copyOf: of('a') }));
    const original = await stored(codex('a', typed(FIRST)));

    expect(plan('a')).toMatchObject({ sessions: [original], kept: [copy] });
  });

  it('names the original when the copy is named', async () => {
    const original = await stored(codex('a', typed(FIRST)));
    const copy = await stored(pi('b', typed(SECOND), { copyOf: of('a') }));

    expect(plan(copy)).toMatchObject({ sessions: [copy], kept: [original] });
  });

  it('is a session with the same native id', async () => {
    await stored(codex('same', typed(FIRST)));
    const other = await stored(pi('same', typed(SECOND)));

    expect(plan(idOf('codex', 'same')).kept).toEqual([other]);
  });

  it('ends the walk of a circle of parents', async () => {
    const one = await stored(codex('a', typed(FIRST), { copyOf: of('b', 'pi') }));
    const two = await stored(pi('b', typed(SECOND), { copyOf: of('a') }));

    expect(plan('a')).toMatchObject({ sessions: [one], kept: [two] });
  });

  it('is never a session from add, and text alone never makes one', async () => {
    await stored(codex('same', typed(FIRST, SECOND)));
    await stored({ agent: 'my-agent', way: 'add', nativeId: 'same', rows: typed(FIRST, SECOND), copyOf: of('same') });

    expect(plan(idOf('codex', 'same'))).toMatchObject({ kept: [], likely: [] });
  });

  it('is a fork of a session of Claude Code, only with a session of another agent in the store', () => {
    captureIndexed(p, SESSION, [{ text: FIRST }, { text: SECOND }]);
    captureIndexed(p, OTHER_SESSION, [{ text: FIRST }, { text: SECOND }], { forked_from: SESSION });

    // With Claude Code sessions only, a forget does as before.
    expect(plan(SESSION)).toEqual({
      kind: 'plan', sessions: [SESSION], subagents: [], kept: [], likely: [], possible: [], agents: [], left: [],
      parents: [], unplaced: [],
    });
    expect(planForget(p, ['not-a-session-id'])).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
  });

  it('names a fork of Claude Code next to another agent', async () => {
    captureIndexed(p, SESSION, [{ text: FIRST }]);
    captureIndexed(p, OTHER_SESSION, [{ text: SECOND }], { forked_from: SESSION });
    await stored(codex('a', typed(THIRD)));

    expect(plan(SESSION)).toMatchObject({ sessions: [SESSION], kept: [OTHER_SESSION], agents: ['claude-code'] });
  });
});

describe('the imported tool rows of a copy', () => {
  const OUTPUT = 'the listing of the copied tools folder';
  const toolRows = (callId: string, over: Said = {}): FormRow[] =>
    [called(callId, 'ls tools', over), resulted(callId, OUTPUT, over)];

  it('are not stored when the store has the original', async () => {
    await stored(codex('a', [...typed(FIRST), ...toolRows('c1')]));
    const rows = [...imported(FIRST), ...toolRows('c1', { imported: true }), gone({ imported: true }), ...typed(SECOND)];

    const copy = await stored(pi('b', rows, { copyOf: of('a') }));

    expect([texts(copy), filesWith(OUTPUT)]).toEqual([[SECOND], 1]);
  });

  it('go with the original when the copy was read before it and has no other turn', async () => {
    const rows = [...imported(FIRST), replied('done', { imported: true }), ...toolRows('c1', { imported: true })];
    const copy = await stored(pi('b', rows, { copyOf: of('a') }));
    const original = await stored(codex('a', [...typed(FIRST), ...toolRows('c1')]));

    expect(plan('a')).toMatchObject({ sessions: [original, copy], kept: [] });
  });

  it('keep a copy that has one tool call of its own, also between imported turns', async () => {
    const rows = [...imported(FIRST), called('own', 'ls docs'), replied('done', { imported: true })];
    const copy = await stored(pi('b', rows, { copyOf: of('a') }));
    const original = await stored(codex('a', typed(FIRST)));

    expect(plan('a')).toMatchObject({ sessions: [original], kept: [copy] });
  });

  it('still give their call to a result of the copy in a later row', async () => {
    await stored(codex('a', typed(FIRST)));
    const rows = [called('c1', 'ls tools', { imported: true }), resulted('c1', OUTPUT), ...typed(SECOND)];

    const copy = await stored(pi('b', rows, { copyOf: of('a') }));

    expect(texts(copy)).toEqual([OUTPUT, SECOND]);
  });

  it('still give their call to a result of the copy in a later read', async () => {
    await stored(codex('a', typed(FIRST)));
    const rows = [...typed(SECOND), called('c1', 'ls tools', { imported: true })];
    const copy = await stored(pi('b', rows, { copyOf: of('a') }));

    await agentSession(p, pi('b', [...rows, resulted('c1', OUTPUT)], { copyOf: of('a') }));

    expect(texts(copy)).toEqual([SECOND, OUTPUT]);
  });
});

describe('a copy whose side file list is full', () => {
  function fill(id: SessionId, list: 'imported' | 'prompts'): void {
    const paths = unwrap(pathsForHeader(unwrap(findHeader(p, id))));
    const file = storePath(p, paths.side);
    const side = JSON.parse(readFileSync(file, 'utf8')) as SideFile;
    const more = Array.from({ length: SIDE_LIST_MAX[list] - side[list].length }, (_, i) => 1_000 + 2 * i);
    const added = list === 'imported' ? more.map(seq => [seq, seq]) : more.map(seq => [seq, 1, 'later']);
    writeFileSync(file, `${JSON.stringify({ ...side, [list]: [...side[list], ...added] })}\n`);
    expect(unwrap(readSideFile(p, paths))).toMatchObject({ state: 'known' });
  }

  it.each(['imported', 'prompts'] as const)('stays, and is named, with a full list of %s', async list => {
    const copy = await stored(pi('b', imported(FIRST), { copyOf: of('a') }));
    const original = await stored(codex('a', typed(FIRST)));
    fill(copy, list);

    expect(plan('a')).toMatchObject({ sessions: [original], kept: [copy] });
  });
});

describe('a possible copy', () => {
  it('is a newer session with imported text', async () => {
    await stored(codex('a', typed(FIRST), { startedAt: '2026-12-20T09:00:00.000Z' }));
    const newer = await stored(pi('b', imported('the whole old chat in one message'), { startedAt: '2026-12-21T09:00:00.000Z' }));
    await stored(pi('c', imported('an older chat in one message'), { startedAt: '2026-12-19T09:00:00.000Z' }));

    expect(plan('a').possible).toEqual([newer]);
  });
});

describe('the names of a forget', () => {
  it('walks a chain of 12 parents to its end', async () => {
    for (let i = 0; i < 12; i += 1) {
      await stored(codex(`n${i}`, typed(SHORT), i === 0 ? {} : { copyOf: of(`n${i - 1}`) }));
    }

    const selected = plan('n0');

    expect([selected.sessions, selected.kept.length]).toEqual([[idOf('codex', 'n0')], 11]);
  });

  it('take the plain native id of a session that stores its hash', async () => {
    const native = 'threads/2026 12/first';
    const id = await stored(codex(native, typed(FIRST)));
    const paths = unwrap(pathsForHeader(unwrap(findHeader(p, id))));
    expect(unwrap(readSideFile(p, paths))).toMatchObject({ side: { native_id: expect.stringMatching(/^h:/u) } });

    expect(plan(native).sessions).toEqual([id]);
  });

  it('give a tombstone to an unknown session id next to another agent', async () => {
    await stored(codex('a', typed(FIRST)));
    const unknown = [SESSION, idOf('codex', 'never-read')];

    forget(...unknown);

    expect(unwrap(readTombstones(p)).map(tombstone => tombstone.session_id).sort()).toEqual([...unknown].sort());
  });
});

describe('the imported turns of a copy', () => {
  it('are not stored when the store has the original', async () => {
    await stored(codex('a', typed(FIRST)));
    const copy = await stored(pi('b', [...imported(FIRST), replied('done', { imported: true }), ...typed(SHORT)], { copyOf: of('a') }));

    expect(texts(copy)).toEqual([SHORT]);
  });

  it('leave no session when the copy has no turn of its own', async () => {
    await stored(codex('a', typed(FIRST)));

    const result = await agentSession(p, pi('b', imported(FIRST), { copyOf: of('a') }));

    expect([result.outcome, result.added, hasRecord(result.sessionId)]).toEqual(['done', 0, false]);
  });

  it('are not stored when the original was forgotten', async () => {
    await stored(codex('a', typed(SHORT)));
    forget('a');

    const copy = await stored(pi('b', [...imported(FIRST), ...typed(SECOND)], { copyOf: of('a') }));

    expect(texts(copy)).toEqual([SECOND]);
  });

  it('are stored in a session from add, also when the store has the original', async () => {
    await stored(codex('a', typed(FIRST)));

    const added = await stored({ agent: 'my-agent', way: 'add', nativeId: 'b', rows: imported(FIRST), copyOf: of('a') });

    expect(texts(added)).toEqual([FIRST]);
  });

  it('are stored in a copy that was let in, also when the original was forgotten', async () => {
    await stored(codex('a', typed(FIRST)));
    forget('a');
    unwrap(appendHeld(p, [{ v: 1, let_in: idOf('pi', 'b') }]));

    const copy = await stored(pi('b', [...imported(FIRST), ...typed(SECOND)], { copyOf: of('a') }));

    expect(texts(copy)).toEqual([FIRST, SECOND]);
  });

  it('leave the equal rows of the copy in their places at the next read', async () => {
    await stored(codex('a', typed(FIRST)));
    const rows = [...imported('yes'), ...typed('yes')];
    const copy = await stored(pi('b', rows, { copyOf: of('a') }));

    await agentSession(p, pi('b', [...rows, ...typed('yes')], { copyOf: of('a') }));

    expect(texts(copy)).toEqual(['yes', 'yes']);
  });
});

describe('a forget of a session whose side file is lost', () => {
  const sideFile = (id: SessionId): string => storePath(p, unwrap(pathsForHeader(unwrap(findHeader(p, id)))).side);
  const report = (id: SessionId) => unwrap(forgetSessions(p, [id]));

  it.each([
    ['is missing', (file: string) => rmSync(file)],
    ['is damaged', (file: string) => writeFileSync(file, '{')],
    ['is of a later version', (file: string) => writeFileSync(file, '{"v":2}\n')],
  ])('names the session when the file %s', async (_name, lose) => {
    const id = await stored(codex('a', typed(FIRST, SECOND)));
    lose(sideFile(id));

    expect(report(id)).toMatchObject({ sessions: 1, tombstoned: 1, unrecognized: [id] });
    expect([hasRecord(id), unwrap(readHeld(p)).forgotten]).toEqual([false, []]);
  });

  it.each([
    ['prompts that are too short', [said(SHORT)]],
    ['no message of a person', [replied('done')]],
  ])('names no session with a good side file and %s', async (_name, rows) => {
    const id = await stored(codex('a', rows));

    expect(report(id).unrecognized).toBeUndefined();
  });

  it('names no session of Claude Code and no id without a record', () => {
    captureIndexed(p, SESSION, [{ text: SHORT }]);

    expect(report(SESSION).unrecognized).toBeUndefined();
    expect(report(idOf('codex', 'none')).unrecognized).toBeUndefined();
  });
});

describe('a later copy of a forgotten session', () => {
  const [one, two] = [long('first'), long('second')];
  /** A session of an agent with no proven mark: its long prompts are stored in pieces. */
  const later = (nativeId: string, ...messages: string[]): AgentSpec =>
    pi(nativeId, [said(messages[0]!, { mark: 'first' }), replied('done'), ...typed(...messages.slice(1))]);

  function forgetClaude(...messages: string[]): void {
    captureIndexed(p, SESSION, messages.map(text => ({ text })));
    forget(SESSION);
  }

  it('is held back, and leaves no text in the store', async () => {
    forgetClaude(one, two);

    const result = await agentSession(p, later('copy', one, two, THIRD));

    expect([result.outcome, result.added, hasRecord(result.sessionId)]).toEqual(['held', 0, false]);
    expect([filesWith('step of the migration plan'), filesWith(THIRD)]).toEqual([0, 0]);
  });

  it('is held back also after a session of an agent with pieces was forgotten', async () => {
    await stored(later('original', one, two));
    forget('original');

    captureIndexed(p, SESSION, [{ text: 'an unrelated line of some length' }]);
    const result = await agentSession(p, codex('copy', [said(one, { mark: 'typed' }), said(two, { mark: 'typed' })]));

    expect(result.outcome).toBe('held');
  });

  it('is held back with a message of a subagent or a short one between the two', async () => {
    forgetClaude(FIRST, SECOND);

    const rows = [said(FIRST), said(THIRD, { mark: 'no', sub: 'agent7' }), said(SHORT), said(SECOND)];
    const result = await agentSession(p, pi('copy', rows));

    expect(result.outcome).toBe('held');
  });

  it('is held back when the two come after the first chunk', async () => {
    forgetClaude(FIRST, SECOND);

    const result = await agentSession(p, pi('copy', typed(THIRD, FIRST, SECOND), { chunk: 1 }));

    expect([result.outcome, filesWith(THIRD)]).toEqual(['held', 0]);
  });

  it.each([
    ['one equal message', [FIRST, THIRD]],
    ['two short equal messages', [SHORT, 'run the tests', THIRD]],
    ['two equal messages that are not in a row', [FIRST, THIRD, SECOND]],
  ])('is not held back with %s', async (_name, messages) => {
    forgetClaude(FIRST, SHORT, 'run the tests', SECOND);

    const result = await agentSession(p, pi('copy', typed(...messages), { chunk: 1 }));

    expect([result.outcome, texts(result.sessionId)]).toEqual(['done', messages]);
  });

  it('is held back when the two stand in another order in the forgotten session', async () => {
    forgetClaude(FIRST, SECOND);

    const result = await agentSession(p, pi('copy', typed(SECOND, FIRST)));

    expect([result.outcome, hasRecord(result.sessionId)]).toEqual(['held', false]);
  });

  it('is not held back with a repeated message that the forgotten session has one time', async () => {
    forgetClaude(FIRST, THIRD);

    const result = await agentSession(p, pi('copy', typed(FIRST, FIRST)));

    expect([result.outcome, texts(result.sessionId)]).toEqual(['done', [FIRST, FIRST]]);
  });

  it('is held back with a repeated message that the forgotten session has two times', async () => {
    forgetClaude(FIRST, FIRST);

    const result = await agentSession(p, pi('copy', typed(FIRST, FIRST)));

    expect([result.outcome, hasRecord(result.sessionId)]).toEqual(['held', false]);
  });

  it('stores the text that the hold test redacted, and redacts it one time', async () => {
    forgetClaude(FIRST, SECOND);
    const asked: string[] = [];
    const counting = {
      redact: (text: string, cap: number) => {
        asked.push(text);
        return linearRunner.redact(text, cap);
      },
      close: () => undefined,
    };

    const result = await agentSession(p, pi('other', typed(THIRD, FIRST), { chunk: 1 }), { runner: counting });

    expect([result.outcome, texts(result.sessionId)]).toEqual(['done', [THIRD, FIRST]]);
    expect(asked.filter(text => text === THIRD)).toHaveLength(1);
  });

  it('is not held back once it has stored events', async () => {
    const copy = later('copy', one, two);
    await agentSession(p, copy);
    captureIndexed(p, SESSION, [{ text: one }, { text: two }]);
    forget(SESSION);

    const result = await agentSession(p, { ...copy, rows: [...copy.rows, ...typed(THIRD)] });

    expect([result.outcome, result.added]).toEqual(['done', 1]);
  });

  it('is stored after it is let in, and a later forget of it wins', async () => {
    forgetClaude(FIRST, SECOND);
    const copy = pi('copy', typed(FIRST, SECOND));
    const held = await agentSession(p, copy);

    unwrap(appendHeld(p, [{ v: 1, let_in: held.sessionId }]));
    const let_in = await agentSession(p, copy);
    forget(held.sessionId);
    const after = await agentSession(p, copy);

    expect([held.outcome, let_in.outcome, let_in.added, after.outcome]).toEqual(['held', 'done', 2, 'tombstoned']);
    expect(unwrap(readHeld(p)).forgotten).toHaveLength(2);
  });

  it('is held back when the forget stopped before its tombstone', async () => {
    captureIndexed(p, SESSION, [{ text: FIRST }, { text: SECOND }]);
    const stopped = forgetSessions(p, [SESSION], { onStep: step => { if (step === 'tombstone') throw new Error('crash'); } });

    const result = await agentSession(p, pi('copy', typed(FIRST, SECOND)));

    expect([stopped.ok, unwrap(readTombstones(p)), result.outcome]).toEqual([false, [], 'held']);
  });

  it('is held back when the forget ends between the test and the first write', async () => {
    captureIndexed(p, SESSION, [{ text: FIRST }, { text: SECOND }]);
    const source = agentSource(p.root, pi('copy', typed(FIRST, SECOND)));

    // The forget runs when the rows are read, so after the ingest read the held list.
    const result = unwrap(await ingestSession(p, {
      ...source,
      open: offsets => {
        const read = unwrap(source.open(offsets));
        return ok({ ...read, next: () => {
          unwrap(forgetSessions(p, [SESSION]));
          return read.next();
        } });
      },
    }, { runner: linearRunner }));

    expect([result.outcome, hasRecord(result.sessionId), filesWith(FIRST)]).toEqual(['held', false, 0]);
  });

  it('is not let in while held.jsonl has a damaged line, and no line is lost', async () => {
    forgetClaude(FIRST, SECOND);
    const file = storePath(p, HELD_PATH);
    const lines = readFileSync(file, 'utf8');
    appendFileSync(file, 'not a line\n');
    const known = await agentSession(p, pi('other', typed(THIRD))).catch((failure: Error) => failure.message);

    captureIndexed(p, OTHER_SESSION, [{ text: THIRD }, { text: SECOND }]);
    forget(OTHER_SESSION);

    expect(known).toBe('IO_ERROR');
    expect(hasRecord(idOf('pi', 'other'))).toBe(false);
    expect(readFileSync(file, 'utf8').startsWith(`${lines}not a line\n`)).toBe(true);
    expect(readFileSync(file, 'utf8').split('\n')).toHaveLength(4);
  });

  it('cuts an incomplete last line of held.jsonl before the next forget', () => {
    forgetClaude(FIRST, SECOND);
    appendFileSync(storePath(p, HELD_PATH), '{"v":1,"sess');
    expect(unwrap(readHeld(p)).forgotten).toHaveLength(1);

    captureIndexed(p, OTHER_SESSION, [{ text: SECOND }, { text: THIRD }]);
    forget(OTHER_SESSION);

    expect(unwrap(readHeld(p)).forgotten).toHaveLength(2);
  });

  it('reads no held list for a session with stored events', async () => {
    const id = await stored(pi('b', typed(FIRST)));
    forgetClaude(SECOND, THIRD);
    appendFileSync(storePath(p, HELD_PATH), 'not a line\n');

    await agentSession(p, pi('b', typed(FIRST, SHORT)));

    expect(texts(id)).toEqual([FIRST, SHORT]);
  });

  it('gets no digest from a session with short messages only', () => {
    forgetClaude(SHORT, 'run the tests');

    expect(existsSync(storePath(p, HELD_PATH))).toBe(false);
  });
});

describe('the groups of sessions that count as one source', () => {
  async function groups(...ids: SessionId[]): Promise<ReadonlyMap<SessionId, SessionId>> {
    return unwrap(await copyGroups(p, ids));
  }
  // Each session with the lowest id of the sessions that it is one source with.
  const one = (...ids: SessionId[]): [SessionId, SessionId][] => ids.map(id => [id, ids.toSorted()[0] as SessionId]);
  const expected = (...sets: [SessionId, SessionId][][]): Map<SessionId, SessionId> => new Map(sets.flat());
  const eventsOf = (id: SessionId): string =>
    storePath(p, unwrap(pathsForHeader(unwrap(findHeader(p, id)))).events);
  const sideFileOf = (id: SessionId): string => storePath(p, unwrap(pathsForHeader(unwrap(findHeader(p, id)))).side);
  function claude(id: SessionId, ...texts: string[]): SessionId {
    captureIndexed(p, id, texts.map(text => ({ text })));
    return id;
  }
  const THIRD_SESSION = 'f7347f14-76b7-40cb-91da-000000000003' as SessionId;

  it('joins two agents that hold two messages in a row, and no other session', async () => {
    const a = await stored(codex('a', typed(FIRST, SECOND)));
    const b = await stored(pi('b', typed(THIRD, FIRST, SHORT, SECOND)));
    const c = await stored(codex('c', typed(SECOND, FIRST)));
    const d = await stored(codex('d', typed(FIRST, THIRD)));

    expect(await groups(a, b, c, d)).toEqual(expected(one(a, b), one(c), one(d)));
  });

  it('joins a session of Claude Code and one of another agent', async () => {
    const own = claude(SESSION, FIRST, SECOND);
    const copy = await stored(codex('a', typed(FIRST, SECOND)));

    expect(await groups(own, copy)).toEqual(expected(one(own, copy)));
  });

  it('joins a certain copy, also one with turns of its own', async () => {
    const original = await stored(codex('a', typed(FIRST)));
    const copy = await stored(pi('b', typed(SECOND), { copyOf: of('a') }));

    expect(await groups(original, copy)).toEqual(expected(one(original, copy)));
  });

  it('joins a chain of three into one group', async () => {
    const a = await stored(codex('a', typed(FIRST, SECOND)));
    const b = await stored(pi('b', typed(FIRST, SECOND, THIRD)));
    const c = await stored(codex('c', typed(SECOND, THIRD)));

    expect(await groups(a, b, c)).toEqual(expected(one(a, b, c)));
    // Only the given sessions are compared.
    expect(await groups(a, c)).toEqual(expected(one(a), one(c)));
  });

  it('joins two sessions of Claude Code only through a session of another agent', async () => {
    const own = claude(SESSION, FIRST, SECOND);
    captureIndexed(p, OTHER_SESSION, [{ text: FIRST }, { text: SECOND }], { forked_from: SESSION });
    const other = await stored(codex('a', typed(THIRD)));

    expect(await groups(own, OTHER_SESSION, other)).toEqual(expected(one(own), one(OTHER_SESSION), one(other)));

    const shares = await stored(pi('b', typed(FIRST, SECOND)));
    expect(await groups(own, OTHER_SESSION, shares)).toEqual(expected(one(own, OTHER_SESSION, shares)));
  });

  it('leaves out a session of class 3, which still joins what it shares', async () => {
    const added = await stored({ agent: 'my-agent', way: 'add', nativeId: 'run-1', rows: typed(FIRST, SECOND) });
    const a = await stored(codex('a', typed(FIRST, SECOND)));
    const full = await stored(pi('full', typed(FIRST, SECOND, THIRD)));
    const c = await stored(codex('c', typed(SECOND, THIRD)));
    const side = JSON.parse(readFileSync(sideFileOf(full), 'utf8')) as SideFile;
    const estimated = Array.from({ length: SIDE_LIST_MAX.estimated }, (_, i) => [1_000 + 2 * i, 1_000 + 2 * i]);
    writeFileSync(sideFileOf(full), JSON.stringify({ ...side, estimated }));

    expect(await groups(added, a, full, c)).toEqual(expected(one(a, c)));
  });

  it.each([
    ['a damaged events file', (id: SessionId) => appendFileSync(eventsOf(id), 'not an event\n')],
    ['no events file', (id: SessionId) => rmSync(eventsOf(id))],
    ['no side file', (id: SessionId) => rmSync(sideFileOf(id))],
  ])('leaves out a session with %s', async (_name, damage) => {
    const a = await stored(codex('a', typed(FIRST)));
    const b = await stored(pi('b', typed(SECOND)));
    damage(b);

    expect(await groups(a, b)).toEqual(expected(one(a)));
  });

  it('leaves out a forgotten session and an id with no record', async () => {
    const a = await stored(codex('a', typed(FIRST)));
    const b = await stored(pi('b', typed(SECOND)));
    forget('b');

    expect(await groups(a, b, THIRD_SESSION)).toEqual(expected(one(a)));
  });

  it('reads each events file one time', async () => {
    const own = claude(SESSION, FIRST, SECOND);
    const a = await stored(codex('a', typed(FIRST, SECOND)));
    const b = await stored(pi('b', typed(SECOND, THIRD)));
    scans.count = 0;

    await groups(own, a, b, a);

    expect(scans.count).toBe(3);
  });

  it('gives each id its own group with no other agent among them, and reads no file of the store', async () => {
    writeFileSync(storePath(p, STATE_PATH), 'not a state');
    scans.count = 0;

    expect(await groups(SESSION, OTHER_SESSION, SESSION)).toEqual(expected(one(SESSION), one(OTHER_SESSION)));
    expect(await groups()).toEqual(new Map());
    expect(scans.count).toBe(0);
  });

  it('takes 1,000 session ids at the most, in a checked project', async () => {
    const gone = Proxy.revocable([], {});
    gone.revoke();

    expect(await copyGroups(p, Array.from({ length: 1_001 }, () => SESSION))).toEqual(err('LIMIT_TOO_LARGE'));
    expect(await copyGroups(p, [SESSION, 'no id'])).toEqual(err('BAD_INPUT'));
    expect(await copyGroups(p, gone.proxy)).toEqual(err('BAD_INPUT'));
    expect(await copyGroups({ ...p }, [SESSION])).toEqual(err('NOT_ACTIVE'));
    expect(await copyGroups({ ...p }, [idOf('codex', 'a')])).toEqual(err('NOT_ACTIVE'));
  });
});
