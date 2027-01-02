import { appendFileSync, chmodSync, existsSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok, parseAgentKey } from '@internal/contract';
import type { FeedbackEvent, ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  agentSession, agentSource, called, polled, replied, resulted, running, said,
} from '../../../tests/helpers/agent-session.js';
import type { AgentSpec } from '../../../tests/helpers/agent-session.js';
import { PROJECT_ID, initializedRoot, projectBytes, unwrap } from '../../../tests/helpers/archive-project.js';
import { OTHER_SESSION, SESSION, fixtureBatch, fixtureEvent } from '../../../tests/helpers/capture-batch.js';
import { captureSession, eventsFileText, storedEvents, headerFileText } from '../../../tests/helpers/session-capture.js';
import { assistantEntry, inProcessRunner, resultEntry, text, time, toolUse, userEntry, uuid } from '../../../tests/helpers/transcript.js';
import { writeSession } from '../../../tests/helpers/worker-fixture.js';
import type { FormRow } from '../src/agents/form.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { replayForm } from '../src/agents/ingest.js';
import { toolUseOf } from '../src/agents/tools.js';
import { archivePath, storePath } from '../src/guards.js';
import { createIndexer } from '../src/index/writer.js';
import { parseSession } from '../src/parser/session.js';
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
import { readSource, writeSource } from '../src/store/sources.js';
import { readState } from '../src/store/state.js';
import { repairAtStart } from '../src/store/repair.js';
import { writeBatch } from '../src/store/writer.js';
import type { CaptureBatch } from '../src/store/writer.js';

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

