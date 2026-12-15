import { appendFileSync, existsSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, SessionHeader } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { OTHER_SESSION, SESSION, STARTED_AT, fixtureBatch, fixtureEvent } from '../../../tests/helpers/capture-batch.js';
import { appendFixtureTombstone, fixtureState, writeFixtureState } from '../../../tests/helpers/record-fixture.js';
import { currentCursor, listSessions, readEvents } from '../src/api.js';
import { withLock } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';
import { findHeader, writeHeader } from '../src/store/headers.js';
import { SESSIONS_PATH, STATE_PATH, pathsForHeader } from '../src/store/paths.js';
import { readSource } from '../src/store/sources.js';
import { readState } from '../src/store/state.js';
import { WRITE_STEPS, writeBatch } from '../src/store/writer.js';
import type { CaptureOptions, Indexer, WriteStep } from '../src/store/writer.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

const header = (id = SESSION): SessionHeader => unwrap(findHeader(p, id));
const state = () => unwrap(readState(p));
const paths = (id = SESSION) => unwrap(pathsForHeader(header(id)));
const eventsFile = (id = SESSION) => join(p.root, paths(id).events);
const seqs = (id = SESSION) => unwrap(readEvents(p, id, { limit: 1_000 })).events.map(e => e.seq);
const untouched = () => !existsSync(join(p.root, SESSIONS_PATH)) && !existsSync(join(p.root, STATE_PATH));

function capture(from: number, to: number, options: CaptureOptions = {}, id = SESSION) {
  return unwrap(writeBatch(p, fixtureBatch(id, from, to), options));
}

const fakeIndexer = (overrides: Partial<Indexer> = {}): Indexer & { calls: SessionHeader[] } => {
  const calls: SessionHeader[] = [];
  return {
    calls,
    indexSession: (_p, h) => { calls.push(h); return ok({ complete: true }); },
    removeSessions: () => ok({ complete: true }),
    ...overrides,
  };
};

it('writes a new session in the order of the write steps and then publishes it', () => {
  const steps: WriteStep[] = [];
  const result = capture(0, 3, { onStep: step => steps.push(step) });

  expect(steps).toEqual([...WRITE_STEPS]);
  expect(result).toEqual({
    outcome: 'published', appended: 3, captureSeq: 1, eventCount: 3, indexed: true, indexError: null,
  });
  expect(header()).toMatchObject({
    project_id: p.projectId, event_count: 3, capture_seq: 1, status: 'open', started_at: STARTED_AT,
    last_event_at: fixtureEvent(2).ts, redaction: { rules: 'fixture', version: 3 }, redaction_floor: 3,
  });
  expect(state()).toMatchObject({ published: 1, gen_record: 1 });
  expect(seqs()).toEqual([1, 2, 3]);
  expect(unwrap(listSessions(p, {})).sessions.map(s => s.session_id)).toEqual([SESSION]);
  expect(unwrap(currentCursor(p))).toBe(1);
  const source = unwrap(readSource(p, paths()));
  expect(source?.files['main']).toMatchObject({ offset: 3, last_seq: 3 });
  expect(statSync(eventsFile()).mode & 0o777).toBe(0o600);
});

it('stores the HMAC key once, before the first event line is written', () => {
  let keyAtAppend: string | undefined;
  let eventsAtAppend = true;
  capture(0, 2, {
    onStep: step => {
      if (step !== 'append') return;
      keyAtAppend = state().hmac_key;
      eventsAtAppend = existsSync(join(p.root, SESSIONS_PATH, '2026', '12', `${SESSION}${NAMES.jsonlSuffix}`));
    },
  });
  expect(keyAtAppend).toMatch(/^[0-9a-f]{64}$/u);
  expect(eventsAtAppend).toBe(false);
  capture(2, 4);
  expect(state().hmac_key).toBe(keyAtAppend);
});

it('raises the record generation before the first data write and again for each hold', () => {
  const seen: Array<[string, number, boolean]> = [];
  capture(0, 1, {
    pause: point => seen.push([point, state().gen_record, existsSync(join(p.root, SESSIONS_PATH))]),
  });
  expect(seen).toEqual([['generation-raised', 1, false], ['published', 1, true]]);
  capture(1, 2);
  expect(state().gen_record).toBe(2);
});

it('takes the next seq from the last events line, never from the header', () => {
  capture(0, 3);
  unwrap(writeHeader(p, { ...header(), event_count: 1 }));
  expect(capture(3, 4)).toMatchObject({ outcome: 'published', appended: 1, eventCount: 4 });
  expect(seqs()).toEqual([1, 2, 3, 4]);
});

