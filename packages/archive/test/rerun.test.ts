import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { FeedbackEvent, ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROJECT_ID, initializedRoot, projectBytes, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION, fixtureBatch, fixtureEvent } from '../../../tests/helpers/capture-batch.js';
import { captureSession, eventsFileText, storedEvents, headerFileText } from '../../../tests/helpers/session-capture.js';
import { assistantEntry, resultEntry, text, time, toolUse, userEntry, uuid } from '../../../tests/helpers/transcript.js';
import { writeSession } from '../../../tests/helpers/worker-fixture.js';
import { archivePath } from '../src/guards.js';
import { createIndexer } from '../src/index/writer.js';
import { checkActiveProject } from '../src/project.js';
import { redactText } from '../src/redact/engine.js';
import { RULESET_ID, RULESET_VERSION } from '../src/redact/rules.js';
import { REDACTION_DROP } from '../src/redact/runner.js';
import type { ThreadRunner } from '../src/redact/runner.js';
import { LISTED_FILE_DROP } from '../src/redact/secret-files.js';
import { RERUN_PAGE, rerunRedaction } from '../src/redact/rerun.js';
import type { RerunOptions, RerunStep } from '../src/redact/rerun.js';
import { findHeader } from '../src/store/headers.js';
import { pathsForHeader } from '../src/store/paths.js';
import { readState } from '../src/store/state.js';
import { repairAtStart } from '../src/store/repair.js';
import { writeBatch } from '../src/store/writer.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

/** Built from fragments, in lower case, so that the full text index would hold it as one token. */
const SECRET = ['zq8vx2', 'lm9rt4', 'wn7kd3'].join('');
const RAW = `deploy with MY_API_KEY=${SECRET} today`;
const archiveDir = () => join(p.root, archivePath(''));
const state = () => unwrap(readState(p));
const header = (id: SessionId = SESSION) => unwrap(findHeader(p, id));

const engine: ThreadRunner = { redact: (text, cap) => Promise.resolve(redactText(text, cap)), close: () => undefined, spent: () => false };
const dropping: ThreadRunner = { redact: () => Promise.resolve(ok(REDACTION_DROP)), close: () => undefined, spent: () => false };
const unable: ThreadRunner = { redact: () => Promise.resolve(err('IO_ERROR')), close: () => undefined, spent: () => false };
/** A runner whose thread tries one text and fails it, so the marker is right for that text. It tries no other. */
const spentAfterOne = (): ThreadRunner => {
  let tried = false;
  return {
    redact: () => { const first = !tried; tried = true; return Promise.resolve(first ? ok(REDACTION_DROP) : err('IO_ERROR')); },
    close: () => undefined,
    spent: () => tried,
  };
};
const rerun = (options: RerunOptions = {}) => rerunRedaction(p, { makeRunner: () => engine, ...options });

/** A session that an older rule set stored: its text still holds the raw value, and its floor is 0. */
function oldSession(texts: readonly string[] = ['plain question', RAW, 'plain answer'], meta: Partial<ReturnType<typeof fixtureBatch>['meta']> = {}) {
  const base = fixtureBatch(SESSION, 0, texts.length, { redactionVersion: 0 });
  unwrap(writeBatch(p, {
    ...base, events: texts.map((text, i) => fixtureEvent(i, text)), meta: { ...base.meta, ...meta },
  }, { indexer: createIndexer() }));
}

function leaks(word: string): string[] {
  const root = join(p.root, NAMES.dataDir);
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
    .filter(path => readFileSync(path).includes(word));
}

it('has a fixture that the current rules redact', () => {
  expect(unwrap(redactText(RAW, 8_000)).text).not.toContain(SECRET);
});

/** A session that the first rule set stored: one call of a server tool and its result. */
function storedCall(text: string, tool = 'mcp__desk__open_document') {
  const base = fixtureBatch(SESSION, 0, 2, { redactionVersion: 1 });
  const link = { tool, tool_use_id: 'tu_a' };
  unwrap(writeBatch(p, {
    ...base,
    events: [
      { ...fixtureEvent(0, text), ...link, kind: 'tool_use' }, { ...fixtureEvent(1, 'opaque text'), ...link, kind: 'tool_result' },
    ],
  }, { indexer: createIndexer() }));
}