/** A session that an older rule set stored, by default the first one: one call of a server tool and its result. */
function storedCall(text: string, tool = 'mcp__desk__open_document', sessionId = SESSION, redactionVersion = 1) {
  const base = fixtureBatch(sessionId, 0, 2, { redactionVersion });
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

  it('judges again a session that rule set 3 stored, which did not read include_pattern', async () => {
    const input = '{"pattern":"KEY","include_pattern":"my config/.en?"}';
    storedCall(input, 'mcp__desk__search', SESSION, 3);

    expect(unwrap(await rerun())).toMatchObject({ sessions: 1, current: 0 });
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['{"include_pattern":"my config/.en?"}', LISTED_FILE_DROP]);
    expect(header().redaction_floor).toBe(RULESET_VERSION);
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

  it('keeps the events and the floor of a session with a damaged offsets file, and goes on', async () => {
    // The two sessions start at the same time, so the one with the lower id comes first.
    storedCall('{"file_path":".env"}', 'Read', OTHER_SESSION);
    oldSession();
    const file = storePath(p, unwrap(pathsForHeader(header(OTHER_SESSION))).source);
    const good = readFileSync(file);
    writeFileSync(file, '{');
    const before = eventsFileText(p, OTHER_SESSION);

    const report = unwrap(await rerun());

    expect(report).toMatchObject({ sessions: 1, current: 0, strings: true, unreadable: [OTHER_SESSION] });
    expect(eventsFileText(p, OTHER_SESSION)).toBe(before);
    expect([header(OTHER_SESSION).redaction_floor, header().redaction_floor]).toEqual([1, RULESET_VERSION]);
    expect(state().strings_redaction_floor).toBe(RULESET_VERSION);
    expect(leaks(SECRET)).toEqual([]);
    const dir = unwrap(pathsForHeader(header(OTHER_SESSION))).dir;
    expect(readdirSync(join(p.root, dir)).filter(name => name.endsWith(NAMES.stagingSuffix))).toEqual([]);

    writeFileSync(file, good);
    const again = unwrap(await rerun());
    expect(again).toMatchObject({ sessions: 1, current: 1 });
    expect(again.unreadable).toBeUndefined();
    expect(header(OTHER_SESSION).redaction_floor).toBe(RULESET_VERSION);
    expect(storedEvents(p, OTHER_SESSION)[1]?.text).toBe(LISTED_FILE_DROP);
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

  it.each([
    ['a command', '{"command":"cat .aider.chat.history.md"}'],
    ['a command that was cut', '{"command":"cat .aider.chat.history.md; echo a a'],
  ])('drops the stored result of %s that names a session file, and keeps the call', async (_name, call) => {
    unwrap(repairAtStart(p));
    storedCall(call, 'Bash');

    unwrap(await rerun({ ruleset: { rules: RULESET_ID, version: NEXT } }));

    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([call, LISTED_FILE_DROP]);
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

  describe('with a result that is read after the pass', () => {
    const LATER_RULES = { rules: RULESET_ID, version: NEXT };
    const bash = (n: number, id: string, command: string) =>
      assistantEntry(n, [toolUse(id, 'Bash', { command })], {}, p.root);
    const capture = (path: string) => captureSession(p, SESSION, { sources: [{ key: 'main', path }] });
    const append = (path: string, entry: Record<string, unknown>) => appendFileSync(path, `${JSON.stringify(entry)}\n`);
    const eventsPath = () => storePath(p, unwrap(pathsForHeader(header())).events);
    async function parse(path: string): Promise<CaptureBatch> {
      const { batch } = unwrap(await parseSession({
        p, sessionId: SESSION, sources: [{ key: 'main', path }], head: null, endedAt: null, runner: inProcessRunner,
      }));
      if (batch === undefined) throw new Error('fixture: no batch');
      return batch;
    }
    /** Store each open pair as clean, as an older rule set did that found nothing. */
    function storePairsAsClean(): void {
      const sessionPaths = unwrap(pathsForHeader(header()));
      const offsets = unwrap(readSource(p, sessionPaths));
      const main = offsets?.files['main'];
      if (offsets === undefined || main === undefined) throw new Error('fixture: no stored offsets');
      const pairs = Object.fromEntries(Object.keys(main.open_tool_pairs).map(id => [id, false]));
      unwrap(writeSource(p, sessionPaths, { ...offsets, files: { main: { ...main, open_tool_pairs: pairs } } }));
    }

    it.each([
      ['the stored text', 'cat .env', false],
      ['the source, because the stored text is cut', `echo ${'a '.repeat(1_200)}; cat .env`, true],
    ])('drops the result of an open call that the pass judges from %s', async (_name, command, withSource) => {
      unwrap(repairAtStart(p));
      const path = writeSession(p.root, SESSION, [bash(1, 'tu_a', command)]);
      await capture(path);
      storePairsAsClean();
      append(path, resultEntry(2, 'tu_a', 'opaque text', p.root));

      unwrap(await rerun({ ruleset: LATER_RULES, ...(withSource ? { sources: sourceOf(path) } : {}) }));
      await capture(path);

      expect(storedEvents(p, SESSION)[1]?.text).toBe(LISTED_FILE_DROP);
      expect(leaks('opaque')).toEqual([]);
    });

    it.each([
      ['the stored text', false], ['the source', true],
    ])('drops the later output of a background command that the pass judges from %s', async (_name, withSource) => {
      unwrap(repairAtStart(p));
      const started = 'Command running in background with ID: b1hit0001. Output is being written to: /x/tasks/b1hit0001.output';
      const path = writeSession(p.root, SESSION, [bash(1, 'tu_a', 'cat .env'), resultEntry(2, 'tu_a', started, p.root)]);
      await capture(path);
      storePairsAsClean();
      // The older rule set also stored the text of the first result.
      if (!withSource) writeFileSync(eventsPath(), eventsFileText(p, SESSION).replace(LISTED_FILE_DROP, started));

      unwrap(await rerun({ ruleset: LATER_RULES, ...(withSource ? { sources: sourceOf(path) } : {}) }));
      append(path, assistantEntry(3, [toolUse('tu_b', 'BashOutput', { bash_id: 'b1hit0001' })], {}, p.root));
      append(path, resultEntry(4, 'tu_b', 'opaque text', p.root));
      await capture(path);

      expect(storedEvents(p, SESSION)[3]?.text).toBe(LISTED_FILE_DROP);
    });

    it('keeps the result of an open call that the pass does not hit', async () => {
      unwrap(repairAtStart(p));
      const path = writeSession(p.root, SESSION, [bash(1, 'tu_a', 'npm test')]);
      await capture(path);

      unwrap(await rerun({ ruleset: LATER_RULES }));
      append(path, resultEntry(2, 'tu_a', 'tests pass', p.root));
      await capture(path);

      expect(storedEvents(p, SESSION)[1]?.text).toBe('tests pass');
    });

    it('refuses the batch of a capture that read the open call before the pass', async () => {
      unwrap(repairAtStart(p));
      const path = writeSession(p.root, SESSION, [bash(1, 'tu_a', 'cat .env')]);
      await capture(path);
      storePairsAsClean();
      append(path, resultEntry(2, 'tu_a', 'opaque text', p.root));
      const early = await parse(path);

      unwrap(await rerun({ ruleset: LATER_RULES }));

      expect(writeBatch(p, early)).toEqual(err('CONCURRENT_CHANGE'));
      expect(leaks('opaque')).toEqual([]);
    });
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

describe('a session of another agent', () => {
  const NATIVE = '0199a213-81c0-7800-8aa1-bbab2a035a53';
  const CODEX = unwrap(parseAgentKey('codex'));
  const ID = unwrap(sessionIdFor('reader', CODEX, NATIVE));
  const NEXT = { rules: 'next-rules', version: RULESET_VERSION + 1 };
  /** A runner of an older rule set that found nothing: the text is stored as it is, cut at its limit. */
  const asIs: ThreadRunner = {
    redact: (text, cap) => Promise.resolve(ok({ text: text.slice(0, cap), redactions: 0, truncated: text.length > cap })),
    close: () => undefined,
    spent: () => false,
  };
  /** A command that names a listed file behind the size limit of a stored call. */
  const HIDDEN = `echo ${'a '.repeat(1_200)}; cat .env`;
  const LONG = `echo ${'a '.repeat(1_200)}`;

  beforeEach(() => { unwrap(repairAtStart(p)); });

  const spec = (rows: readonly FormRow[], over: Partial<AgentSpec> = {}): AgentSpec =>
    ({ agent: 'codex', nativeId: NATIVE, rows, ...over });
  const store = (rows: readonly FormRow[], over: Partial<AgentSpec> = {}, runner: ThreadRunner = engine) =>
    agentSession(p, spec(rows, over), { runner });
  const from = (rows: readonly FormRow[], over: Partial<AgentSpec> = {}) => () => ok(agentSource(p.root, spec(rows, over)));
  /** A call as an older tool table judged it: it read no command, so it found nothing. */
  const older = (row: FormRow): FormRow =>
    (row.type === 'tool_call' ? { ...row, use: { class: 'other', paths: [], commands: [] } } : row);
  const withArgs = (callId: string, tool: string, input: unknown): FormRow =>
    ({ ...called(callId, ''), type: 'tool_call', callId, tool, input, use: toolUseOf(CODEX, tool, input), imported: false });

  const paths = () => unwrap(pathsForHeader(header(ID)));
  const sideFile = () => storePath(p, paths().side);
  const side = () => JSON.parse(readFileSync(sideFile(), 'utf8')) as Record<string, unknown>;
  const setSide = (change: Record<string, unknown>) => writeFileSync(sideFile(), `${JSON.stringify({ ...side(), ...change })}\n`);
  const events = () => storedEvents(p, ID);
  const texts = () => events().map(event => event.text);

  it.each(['the source', 'the stored text'])(
    'drops the result of a script after one that it newly drops, judged by %s', async kind => {
      const script = (callId: string, code: string): FormRow => withArgs(callId, 'execute_typescript', { code });
      const rows = [
        script('c1', 'const kept = await developer__shell({ command: "cat .env" })'), resulted('c1', 'done'),
        script('c2', 'return kept'), resulted('c2', 'opaque value'),
      ];
      const goose = unwrap(sessionIdFor('reader', unwrap(parseAgentKey('goose')), NATIVE));
      await store([older(rows[0] as FormRow), ...rows.slice(1)], { agent: 'goose' });
      expect(storedEvents(p, goose).at(-1)?.text).toBe('opaque value');

      unwrap(await rerun({ ruleset: NEXT, ...(kind === 'the source' ? { formSources: from(rows, { agent: 'goose' }) } : {}) }));

      expect(storedEvents(p, goose).at(-1)?.text).toBe(LISTED_FILE_DROP);
      expect(leaks('opaque')).toEqual([]);
    },
  );

  it('runs a session of an older tool table, drops the stored result and only then stores the present version', async () => {
    const call = older(called('c1', 'cat .env'));
    await store([call, resulted('c1', 'opaque text'), call, resulted('c1', 'opaque copy')]);
    setSide({ tools: '0', later: 'kept field' });
    const before = side();
    expect(texts()).toEqual(['{"cmd":"cat .env"}', 'opaque text', '{"cmd":"cat .env"}', 'opaque copy']);

    expect(unwrap(await rerun())).toEqual({ sessions: 1, current: 0, strings: true, generation: 1, sourceMode: 'stored' });

    const kept = '{"paths":[],"commands":["cat .env"]}';
    const judged = [kept, LISTED_FILE_DROP, kept, LISTED_FILE_DROP];
    expect(texts()).toEqual(judged);
    expect(leaks('opaque')).toEqual([]);
    expect(side()).toEqual({ ...before, tools: '1' });
    expect(unwrap(await rerun())).toMatchObject({ sessions: 0, current: 1 });
    // The kept form of a dropped call stays as it is in a later pass.
    setSide({ tools: '0' });
    expect(unwrap(await rerun())).toMatchObject({ sessions: 1 });
    expect(texts()).toEqual(judged);
  });

  const open = unwrap(parseAgentKey('opencode'));
  const openId = unwrap(sessionIdFor('reader', open, NATIVE));
  const openCall = (tool: string, input: unknown): FormRow => {
    const callId = 'same-call';
    return { ...called(callId, ''), type: 'tool_call', callId, tool, input,
      use: toolUseOf(open, tool, input), imported: false };
  };
  const openResults = () => storedEvents(p, openId).filter(event => event.kind === 'tool_result').map(event => event.text);

  it.each(['stored text', 'source'])('keeps the later clean OpenCode result by %s when its call id repeats', async mode => {
    const call = openCall('bash', { command: 'cat .env' });
    const rows = [call, resulted('same-call', 'opaque text'),
      openCall('bash', { command: 'ls src' }), resulted('same-call', 'clean result')];
    await store([older(call), ...rows.slice(1)], { agent: 'opencode' });
    expect(openResults()).toEqual(['opaque text', 'clean result']);

    unwrap(await rerun({ ruleset: NEXT, ...(mode === 'source' ? { formSources: from(rows, { agent: 'opencode' }) } : {}) }));

    expect(openResults()).toEqual([LISTED_FILE_DROP, 'clean result']);
  });

  it('does not clear a hit when the later OpenCode call with the same id is cut', async () => {
    const call = older(openCall('bash', { command: 'cat .env' }));
    await store([call, resulted('same-call', 'opaque text'),
      openCall('unknown', { pad: LONG }), resulted('same-call', 'another result')], { agent: 'opencode' }, asIs);

    expect(unwrap(await rerun({ ruleset: NEXT }))).toMatchObject({ cut: [{ sessionId: openId, calls: 1 }] });
    expect(openResults()).toEqual([LISTED_FILE_DROP, LISTED_FILE_DROP]);
  });

  it('keeps the older version when the run stops before its end, and runs the session again', async () => {
    await store([older(called('c1', 'cat .env')), resulted('c1', 'opaque text')]);
    setSide({ tools: '0' });
    const stop = (name: RerunStep) => { if (name === 'headers') throw new Error('fixture crash'); };

    expect(await rerun({ onStep: stop })).toEqual(err('INTERNAL'));
    expect(side().tools).toBe('0');
    expect(unwrap(await rerun())).toMatchObject({ sessions: 1 });
    expect(side().tools).toBe('1');
  });

  it.each(['the source', 'the stored text'])(
    'drops the stored result of a call that names a session file, judged by %s', async kind => {
      const rows = [called('c1', 'cat .crush/crush.db'), resulted('c1', 'opaque text')];
      await store([older(rows[0] as FormRow), rows[1] as FormRow]);
      setSide({ tools: '0' });
      expect(texts()[1]).toBe('opaque text');

      unwrap(await rerun(kind === 'the source' ? { formSources: from(rows) } : {}));

      expect(texts()).toEqual(['{"cmd":"cat .crush/crush.db"}', LISTED_FILE_DROP]);
      expect(leaks('opaque')).toEqual([]);
    },
  );

  it('judges a stored call with the table of its agent', async () => {
    await store([withArgs('c1', 'exec_command', { cmd: 'ls src', justification: '.env' }), resulted('c1', 'opaque text')]);
    setSide({ tools: '0' });

    unwrap(await rerun());

    expect(texts()[1]).toBe('opaque text');
  });

  it.each([
    ['no side file', () => rmSync(sideFile())],
    ['a damaged side file', () => writeFileSync(sideFile(), '{')],
    ['a side file of a later version', () => setSide({ v: 2 })],
  ])('judges each stored call in the strict class for %s', async (_name, break_) => {
    await store([withArgs('c1', 'exec_command', { cmd: 'ls src', justification: '.env' }), resulted('c1', 'opaque text')]);
    break_();

    unwrap(await rerun({ ruleset: NEXT }));

    expect(texts()).toEqual([LISTED_FILE_DROP, LISTED_FILE_DROP]);
    expect(leaks('opaque')).toEqual([]);
  });

  it('counts a cut call that it can not judge, names the session and keeps the result', async () => {
    await store([called('c1', LONG), resulted('c1', 'opaque text'), called('c2', LONG), resulted('c2', 'opaque too')]);
    setSide({ tools: '0' });

    expect(unwrap(await rerun())).toMatchObject({ sessions: 1, cut: [{ sessionId: ID, calls: 2 }] });
    expect([texts()[1], texts()[3]]).toEqual(['opaque text', 'opaque too']);
  });

  it('drops the result of a cut call whose stored part names a listed file, and does not count it', async () => {
    await store([older(withArgs('c1', 'mystery', { cmd: 'cat .env', pad: LONG })), resulted('c1', 'opaque text')]);
    setSide({ tools: '0' });

    expect(unwrap(await rerun())).not.toHaveProperty('cut');
    expect(texts()).toEqual([LISTED_FILE_DROP, LISTED_FILE_DROP]);
  });

  it('drops the result of an open call that the stored offsets hold as clean', async () => {
    const call = older(called('c1', 'cat .env'));
    await store([call]);
    setSide({ tools: '0' });

    unwrap(await rerun());
    await store([call, resulted('c1', 'opaque text')]);

    expect(texts()[1]).toBe(LISTED_FILE_DROP);
    expect(leaks('opaque')).toEqual([]);
  });

  it('leaves a session with a damaged offsets file as it is, and finishes it after the file is repaired', async () => {
    await store([older(called('c1', 'cat .env')), resulted('c1', 'opaque text')]);
    setSide({ tools: '0' });
    oldSession(undefined, { started_at: '2027-01-01T00:00:00Z' });
    const file = storePath(p, paths().source);
    const good = readFileSync(file);
    writeFileSync(file, '{');
    const before = eventsFileText(p, ID);

    expect(unwrap(await rerun())).toMatchObject({ sessions: 1, current: 0, unreadable: [ID] });

    expect([eventsFileText(p, ID), side()['tools']]).toEqual([before, '0']);
    expect(header().redaction_floor).toBe(RULESET_VERSION);
    expect(leaks(SECRET)).toEqual([]);

    writeFileSync(file, good);
    expect(unwrap(await rerun())).toMatchObject({ sessions: 1, current: 1 });
    expect([texts()[1], side()['tools']]).toEqual([LISTED_FILE_DROP, '1']);
  });

  describe('with a command that still runs', () => {
    const later = [polled('c2', 7), resulted('c2', 'opaque late text')];
    const openPairs = () => unwrap(readSource(p, paths()))?.files['main']?.open_tool_pairs;

    it('drops the stored later output of a command that it now judges as a hit', async () => {
      await store([older(called('c1', 'cat .env')), resulted('c1', running(7, 'opaque first text')), ...later]);
      setSide({ tools: '0' });
      expect(texts()[3]).toBe('opaque late text');

      unwrap(await rerun());

      expect([texts()[1], texts()[3]]).toEqual([LISTED_FILE_DROP, LISTED_FILE_DROP]);
      expect(leaks('opaque')).toEqual([]);
    });

    it('keeps the stored later output of a clean command', async () => {
      await store([called('c1', 'ls src'), resulted('c1', running(7)), ...later]);
      setSide({ tools: '0' });

      unwrap(await rerun());

      expect(texts()[3]).toBe('opaque late text');
    });

    it('drops the later output that it judges by the uncut call of the source', async () => {
      const rows = [called('c1', HIDDEN), resulted('c1', running(7)), ...later];
      await store([older(rows[0] as FormRow), ...rows.slice(1)]);
      setSide({ tools: '0' });

      unwrap(await rerun({ formSources: from(rows) }));

      expect(texts()[3]).toBe(LISTED_FILE_DROP);
      expect(leaks('opaque')).toEqual([]);
    });

    it.each([
      ['the stored text', 'cat .env', () => ({})],
      ['the source', HIDDEN, () => ({ formSources: from([called('c1', HIDDEN), resulted('c1', running(7))]) })],
    ])('marks a session that it newly drops in the stored offsets, judged by %s', async (_kind, command, options) => {
      const first = [older(called('c1', command)), resulted('c1', running(7))];
      await store(first);
      setSide({ tools: '0' });
      expect(openPairs()).toEqual({ 'task:7': false });

      unwrap(await rerun(options()));
      expect(openPairs()).toEqual({ 'task:7': true });
      await store([...first, ...later]);

      expect(texts()[3]).toBe(LISTED_FILE_DROP);
      expect(leaks('opaque')).toEqual([]);
    });

    it('drops the result of an open write_stdin call of a session that it newly drops', async () => {
      const first = [older(called('c1', 'cat .env')), resulted('c1', running(7)), polled('c2', 7)];
      await store(first);
      setSide({ tools: '0' });

      unwrap(await rerun());
      await store([...first, resulted('c2', 'opaque late text')]);

      expect(texts()[3]).toBe(LISTED_FILE_DROP);
      expect(leaks('opaque')).toEqual([]);
    });
  });

  describe('with a source', () => {
    const hidden = [called('c1', HIDDEN), resulted('c1', 'opaque text')];
    const storeHidden = async () => {
      await store([older(hidden[0] as FormRow), hidden[1] as FormRow]);
      setSide({ tools: '0' });
    };

    it('judges a cut call by the uncut call of the source', async () => {
      await storeHidden();

      const report = unwrap(await rerun({ formSources: from(hidden) }));

      expect(report).not.toHaveProperty('cut');
      expect(report.sourceMode).toBe('source');
      expect(events()[0]?.text.startsWith('{"paths":[],"commands":["echo a a')).toBe(true);
      expect(texts()[1]).toBe(LISTED_FILE_DROP);
      expect(leaks('opaque')).toEqual([]);
    });

    it('does not use a source row with other content', async () => {
      await store([called('c1', 'ls src'), resulted('c1', 'the stored text')]);
      setSide({ tools: '0' });

      unwrap(await rerun({ formSources: from([called('c1', 'ls src'), resulted('c1', 'the content of the source now')]) }));

      expect(texts()[1]).toBe('the stored text');
    });

    it('redacts the uncut text of the source, so no part of a secret stays at the size limit', async () => {
      const token = ['gh', 'p_', 'Ab1Cd2Ef3Gh4Ij5Kl6', 'Mn7Op8Qr9St0Uv1Wx2'].join('');
      const full = `${'a '.repeat(990)}${token}`;
      await store([called('c1', 'ls src'), resulted('c1', full)], {}, asIs);
      expect(leaks(token.slice(0, 16)).length).toBeGreaterThan(0);

      unwrap(await rerun({ ruleset: NEXT, formSources: from([called('c1', 'ls src'), resulted('c1', full)]) }));

      expect(texts()[1] === unwrap(redactText(full, 2_000)).text).toBe(true);
      expect(leaks(token.slice(0, 12))).toEqual([]);
    });

    it('gives an encoded run of the source the same marker as the ingest', async () => {
      const run = 'QUJD'.repeat(400);
      const rows = [said(`look at ${run} here`)];
      await store(rows);

      unwrap(await rerun({ ruleset: NEXT, formSources: from(rows) }));

      expect(texts()).toEqual(['look at [DROPPED:encoded] here']);
      expect(leaks(run.slice(0, 64))).toEqual([]);
    });

    it('keeps the stored text when a thread fails on the text of the source', async () => {
      const rows = [said('please keep this line')];
      await store(rows);
      let made = 0;
      const makeRunner = () => (made++ === 0 ? spentAfterOne() : engine);

      const report = unwrap(await rerun({ ruleset: NEXT, formSources: from(rows), makeRunner }));

      expect([report.sourceMode, texts()]).toEqual(['source', ['please keep this line']]);
    });

    it('takes no text of a source that holds more characters than the limit', async () => {
      const rows = [said('please keep this line'), said('and this one')];
      await store(rows);
      const chars = 'please keep this line'.length + 'and this one'.length;
      const replayed = async (maxChars: number) => (await replayForm(p, {
        paths: paths(), sessionId: ID, source: agentSource(p.root, spec(rows)), skipImported: false,
        redact: engine.redact, canRead: () => true, maxChars, maxChunks: 1,
      }))?.rows.size;

      expect([await replayed(chars), await replayed(chars - 1)]).toEqual([2, undefined]);
    });

    it('counts equal calls of a copy as the ingest did, without the imported rows that it skipped', async () => {
      await store([said('the original session')], { nativeId: 'original' });
      const copy = { copyOf: { agent: 'codex', nativeId: 'original' } };
      const rows = [called('p1', HIDDEN, { imported: true }), resulted('p1', 'old', { imported: true }), ...hidden];
      await store([rows[0], rows[1], older(hidden[0] as FormRow), hidden[1]] as FormRow[], copy);
      setSide({ tools: '0' });
      expect(events()).toHaveLength(2);

      const report = unwrap(await rerun({ formSources: from(rows, copy) }));

      expect(report).not.toHaveProperty('cut');
      expect(texts()[1]).toBe(LISTED_FILE_DROP);
    });

    it('judges by the source a call that only a copy holds, and its source holds no more', async () => {
      await store([said('the original session')], { nativeId: 'original' });
      const copy = { copyOf: { agent: 'codex', nativeId: 'original' } };
      const rows = [called('c1', HIDDEN, { imported: true }), resulted('c1', 'opaque text', { imported: true })]
        .map((row, at): FormRow => ({ ...row, nativeId: `row_${at}`, onlyHere: true }));
      await store([older(rows[0] as FormRow), rows[1] as FormRow], copy);
      setSide({ tools: '0' });

      const report = unwrap(await rerun({ formSources: from(rows, copy) }));

      expect(report).not.toHaveProperty('cut');
      expect(texts()[1]).toBe(LISTED_FILE_DROP);
    });

    it.each([
      ['gives an error', () => err('NOT_FOUND')],
      ['is of another session', () => ok(agentSource(p.root, spec(hidden, { nativeId: 'another' })))],
      ['is of another agent', () => ok(agentSource(p.root, spec(hidden, { agent: 'pi' })))],
    ])('judges the stored text when the source %s', async (_name, formSources) => {
      await storeHidden();

      expect(unwrap(await rerun({ formSources }))).toMatchObject({ cut: [{ sessionId: ID, calls: 1 }] });
      expect(texts()[1]).toBe('opaque text');
    });

    it('does not open a source without consent', async () => {
      await storeHidden();
      let asked = 0;
      const formSources = () => { asked += 1; return from(hidden)(); };

      const report = unwrap(await rerun({ formSources, sourceGuard: { managed: true, current: () => false } }));

      expect([asked, report.sourceMode]).toEqual([0, 'stored']);
      expect(texts()[1]).toBe('opaque text');
    });

    it('reads no more rows when consent ends after the source is opened', async () => {
      await storeHidden();
      let opened = false;
      let reads = 0;
      const source = agentSource(p.root, spec(hidden));
      const formSources = () => ok({
        ...source,
        open: () => {
          opened = true;
          const read = unwrap(source.open(undefined));
          return ok({ fromStart: read.fromStart, next: () => { reads += 1; return read.next(); } });
        },
      });

      unwrap(await rerun({ formSources, sourceGuard: { managed: true, current: () => !opened } }));

      expect([reads, texts()[1]]).toEqual([0, 'opaque text']);
    });
  });

  describe('with a prompt in several pieces', () => {
    const secret = `MY_API_KEY=${SECRET}`;
    /** Text with no white space, so a piece ends at exactly 2,000 characters. */
    const filler = (length: number) => 'word.'.repeat(Math.ceil(length / 5)).slice(0, length);
    // The second border of the pieces is inside the secret value.
    const LONG_PROMPT = `${filler(3_980)},${secret},${filler(3_000)}`;

    const pieceTexts = () => events().filter(event => event.kind === 'system').map(event => event.text);

    it('has a fixture with a secret over the border of two pieces', async () => {
      await store([said(LONG_PROMPT)], {}, asIs);

      expect(pieceTexts().map(text => text.length)).toEqual([2_000, 2_000, 2_000, LONG_PROMPT.length - 6_000]);
      expect(pieceTexts()[1]?.endsWith(SECRET.slice(0, 8))).toBe(true);
      expect(unwrap(redactText(LONG_PROMPT, 8_000)).text.includes(SECRET.slice(8))).toBe(false);
    });

    it.each([
      ['stored text', () => ({})],
      ['text of the source', () => ({ formSources: from([said(LONG_PROMPT)]) })],
    ])('redacts the joined %s and keeps each piece in its place', async (_name, options) => {
      await store([said(LONG_PROMPT), replied('done')], {}, asIs);
      const before = events();
      const kept = side();

      unwrap(await rerun({ ruleset: NEXT, ...options() }));

      const after = events();
      expect(after.map(event => [event.seq, event.kind, event.source_uid]))
        .toEqual(before.map(event => [event.seq, event.kind, event.source_uid]));
      const pieces = pieceTexts();
      expect(pieces.join('') === unwrap(redactText(LONG_PROMPT, 8_000)).text).toBe(true);
      expect(pieces.every(text => text.length <= 2_000)).toBe(true);
      // The first piece keeps its text. The marker is longer than the value, so a full piece passes its last
      // characters on to the next one.
      expect([pieces[0] === before[0]?.text, pieces[3]?.endsWith(before[3]?.text ?? '-')]).toEqual([true, true]);
      expect(after.slice(0, 4).map(event => event.redactions)).toEqual([1, 0, 0, 0]);
      expect([SECRET.slice(0, 8), SECRET.slice(8)].flatMap(leaks)).toEqual([]);
      expect(side()).toEqual(kept);
    });

    it('keeps each border at its place in the text when the pieces have room', async () => {
      const prompt = `${secret} ${`${'long-word-'.repeat(5).slice(0, 49)} `.repeat(100)}`;
      await store([said(prompt)], {}, asIs);
      const before = pieceTexts();

      unwrap(await rerun({ ruleset: NEXT }));

      const after = pieceTexts();
      expect(after).toHaveLength(before.length);
      expect(after[0]?.includes(SECRET)).toBe(false);
      expect(after.slice(1)).toEqual(before.slice(1));
      expect(after.join('') === unwrap(redactText(prompt, 8_000)).text).toBe(true);
    });

    it('takes a new title through the header step', async () => {
      await store([said(RAW)], {}, asIs);
      expect(header(ID).title).toContain(SECRET);

      unwrap(await rerun({ ruleset: NEXT }));

      expect(header(ID).title).toContain('[REDACTED:');
      expect(leaks(SECRET)).toEqual([]);
    });

    it('joins pieces that lie in two pages of the events file', async () => {
      const answers = Array.from({ length: RERUN_PAGE - 2 }, (_, i) => replied(`answer ${i}`));
      await store([...answers, said(LONG_PROMPT)], {}, asIs);

      unwrap(await rerun({ ruleset: NEXT }));

      expect(events().map(event => event.seq)).toEqual(Array.from({ length: RERUN_PAGE + 2 }, (_, i) => i + 1));
      expect([SECRET.slice(0, 8), SECRET.slice(8)].flatMap(leaks)).toEqual([]);
    });

    it('keeps the pieces of a prompt whose append was cut short', async () => {
      await store([said(LONG_PROMPT)], {}, asIs);
      const file = storePath(p, paths().events);
      writeFileSync(file, readFileSync(file, 'utf8').split('\n').slice(0, 3).map(line => `${line}\n`).join(''));

      unwrap(await rerun({ ruleset: NEXT, formSources: from([said(LONG_PROMPT)]) }));

      expect(events()).toHaveLength(3);
      const stored = unwrap(redactText(LONG_PROMPT.slice(0, 6_000), 6_000)).text;
      expect(pieceTexts().join('') === stored).toBe(true);
    });
  });
});