it('does not append an event again when the offsets lag behind the events file', () => {
  capture(0, 3);
  rmSync(join(p.root, paths().source));
  expect(capture(0, 3)).toMatchObject({ outcome: 'status', appended: 0, captureSeq: 1, eventCount: 3 });
  expect(seqs()).toEqual([1, 2, 3]);
  expect(unwrap(readSource(p, paths()))?.files['main']?.last_seq).toBe(3);
});

it('changes the status only: same capture_seq, same published, a higher record generation', () => {
  capture(0, 2);
  const before = state();
  const end = unwrap(writeBatch(p, { ...fixtureBatch(SESSION, 2, 2), endedAt: '2026-12-14T01:00:00Z' }));
  expect(end).toMatchObject({ outcome: 'status', appended: 0, captureSeq: 1 });
  expect(header()).toMatchObject({ status: 'ended', ended_at: '2026-12-14T01:00:00Z', capture_seq: 1, event_count: 2 });
  expect(state()).toEqual({ ...before, gen_record: before.gen_record + 1 });

  unwrap(writeBatch(p, fixtureBatch(SESSION, 2, 2)));
  expect(header()).toMatchObject({ status: 'open', ended_at: '2026-12-14T01:00:00Z', capture_seq: 1 });
  expect(state().published).toBe(1);
});

it('writes nothing for a tombstoned session, not even an initial header or a state file', () => {
  unwrap(appendFixtureTombstone(p, { n: 1, session_id: SESSION, deleted_at: STARTED_AT, reason: 'forget' }));
  expect(capture(0, 3)).toMatchObject({ outcome: 'tombstoned', appended: 0 });
  expect(untouched()).toBe(true);
});

it('writes nothing for a new session that has no event', () => {
  expect(capture(0, 0)).toMatchObject({ outcome: 'nothing', appended: 0 });
  expect(untouched()).toBe(true);
});

it('cuts a partial last line before it appends', () => {
  capture(0, 2);
  appendFileSync(eventsFile(), '{"seq":3,"ts":');
  capture(2, 3);
  const lines = readFileSync(eventsFile(), 'utf8').split('\n');
  expect(lines.pop()).toBe('');
  expect(lines.map(line => (JSON.parse(line) as { seq: number }).seq)).toEqual([1, 2, 3]);
});

it('takes a capture_seq above the published value that earlier sessions left, also after a forget', () => {
  unwrap(writeFixtureState(p, fixtureState({ published: 5 })));
  expect(capture(0, 1)).toMatchObject({ captureSeq: 6 });
  expect(state().published).toBe(6);
});

it('gives each capture its own capture_seq in publish order across sessions', () => {
  capture(0, 1, {}, SESSION);
  capture(0, 1, {}, OTHER_SESSION);
  capture(1, 2, {}, SESSION);
  expect([header(SESSION).capture_seq, header(OTHER_SESSION).capture_seq]).toEqual([3, 2]);
  expect(unwrap(listSessions(p, {})).sessions.map(s => s.session_id)).toEqual([OTHER_SESSION, SESSION]);
});

it('keeps the lowest rule set version as the floor and the newest as the current set', () => {
  const floors = [3, 2, 4].map(version => {
    unwrap(writeBatch(p, fixtureBatch(SESSION, version, version + 1, { redactionVersion: version })));
    return [header().redaction.version, header().redaction_floor];
  });
  expect(floors).toEqual([[3, 3], [2, 2], [4, 2]]);
});

it.each([
  ['more events than one hold may take', (b: ReturnType<typeof fixtureBatch>) => ({ ...b, events: Array.from({ length: 1_001 }, (_, i) => fixtureEvent(i)) }), 'INPUT_TOO_LARGE'],
  ['an event of an unknown kind', (b: ReturnType<typeof fixtureBatch>) => ({ ...b, events: [{ ...fixtureEvent(0), kind: 'thinking' }] }), 'BAD_INPUT'],
  ['an event with an extra field', (b: ReturnType<typeof fixtureBatch>) => ({ ...b, events: [{ ...fixtureEvent(0), path: '/x' }] }), 'BAD_INPUT'],
  ['an event text over its cap', (b: ReturnType<typeof fixtureBatch>) => ({ ...b, events: [{ ...fixtureEvent(0), text: 'x'.repeat(8_001) }] }), 'BAD_INPUT'],
  ['a session id that is not a uuid', (b: ReturnType<typeof fixtureBatch>) => ({ ...b, sessionId: '../x' }), 'BAD_INPUT'],
  ['an end time that is not UTC', (b: ReturnType<typeof fixtureBatch>) => ({ ...b, endedAt: 'yesterday' }), 'BAD_INPUT'],
  ['offsets with a bad file key', (b: ReturnType<typeof fixtureBatch>) => ({ ...b, source: { ...b.source, files: { '../x': b.source.files['main'] } } }), 'BAD_INPUT'],
])('refuses %s before it writes anything', (_name, mutate, code) => {
  expect(writeBatch(p, mutate(fixtureBatch(SESSION, 0, 2)) as never)).toEqual(err(code as 'BAD_INPUT'));
  expect(untouched()).toBe(true);
});