describe('the stored text', () => {
  it.each(['{"uri":"/work/.env"}', '{"uri":"/work/.env","note":"cut he'])(
    'drops the stored result of a call that the current rules hit in %j', async text => {
      storedCall(text);
      expect(unwrap(await rerun())).toMatchObject({ sessions: 1, current: 0 });
      expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['{}', LISTED_FILE_DROP]);
      expect(leaks('opaque')).toEqual([]);
      expect(header().redaction_floor).toBe(RULESET_VERSION);
    },
  );

  it.each([
    ['mcp__desk__open_document', '{"uri":"/work/a.ts"}'], ['Write', '{"file_path":"/work/a.md","content":"copy .env'],
  ])('keeps the stored result of a %s call that the current rules do not hit', async (tool, text) => {
    storedCall(text, tool);
    unwrap(await rerun());
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([text, 'opaque text']);
  });

  it('drops the stored later output of a background command that is a hit or that is not known', async () => {
    const started = (id: string) => `Command running in background with ID: ${id}. Output is being written to: /x/tasks/${id}.output`;
    const calls: readonly [string, string, string][] = [
      ['Bash', '{"command":"cat .env"}', started('b1hit0001')], ['Bash', '{"command":"npm test"}', started('b2cleaned')],
      ['BashOutput', '{"bash_id":"b1hit0001"}', 'opaque one'], ['BashOutput', '{"bash_id":"b2cleaned"}', 'tests pass'],
      ['TaskOutput', '{"task_id":"b3unknown"}', 'opaque two'],
    ];
    const events = calls.flatMap(([tool, input, result], n) => [
      { ...fixtureEvent(2 * n, input), tool, tool_use_id: `tu_${n}`, kind: 'tool_use' as const },
      { ...fixtureEvent(2 * n + 1, result), tool, tool_use_id: `tu_${n}`, kind: 'tool_result' as const },
    ]);
    const note = '<task-notification><task-id>b1hit0001</task-id><event>opaque three</event></task-notification>';
    const base = fixtureBatch(SESSION, 0, 11, { redactionVersion: 2 });
    unwrap(writeBatch(p, { ...base, events: [...events, { ...fixtureEvent(10, note), kind: 'system' }] }, { indexer: createIndexer() }));
    expect(unwrap(await rerun())).toMatchObject({ sessions: 1, current: 0 });
    expect(storedEvents(p, SESSION).filter(event => event.kind !== 'tool_use').map(event => event.text)).toEqual([
      LISTED_FILE_DROP, started('b2cleaned'), LISTED_FILE_DROP, 'tests pass', LISTED_FILE_DROP, LISTED_FILE_DROP,
    ]);
    expect(leaks('opaque')).toEqual([]);
  });

  it('redacts every event, keeps every seq and raises redaction and the floor last', async () => {
    oldSession();
    expect(leaks(SECRET).length).toBeGreaterThan(0);
    const before = storedEvents(p, SESSION);
    const seen: { step: RerunStep; floor: number; clean: boolean }[] = [];
    const report = unwrap(await rerun({
      onStep: name => seen.push({ step: name, floor: header().redaction_floor, clean: !eventsFileText(p, SESSION).includes(SECRET) }),
    }));
    expect(report).toMatchObject({ sessions: 1, current: 0, strings: true });
    const after = storedEvents(p, SESSION);
    expect(after.map(event => event.seq)).toEqual(before.map(event => event.seq));
    expect(after.map(event => [event.ts, event.kind, event.source_uid])).toEqual(before.map(event => [event.ts, event.kind, event.source_uid]));
    expect(after[1]?.text).toContain('[REDACTED:');
    expect(after[1]?.redactions).toBe(1);
    expect(after[0]?.text).toBe('plain question');
    expect(leaks(SECRET)).toEqual([]);
    expect(header()).toMatchObject({ redaction: { rules: RULESET_ID, version: RULESET_VERSION }, redaction_floor: RULESET_VERSION });
    // The floor is still low at every step before the header write, and the events are clean once the index is built.
    const headers = seen.find(item => item.step === 'headers');
    expect(headers).toMatchObject({ floor: 0, clean: true });
    expect(seen.filter(item => item.step === 'events').every(item => item.floor === 0)).toBe(true);
  });

  it('builds a new index generation without the raw value and removes the old one', async () => {
    oldSession();
    expect(state().index_gen).toBe(0);
    const report = unwrap(await rerun());
    expect(report.generation).toBe(1);
    expect(state().index_gen).toBe(1);
    expect(readdirSync(archiveDir()).filter(name => name.startsWith(NAMES.indexPrefix))).toEqual(['index-1.db']);
    expect(leaks(SECRET)).toEqual([]);
  });

  it('reports UNTRUSTED_FILE when an old generation that holds the raw value fails its guard and stays', async () => {
    oldSession();
    const old = join(archiveDir(), 'index-0.db');
    chmodSync(old, 0o644);
    expect(await rerun()).toEqual(err('UNTRUSTED_FILE'));
    // The run itself finished: the record and the new generation are clean, and only the old file holds the value.
    expect(header().redaction_floor).toBe(RULESET_VERSION);
    expect(state().index_gen).toBe(1);
    expect(leaks(SECRET)).toEqual([old]);
  });

  it('keeps published, the cursor and the session list, and raises the record generation', async () => {
    oldSession();
    const before = state();
    unwrap(await rerun());
    expect(state().published).toBe(before.published);
    expect(header().capture_seq).toBe(1);
    expect(state().gen_record).toBeGreaterThan(before.gen_record);
  });

  it('does nothing in a second run: the same bytes and the same index generation', async () => {
    oldSession();
    unwrap(await rerun());
    const bytes = eventsFileText(p, SESSION);
    const generation = state().index_gen;
    const again = unwrap(await rerun());
    expect(again).toEqual({ sessions: 0, current: 1, strings: false, generation: null, sourceMode: 'stored' });
    expect(eventsFileText(p, SESSION)).toBe(bytes);
    expect(state().index_gen).toBe(generation);
  });

  it('skips a session whose floor is at the version of the rule set', async () => {
    const base = fixtureBatch(SESSION, 0, 1, { redactionVersion: RULESET_VERSION });
    unwrap(writeBatch(p, { ...base, events: [fixtureEvent(0, RAW)] }));
    expect(unwrap(await rerun())).toMatchObject({ sessions: 0, current: 1 });
    expect(eventsFileText(p, SESSION)).toContain(SECRET);
  });

  it('pages a long events file and keeps all of it', async () => {
    const texts = Array.from({ length: RERUN_PAGE * 2 }, (_, i) => (i % 100 === 0 ? RAW : `turn text ${i}`));
    oldSession(texts);
    unwrap(await rerun());
    const after = storedEvents(p, SESSION);
    expect(after).toHaveLength(texts.length);
    expect(after.map(event => event.seq)).toEqual(texts.map((_, i) => i + 1));
    expect(leaks(SECRET)).toEqual([]);
  });

  it('redacts the title and the branch of the header', async () => {
    oldSession(undefined, { title: RAW.slice(0, 80), git_branch: `feature/MY_API_KEY=${SECRET}` });
    unwrap(await rerun());
    expect(header().title).toContain('[REDACTED:');
    expect(header().git_branch).toContain('[REDACTED:');
    expect(headerFileText(p, SESSION)).not.toContain(SECRET);
    // The new index generation takes the branch from the header, so it holds no raw value either.
    expect(leaks(SECRET)).toEqual([]);
  });

  it('holds no raw value in the record or the index when the run stops before the floors go up', async () => {
    oldSession(undefined, { title: RAW.slice(0, 80), git_branch: `feature/MY_API_KEY=${SECRET}` });
    const stopAtFloors = (name: RerunStep) => { if (name === 'headers') throw new Error('fixture crash'); };
    expect(await rerun({ onStep: stopAtFloors })).toEqual(err('INTERNAL'));
    expect(header().redaction_floor).toBe(0);
    expect(header().git_branch).toContain('[REDACTED:');
    expect(leaks(SECRET)).toEqual([]);
  });
});

