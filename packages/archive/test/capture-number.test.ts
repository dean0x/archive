// Each stored header has a number of its own, `capture_seq`. The raise of `gen_record` reserves it before the header is
// written, so a process that stops before `published` leaves a number that no later write takes. A stop here is a throw
// at a write step: the files are the ones that a killed process leaves. `writer-crash.test.ts` and
// `agent-group.test.ts` kill a real process.
import { rmSync } from 'node:fs';
import { err } from '@internal/contract';
import type { ProjectRef, Result, SessionHeader, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { consumedEntries, fixtureBatch } from '../../../tests/helpers/capture-batch.js';
import { listSessions, readEvents } from '../src/api.js';
import { forgetSessions } from '../src/forget.js';
import { checkActiveProject } from '../src/project.js';
import { findHeader, scanAllHeaders } from '../src/store/headers.js';
import { repairAtStart } from '../src/store/repair.js';
import { clearUnpublished, readState, writeState } from '../src/store/state.js';
import { WRITE_STEPS, writeBatch, writeGroup } from '../src/store/writer.js';
import type { WriteStep } from '../src/store/writer.js';

const IDS = [1, 2, 3, 4, 5, 6, 7].map(n => `00000000-0000-4000-8000-00000000000${n}` as SessionId);
const [S1, S2, S3, S4, S5, S6, S7] = IDS as [SessionId, SessionId, SessionId, SessionId, SessionId, SessionId, SessionId];

let p: ProjectRef;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot()));
  unwrap(repairAtStart(p));
});
afterEach(() => rmSync(p.root, { recursive: true, force: true }));

const state = () => unwrap(readState(p));
const header = (id: SessionId): SessionHeader => unwrap(findHeader(p, id));
const batch = (id: SessionId) => fixtureBatch(id, 0, 2);
const write = (id: SessionId) => unwrap(writeBatch(p, batch(id)));
const listedIds = () => unwrap(listSessions(p, {})).sessions.map(session => session.session_id).toSorted();

/** Stop the write before the step number `count` of this name, from 1. */
function stopBefore(step: WriteStep, count = 1): (reached: WriteStep) => void {
  let seen = 0;
  return reached => {
    if (reached === step && ++seen === count) throw new Error('invented stop');
  };
}

/** The write stopped. The next writer is a process that was alive before: it has no mark of the stopped one. */
function stopped(result: Result<unknown>): void {
  expect(result).toEqual(err('INTERNAL'));
  clearUnpublished(p);
}

/** A reader that goes on from its cursor. At each read, `published` and `gen_record` are not below the last one. */
function reader() {
  const got = new Set<SessionId>();
  let cursor = 0;
  let last = { published: 0, gen_record: 0 };
  return {
    got,
    read(): void {
      const page = unwrap(listSessions(p, { afterCursor: cursor }));
      for (const session of page.sessions) got.add(session.session_id);
      cursor = page.cursor;
      const { published, gen_record } = state();
      expect([published >= last.published, gen_record >= last.gen_record]).toEqual([true, true]);
      last = { published, gen_record };
    },
  };
}

function expectOwnNumbers(): void {
  const numbers = unwrap(scanAllHeaders(p)).map(one => one.capture_seq).filter(number => number > 0);
  expect(new Set(numbers).size).toBe(numbers.length);
}

/** What the next run does: the repair at the start, then a read of each session from its stored offsets. */
function nextRun(ids: readonly SessionId[]): void {
  unwrap(repairAtStart(p));
  for (const id of ids) {
    const from = consumedEntries(p, id);
    if (from < 2) unwrap(writeBatch(p, fixtureBatch(id, from, 2)));
  }
}

function expectWhole(ids: readonly SessionId[]): void {
  for (const id of ids) {
    expect(unwrap(readEvents(p, id, { limit: 10 })).events.map(event => [event.seq, event.text]))
      .toEqual([[1, 'turn 0'], [2, 'turn 1']]);
  }
  expect(listedIds()).toEqual(ids.toSorted());
  expectOwnNumbers();
}

describe('a stop of a process before a header is published', () => {
  // A Claude Code batch has no side file, so it has no `side` step.
  it.each(WRITE_STEPS.filter(step => step !== 'side'))('before the %s step of a single write gives no number twice', step => {
    write(S1);
    const cursor = reader();
    cursor.read();

    stopped(writeBatch(p, batch(S2), { onStep: stopBefore(step) }));
    cursor.read();
    write(S3);
    cursor.read();

    expectOwnNumbers();
    nextRun([S2]);
    cursor.read();
    expectWhole([S1, S2, S3]);
    expect([...cursor.got].toSorted()).toEqual([S1, S2, S3]);
  });

  it.each([['header', 1], ['header', 2], ['header', 3], ['publish', 1]] as const)(
    'before the step %s number %i of a group write gives no number twice', (step, count) => {
      write(S1);
      const cursor = reader();
      cursor.read();

      stopped(writeGroup(p, [S2, S3, S4].map(id => ({ batch: batch(id) })), { onStep: stopBefore(step, count) }));
      cursor.read();
      write(S5);
      cursor.read();
      expect(unwrap(writeGroup(p, [S6, S7].map(id => ({ batch: batch(id) })))).failed).toBe(false);
      cursor.read();

      expectOwnNumbers();
      nextRun([S2, S3, S4]);
      cursor.read();
      expectWhole(IDS);
      expect([...cursor.got].toSorted()).toEqual(IDS);
    },
  );
});

describe('the number of a header', () => {
  it('is above published and gen_record, and a forget runs where published is above gen_record', () => {
    write(S1);
    write(S2);
    unwrap(writeState(p, { ...state(), published: 20 }));

    expect(forgetSessions(p, [S1])).toMatchObject({ ok: true, value: { tombstoned: 1 } });

    unwrap(writeState(p, { ...state(), published: 40 }));
    write(S3);
    expect(header(S3).capture_seq).toBeGreaterThan(40);
    expect(state()).toMatchObject({ published: header(S3).capture_seq, gen_record: header(S3).capture_seq });
  });

  it('is the reserved one after writes that change only the status, so it can jump', () => {
    write(S1);
    for (const hour of [1, 2, 3]) {
      unwrap(writeBatch(p, fixtureBatch(S1, 2, 2, { endedAt: `2026-12-14T0${hour}:00:00Z` })));
    }
    write(S2);

    expect(header(S1).capture_seq).toBe(1);
    expect(header(S2).capture_seq).toBe(state().gen_record);
    expect(state().published).toBe(header(S2).capture_seq);
    expectOwnNumbers();
  });

  it('of each repaired header comes from a raise of its own', () => {
    for (const id of [S1, S2]) stopped(writeBatch(p, batch(id), { onStep: stopBefore('source') }));
    unwrap(writeState(p, { ...state(), published: 20 }));

    unwrap(repairAtStart(p));

    expect([S1, S2].map(id => header(id).capture_seq).toSorted((a, b) => a - b)).toEqual([21, 22]);
    expect(state()).toMatchObject({ published: 22, gen_record: 22 });
  });
});