it('stops with the lock busy and no write when the hold deadline is over before the first write', () => {
  let now = 0;
  const result = writeBatch(p, fixtureBatch(SESSION, 0, 2), {
    clock: () => now,
    onStep: step => { if (step === 'tombstones') now = 5_000; },
  });
  expect(result).toEqual(err('LOCK_BUSY'));
  expect(untouched()).toBe(true);
});

it('keeps what is published and skips the index step when the deadline ends after publication', () => {
  let now = 0;
  const indexer = fakeIndexer();
  const result = unwrap(writeBatch(p, fixtureBatch(SESSION, 0, 2), {
    clock: () => now, indexer, onStep: step => { if (step === 'index') now = 5_000; },
  }));
  expect(result).toMatchObject({ outcome: 'published', eventCount: 2, indexed: false, indexError: null });
  expect(indexer.calls).toEqual([]);
  expect(state().published).toBe(1);
  expect(seqs()).toEqual([1, 2]);
});

it('indexes the published session after the state shows publication, with the deadline of the hold', () => {
  let published = -1;
  const indexer = fakeIndexer({
    indexSession: (_p, h, deadline) => {
      published = state().published;
      expect(deadline.expired()).toEqual(ok(false));
      expect(h.event_count).toBe(2);
      return ok({ complete: false });
    },
  });
  expect(capture(0, 2, { indexer })).toMatchObject({ indexed: false, indexError: null });
  expect(published).toBe(1);
});

it.each([
  ['a failed index step', () => err('IO_ERROR'), 'IO_ERROR'],
  ['an index step that throws', () => { throw new Error('boom'); }, 'INTERNAL'],
])('never undoes the published record after %s', (_name, indexSession, code) => {
  const indexer = fakeIndexer({ indexSession: indexSession as Indexer['indexSession'] });
  expect(capture(0, 2, { indexer })).toMatchObject({ outcome: 'published', indexed: false, indexError: code });
  expect(seqs()).toEqual([1, 2]);
  expect(state().published).toBe(1);
});

it('checks the tombstones again before it indexes', () => {
  const indexer = fakeIndexer();
  const result = capture(0, 2, {
    indexer,
    onStep: step => {
      if (step === 'index') {
        unwrap(appendFixtureTombstone(p, { n: 1, session_id: SESSION, deleted_at: STARTED_AT, reason: 'forget' }));
      }
    },
  });
  expect(result).toMatchObject({ outcome: 'published', indexed: false });
  expect(indexer.calls).toEqual([]);
});

it('stops every write with UNTRUSTED_FILE when the state file is a link', () => {
  symlinkSync(join(p.root, NAMES.dataDir, NAMES.project), join(p.root, STATE_PATH));
  expect(writeBatch(p, fixtureBatch(SESSION, 0, 1))).toEqual(err('UNTRUSTED_FILE'));
  expect(existsSync(join(p.root, SESSIONS_PATH))).toBe(false);
});

it('does not wait for the lock when another holder has it', () => {
  const result = withLock(p, 0, 2_000, () => ok(writeBatch(p, fixtureBatch(SESSION, 0, 1), { waitMs: 0 })));
  expect(unwrap(result)).toEqual(err('LOCK_BUSY'));
  expect(untouched()).toBe(true);
});

it('takes one hold for the most events that the contract allows and stays inside the hold deadline', () => {
  const start = performance.now();
  expect(capture(0, 1_000)).toMatchObject({ outcome: 'published', appended: 1_000, eventCount: 1_000 });
  expect(performance.now() - start).toBeLessThan(2_000);
  expect(seqs()).toHaveLength(1_000);
});