describe('the strings outside sessions', () => {
  const feedbackLine = (n: number, note: string): FeedbackEvent => ({
    id: `fb-${n}`, ts: '2026-12-14T00:00:00Z', kind: 'item_applied', item_id: 'fixture:1', session_id: null, citation: null, note,
  });
  const writeFeedback = (notes: readonly string[]) => writeFileSync(
    join(archiveDir(), NAMES.feedback), notes.map((note, i) => `${JSON.stringify(feedbackLine(i + 1, note))}\n`).join(''), { mode: 0o600 },
  );
  const writeRemote = (remote: string) => writeFileSync(
    join(p.root, NAMES.dataDir, NAMES.project),
    JSON.stringify({ schema: 1, project_id: PROJECT_ID, created_at: '2026-12-14T00:00:00Z', remote, managed: true }) + '\n', { mode: 0o600 },
  );
  const notes = () => readFileSync(join(archiveDir(), NAMES.feedback), 'utf8').trimEnd().split('\n').map(line => (JSON.parse(line) as FeedbackEvent).note);
  const projectFile = () => JSON.parse(readFileSync(join(p.root, NAMES.dataDir, NAMES.project), 'utf8')) as { project_id: string; remote: string | null };

  it('redacts each feedback note and the remote, keeps the project id and raises the strings floor last', async () => {
    writeFeedback(['clean note', RAW]);
    writeRemote(`https://deploy:${SECRET}@example.test/repo.git`);
    const seen: { step: RerunStep; strings: number }[] = [];
    const report = unwrap(await rerun({ onStep: name => seen.push({ step: name, strings: state().strings_redaction_floor }) }));
    expect(report).toMatchObject({ sessions: 0, strings: true });
    expect(notes()[0]).toBe('clean note');
    expect(notes()[1]).toContain('[REDACTED:');
    expect(projectFile()).toMatchObject({ project_id: PROJECT_ID, managed: true });
    expect(projectFile().remote).toContain('[REDACTED:');
    expect(leaks(SECRET)).toEqual([]);
    expect(state().strings_redaction_floor).toBe(RULESET_VERSION);
    expect(state().gen_feedback).toBe(1);
    expect(seen.find(item => item.step === 'floor')?.strings).toBe(0);
  });

  it('leaves a project with no feedback file and no remote alone and still raises the floor', async () => {
    writeFileSync(join(p.root, NAMES.dataDir, NAMES.project), projectBytes(), { mode: 0o600 });
    expect(unwrap(await rerun())).toMatchObject({ strings: true });
    expect(state().strings_redaction_floor).toBe(RULESET_VERSION);
    expect(existsSync(join(archiveDir(), NAMES.feedback))).toBe(false);
  });

  it('does not run again once the strings floor is current', async () => {
    writeFeedback([RAW]);
    unwrap(await rerun());
    const generation = state().gen_feedback;
    expect(unwrap(await rerun())).toMatchObject({ strings: false });
    expect(state().gen_feedback).toBe(generation);
  });
});

describe('a run that stops', () => {
  const crashAt = (target: RerunStep) => (name: RerunStep) => { if (name === target) throw new Error('fixture crash'); };

  it.each(['events', 'headers', 'feedback', 'remote', 'floor'] as const)('goes on after a crash before %s', async target => {
    oldSession();
    writeFileSync(join(archiveDir(), NAMES.feedback), `${JSON.stringify({
      id: 'fb-1', ts: '2026-12-14T00:00:00Z', kind: 'item_applied', item_id: 'fixture:1', session_id: null, citation: null, note: RAW,
    })}\n`, { mode: 0o600 });
    writeFileSync(join(p.root, NAMES.dataDir, NAMES.project), JSON.stringify({
      schema: 1, project_id: PROJECT_ID, created_at: '2026-12-14T00:00:00Z', remote: `https://deploy:${SECRET}@example.test/r`,
    }), { mode: 0o600 });
    expect(await rerun({ onStep: crashAt(target) })).toEqual(err('INTERNAL'));
    // The floor of a session goes up only after the events and the index are done.
    if (target === 'events') expect(header().redaction_floor).toBe(0);
    expect(state().strings_redaction_floor).toBe(0);

    unwrap(await rerun());
    expect(header().redaction_floor).toBe(RULESET_VERSION);
    expect(state().strings_redaction_floor).toBe(RULESET_VERSION);
    expect(leaks(SECRET)).toEqual([]);
    expect(readdirSync(archiveDir()).filter(name => name.endsWith(NAMES.stagingSuffix))).toEqual([]);
  });

  it('removes the temp events file of an earlier run before it starts', async () => {
    oldSession();
    const paths = unwrap(pathsForHeader(header()));
    const stale = join(p.root, `${paths.events}.123.abcdef.tmp`);
    writeFileSync(stale, 'half', { mode: 0o600 });
    unwrap(await rerun());
    expect(existsSync(stale)).toBe(false);
  });
});

describe('fail closed', () => {
  it('writes the marker, never the raw text, for an event that its thread could not redact', async () => {
    oldSession();
    unwrap(await rerun({ makeRunner: () => dropping }));
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(Array(3).fill(REDACTION_DROP.text));
    expect(leaks(SECRET)).toEqual([]);
  });

  it('stops with IO_ERROR when no thread could try the text, and changes nothing', async () => {
    oldSession();
    const bytes = eventsFileText(p, SESSION);
    expect(await rerun({ makeRunner: () => unable })).toEqual(err('IO_ERROR'));
    expect(eventsFileText(p, SESSION)).toBe(bytes);
    expect(header().redaction_floor).toBe(0);
    const paths = unwrap(pathsForHeader(header()));
    expect(readdirSync(join(p.root, paths.dir)).filter(name => name.endsWith(NAMES.stagingSuffix))).toEqual([]);
  });

  it('redacts the later texts with a new runner after the first one is spent, and writes no marker for them', async () => {
    oldSession();
    let made = 0;
    unwrap(await rerun({ makeRunner: () => (made++ === 0 ? spentAfterOne() : engine) }));
    const texts = storedEvents(p, SESSION).map(event => event.text);
    expect(texts[0]).toBe(REDACTION_DROP.text);
    expect(texts[1]).toContain('[REDACTED:');
    expect(texts[2]).toBe('plain answer');
    expect(leaks(SECRET)).toEqual([]);
  });

  it('stops with IO_ERROR and changes nothing when no thread can try the texts after a spent runner', async () => {
    oldSession();
    const bytes = eventsFileText(p, SESSION);
    const noMoreThreads = spentAfterOne();
    expect(await rerun({ makeRunner: () => noMoreThreads })).toEqual(err('IO_ERROR'));
    expect(eventsFileText(p, SESSION)).toBe(bytes);
    expect(header().redaction_floor).toBe(0);
    const paths = unwrap(pathsForHeader(header()));
    expect(readdirSync(join(p.root, paths.dir)).filter(name => name.endsWith(NAMES.stagingSuffix))).toEqual([]);
  });

  it('refuses an events file that fails its guard and changes nothing', async () => {
    oldSession();
    const paths = unwrap(pathsForHeader(header()));
    const events = join(p.root, paths.events);
    const moved = `${events}.moved`;
    writeFileSync(moved, readFileSync(events));
    rmSync(events);
    symlinkSync(moved, events);
    expect(await rerun()).toEqual(err('UNTRUSTED_FILE'));
    expect(header().redaction_floor).toBe(0);
    expect(readFileSync(moved, 'utf8')).toContain(SECRET);
  });

  it('rejects a rule set that is not a name and a version', async () => {
    oldSession();
    expect(await rerun({ ruleset: { rules: '', version: 1 } })).toEqual(err('BAD_INPUT'));
    expect(await rerun({ ruleset: { rules: 'x', version: -1 } })).toEqual(err('BAD_INPUT'));
    expect(header().redaction_floor).toBe(0);
  });
});

describe('from the source', () => {
  const NEXT = RULESET_VERSION + 1;
  const sourceOf = (path: string) => () => ok([{ key: 'main', path }] as const);

  async function capturedWithDrops() {
    unwrap(repairAtStart(p));
    const path = writeSession(p.root, SESSION, [userEntry(1, `please run the check\n${RAW}`, {}, p.root)]);
    await captureSession(p, SESSION, { sources: [{ key: 'main', path }], runner: dropping });
    return path;
  }

  it('matches by entry id alone in stand-alone mode', async () => {
    const path = await capturedWithDrops();
    writeSession(p.root, SESSION, [userEntry(1, 'source text', { timestamp: '2026-12-13T00:00:00Z' }, p.root)]);
    unwrap(await rerun({
      ruleset: { rules: RULESET_ID, version: NEXT }, sources: sourceOf(path),
      sourceGuard: { managed: false, current: () => true },
    }));
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['source text']);
  });

  it('drops a result that the current rules drop and that the archive stored before', async () => {
    unwrap(repairAtStart(p));
    const call = (uri: string) => [
      assistantEntry(1, [toolUse('tu_a', 'mcp__desk__open_document', { uri })], {}, p.root),
      resultEntry(2, 'tu_a', 'opaque text', p.root),
    ];
    const path = writeSession(p.root, SESSION, call('/work/a.ts'));
    await captureSession(p, SESSION, { sources: [{ key: 'main', path }] });
    expect(storedEvents(p, SESSION)[1]?.text).toBe('opaque text');
    writeSession(p.root, SESSION, call('/work/.env'));
    unwrap(await rerun({ ruleset: { rules: RULESET_ID, version: NEXT }, sources: sourceOf(path) }));
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['{}', LISTED_FILE_DROP]);
  });

  it('drops the later output of a background command that the archive stored before', async () => {
    unwrap(repairAtStart(p));
    const calls = (command: string) => [
      assistantEntry(1, [toolUse('tu_a', 'Bash', { command })], {}, p.root),
      { ...resultEntry(2, 'tu_a', 'first lines', p.root), toolUseResult: { backgroundTaskId: 'b1hit0001' } },
      assistantEntry(3, [toolUse('tu_b', 'BashOutput', { bash_id: 'b1hit0001' })], {}, p.root),
      resultEntry(4, 'tu_b', 'opaque text', p.root),
    ];
    const path = writeSession(p.root, SESSION, calls('cat a.ts'));
    await captureSession(p, SESSION, { sources: [{ key: 'main', path }] });
    expect(storedEvents(p, SESSION)[3]?.text).toBe('opaque text');
    writeSession(p.root, SESSION, calls('cat .env'));
    unwrap(await rerun({ ruleset: { rules: RULESET_ID, version: NEXT }, sources: sourceOf(path) }));
    expect(storedEvents(p, SESSION)[3]?.text).toBe(LISTED_FILE_DROP);
  });

  const COMMAND = '<command-name>review</command-name>';
  const RAW_COMMAND = `${COMMAND}<command-args>${RAW}</command-args>`;
  const BLOCK_COMMAND = [`${COMMAND}<command-args>check the list`, `${RAW}</command-args>\nend`];
  const commandSource = (content: Parameters<typeof userEntry>[1]) =>
    userEntry(1, content, { origin: undefined }, p.root);
  const managedReplay = (path: string) => ({
    ruleset: { rules: RULESET_ID, version: NEXT }, sources: sourceOf(path),
    sourceGuard: { managed: true, current: () => true },
  });

  it.each([
    { form: 'string', content: RAW_COMMAND, stored: [RAW_COMMAND] },
    { form: 'blocks', content: BLOCK_COMMAND.map(text), stored: BLOCK_COMMAND },
  ])('redacts and keeps old command text in $form form if the split args were not stored', async ({ content, stored }) => {
    const base = fixtureBatch(SESSION, 0, stored.length, { redactionVersion: RULESET_VERSION });
    const events = stored.map((value, i) => ({ ...fixtureEvent(i, value), source_uid: `${uuid(1)}:${i}`, ts: time(1) }));
    unwrap(writeBatch(p, { ...base, events }));
    const path = writeSession(p.root, SESSION, [commandSource(content)]);
    unwrap(await rerun(managedReplay(path)));
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(stored.map(value => unwrap(redactText(value, 8_000)).text));
    expect(header().redaction_floor).toBe(NEXT);
  });

  it.each(['string', 'blocks'] as const)('replays both command events if the %s form was stored with split args', async form => {
    const input = (name: string, args: string) => {
      const wrapper = `<command-name>${name}</command-name>`;
      const raw = `${wrapper}<command-args>${args}</command-args>`;
      return form === 'string' ? raw : [text(raw), text('tail')];
    };
    unwrap(repairAtStart(p));
    const path = writeSession(p.root, SESSION, [commandSource(input('review', 'old args'))]);
    await captureSession(p, SESSION, { sources: [{ key: 'main', path }], runner: engine });
    writeSession(p.root, SESSION, [commandSource(input('check', 'fresh args'))]);
    unwrap(await rerun(managedReplay(path)));
    const expected = ['<command-name>check</command-name>', ...(form === 'blocks' ? ['tail'] : []), 'fresh args'];
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(expected);
  });

  it('keeps the stored wrapper in managed replay if the args id matches but its time does not', async () => {
    const base = fixtureBatch(SESSION, 0, 2, { redactionVersion: RULESET_VERSION });
    const events = [
      { ...fixtureEvent(0, RAW_COMMAND), source_uid: `${uuid(1)}:0`, ts: time(1) },
      { ...fixtureEvent(1, 'other input'), source_uid: `${uuid(1)}:1`, ts: time(2) },
    ];
    unwrap(writeBatch(p, { ...base, events }));
    const path = writeSession(p.root, SESSION, [commandSource(RAW_COMMAND)]);
    unwrap(await rerun(managedReplay(path)));
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([unwrap(redactText(RAW_COMMAND, 8_000)).text, 'other input']);
  });

  it('re-redacts from the uncut source text and keeps the secret out', async () => {
    const path = await capturedWithDrops();
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([REDACTION_DROP.text]);

    unwrap(await rerun({ ruleset: { rules: RULESET_ID, version: NEXT }, sources: sourceOf(path) }));

    const [event] = storedEvents(p, SESSION);
    expect(event?.text).toContain('please run the check');
    expect(event?.text).toContain('[REDACTED:');
    expect(event?.text).not.toContain(SECRET);
    expect(leaks(SECRET)).toEqual([]);
    expect(header()).toMatchObject({ redaction_floor: NEXT, redaction: { version: NEXT } });
  });

  it('keeps the stored text, redacted again, when the replay gives the marker for a text that no thread tried', async () => {
    unwrap(repairAtStart(p));
    const path = writeSession(p.root, SESSION, [userEntry(1, `please run the check\n${RAW}`, {}, p.root)]);
    await captureSession(p, SESSION, { sources: [{ key: 'main', path }], runner: engine });
    const [stored] = storedEvents(p, SESSION);
    expect(stored?.text).toContain('[REDACTED:');

    let made = 0;
    unwrap(await rerun({ ruleset: { rules: RULESET_ID, version: NEXT }, sources: sourceOf(path), makeRunner: () => (made++ === 0 ? spentAfterOne() : engine) }));

    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([stored?.text]);
    expect(header().redaction_floor).toBe(NEXT);
  });

  it('redacts the stored text again when no source is given', async () => {
    await capturedWithDrops();
    unwrap(await rerun({ ruleset: { rules: RULESET_ID, version: NEXT } }));
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([REDACTION_DROP.text]);
    expect(header().redaction_floor).toBe(NEXT);
  });

  it('redacts the stored text again when the source is gone', async () => {
    await capturedWithDrops();
    unwrap(await rerun({ ruleset: { rules: RULESET_ID, version: NEXT }, sources: () => err('NOT_FOUND') }));
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([REDACTION_DROP.text]);
  });

  it('keeps an event that the source no longer has, with its stored text redacted again', async () => {
    oldSession(['kept one', RAW]);
    const path = writeSession(p.root, SESSION, [userEntry(1, 'only entry', {}, p.root)]);
    unwrap(await rerun({ sources: sourceOf(path) }));
    const texts = storedEvents(p, SESSION).map(event => event.text);
    expect(texts[0]).toBe('kept one');
    expect(texts[1]).toContain('[REDACTED:');
  });
});
