// Each stored header has a number of its own, `capture_seq`. The raise of `gen_record` reserves it before the header is
// written, so a process that stops before `published` leaves a number that no later write takes. A stop here is a throw
// at a write step: the files are the ones that a killed process leaves. `writer-crash.test.ts` and
// `agent-group.test.ts` kill a real process. A store where sessions share a number, as an earlier version could leave
// it, is made by hand.
import { rmSync } from 'node:fs';
import { err, ok } from '@internal/contract';
import type { ProjectRef, Result, SessionHeader, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { consumedEntries, fixtureBatch } from '../../../tests/helpers/capture-batch.js';
import { scanArchive } from '../../curation/src/shell/worker-scan.js';
import type { ScanInput } from '../../curation/src/shell/worker-scan.js';
import { sessionOrigins } from '../src/agents/origin.js';
import { listRecentSessions, listSessions, readEvents } from '../src/api.js';
import { forgetSessions } from '../src/forget.js';
import { reindex } from '../src/maintenance.js';
import { checkActiveProject } from '../src/project.js';
import { redactText } from '../src/redact/engine.js';
import { rerunRedaction } from '../src/redact/rerun.js';
import type { ThreadRunner } from '../src/redact/runner.js';
import { findHeader, scanAllHeaders, writeHeader } from '../src/store/headers.js';
import { repairAtStart } from '../src/store/repair.js';
import { clearUnpublished, readState, writeState } from '../src/store/state.js';
import { appendTombstone } from '../src/store/tombstones.js';
import { WRITE_STEPS, writeBatch, writeGroup } from '../src/store/writer.js';
import type { WriteStep } from '../src/store/writer.js';

/** The count of renames that still work. Each write of the state or of a header ends with one. */
const disk = vi.hoisted(() => ({ renames: Number.POSITIVE_INFINITY }));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const renameSync: typeof actual.renameSync = (from, to) => {
    if (disk.renames === 0) throw new Error('invented stop');
    disk.renames -= 1;
    actual.renameSync(from, to);
  };
  return { ...actual, default: { ...actual, renameSync }, renameSync };
});

const IDS = [1, 2, 3, 4, 5, 6, 7].map(n => `00000000-0000-4000-8000-00000000000${n}` as SessionId);
const [S1, S2, S3, S4, S5, S6, S7] = IDS as [SessionId, SessionId, SessionId, SessionId, SessionId, SessionId, SessionId];

let p: ProjectRef;
beforeEach(() => {
  disk.renames = Number.POSITIVE_INFINITY;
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

describe('a store where sessions share a number', () => {
  const FIVE = IDS.slice(0, 5);
  const engine: ThreadRunner = {
    redact: (text, cap) => Promise.resolve(redactText(text, cap)), close: () => undefined, spent: () => false,
  };

  /** Change the header of a session by hand. */
  function place(id: SessionId, changes: Partial<SessionHeader>): void {
    unwrap(writeHeader(p, { ...header(id), ...changes }));
  }

  /** Sessions 1 to 5 get the numbers 1 to 5. Then each named session gets the given number by hand. */
  function share(numbers: Readonly<Record<number, number>>): void {
    for (const id of FIVE) write(id);
    for (const [n, capture_seq] of Object.entries(numbers)) place(FIVE[Number(n) - 1] as SessionId, { capture_seq });
  }

  const numberOf = (n: number): number => header(FIVE[n - 1] as SessionId).capture_seq;
  const idsOf = (page: { readonly sessions: readonly SessionHeader[] }) => page.sessions.map(session => session.session_id);

  it.each([
    ['a pair below published', { 2: 1 }, [1, 3, 4, 5]],
    ['a pair above published', { 4: 9, 5: 9 }, [1, 2, 3, 4]],
    ['three sessions with one number', { 2: 1, 3: 1 }, [1, 4, 5]],
    ['two pairs', { 2: 1, 4: 3 }, [1, 3, 5]],
  ])('gets from the repair a number for each session of %s, and loses nothing', (_name, numbers, kept) => {
    share(numbers);
    const before = kept.map(numberOf);
    const { published } = state();

    expect(unwrap(repairAtStart(p))).toMatchObject({ complete: true, damaged: 0 });

    expect(kept.map(numberOf)).toEqual(before);
    for (const n of [1, 2, 3, 4, 5].filter(one => !kept.includes(one))) expect(numberOf(n)).toBeGreaterThan(published);
    expectWhole(FIVE);
    expect(state().published).toBe(Math.max(...[1, 2, 3, 4, 5].map(numberOf)));
  });

  it('lets the session with the earlier last event keep the number', () => {
    write(S1);
    write(S2);
    place(S1, { capture_seq: 1, last_event_at: '2026-12-14T02:00:00Z' });
    place(S2, { capture_seq: 1, last_event_at: '2026-12-14T01:00:00Z' });

    unwrap(repairAtStart(p));

    expect(header(S2).capture_seq).toBe(1);
    expect(header(S1).capture_seq).toBeGreaterThan(2);
  });

  // Three sessions hold one number: the repair writes the state, a header and the state for each of the two that move.
  it.each([
    ['the raise', 1, 0, 5], ['the header', 2, 1, 5], ['the publish', 3, 1, 6],
  ])('is complete after the next start where a repair stops after %s', (_name, renames, moved, published) => {
    share({ 2: 1, 3: 1 });
    disk.renames = renames;

    expect(repairAtStart(p).ok).toBe(false);

    disk.renames = Number.POSITIVE_INFINITY;
    expect([[2, 3].filter(n => numberOf(n) !== 1).length, state().published]).toEqual([moved, published]);
    unwrap(repairAtStart(p));
    expectWhole(FIVE);
  });

  /** A repair whose hold time is over right after its start, as a slow scan of the headers gives. */
  function lateRepair() {
    let calls = 0;
    return unwrap(repairAtStart(p, { clock: () => (calls++ < 1 ? 0 : 60_000) }));
  }

  it('is left for the next repair where the hold time ends', () => {
    share({ 2: 1, 3: 1 });

    expect(lateRepair()).toMatchObject({ complete: false });

    expect([2, 3].filter(n => numberOf(n) !== 1)).toHaveLength(1);
    expect(unwrap(repairAtStart(p))).toMatchObject({ complete: true });
    expectWhole(FIVE);
  });

  it('moves one session in each round where the hold time is over before the first one', () => {
    share({ 2: 1, 3: 1 });

    const moved = [1, 2].map(() => {
      expect(lateRepair()).toMatchObject({ complete: false });
      return [2, 3].filter(n => numberOf(n) !== 1).length;
    });

    expect(moved).toEqual([1, 2]);
    expectWhole(FIVE);
    expect(unwrap(repairAtStart(p))).toMatchObject({ complete: true });
  });

  it('repairs one header in each round where the hold time is over before the first one', () => {
    for (const id of [S1, S2]) stopped(writeBatch(p, batch(id), { onStep: stopBefore('source') }));

    expect([lateRepair().repaired, lateRepair().repaired]).toEqual([1, 1]);

    expectWhole([S1, S2]);
    expect(unwrap(repairAtStart(p))).toMatchObject({ complete: true, repaired: 0 });
  });

  it('leaves the header for the next round where a round that is out of time moved a session', () => {
    share({ 2: 1 });
    stopped(writeBatch(p, batch(S6), { onStep: stopBefore('source') }));

    expect(lateRepair()).toMatchObject({ repaired: 0, complete: false });
    expect(numberOf(2)).not.toBe(1);
    expect(lateRepair()).toMatchObject({ repaired: 1 });

    expectWhole([...FIVE, S6]);
    expect(unwrap(repairAtStart(p))).toMatchObject({ complete: true, repaired: 0 });
  });

  it('works before the repair, and a page of the list stops below the pair', async () => {
    share({ 3: 2 });

    expect(unwrap(listRecentSessions(p, {})).sessions).toHaveLength(5);
    const first = unwrap(listSessions(p, {}));
    expect([idsOf(first), first.cursor]).toEqual([[S1], 1]);
    expect(listSessions(p, { afterCursor: 1 })).toEqual(ok({ sessions: [], cursor: 1 }));
    // A cursor at the number of the pair or above it goes on.
    expect(idsOf(unwrap(listSessions(p, { afterCursor: 2 })))).toEqual([S4, S5]);
    expect(forgetSessions(p, [S5])).toMatchObject({ ok: true });
    expect(reindex(p)).toMatchObject({ ok: true });
    expect(await rerunRedaction(p, { makeRunner: () => engine })).toMatchObject({ ok: true });

    unwrap(repairAtStart(p));

    expect(idsOf(unwrap(listSessions(p, { afterCursor: 1 })))).toEqual([S2, S4, S3]);
    expectWhole([S1, S2, S3, S4]);
  });

  it('is said by the list of recent sessions, also where it does not give both of the pair', () => {
    share({ 2: 1 });

    const page = unwrap(listRecentSessions(p, { limit: 1 }));
    expect([page.sessions.length, page.sharedNumber]).toEqual([1, true]);

    unwrap(repairAtStart(p));
    expect('sharedNumber' in unwrap(listRecentSessions(p, {}))).toBe(false);
  });

  it('keeps the number of the session that is left where the other one of a pair is deleted', () => {
    share({ 2: 1 });
    // The deleted session has the earlier last event, so it would keep the number.
    place(S1, { capture_seq: 1, last_event_at: '2026-12-14T03:00:00Z' });
    unwrap(appendTombstone(p, { sessionId: S2, reason: 'forget', deletedAt: '2026-12-14T04:00:00Z' }));

    expect(idsOf(unwrap(listSessions(p, {})))).toEqual([S1, S3, S4, S5]);
    unwrap(repairAtStart(p));

    expect(header(S1).capture_seq).toBe(1);
    expectWhole([S1, S3, S4, S5]);
  });
});

describe('the first run of the curation on a store where sessions share a number', () => {
  const idOf = (n: number): SessionId => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000` as SessionId;
  const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, at) => from + at);
  // Sessions 6 to 10 and 16 to 20 started last. The others are old ones that a later import stored.
  const NEWEST = [...range(6, 10), ...range(16, 20)];

  beforeEach(() => {
    for (const n of range(1, 25)) {
      const made = fixtureBatch(idOf(n), 0, 2);
      const second = String(n).padStart(2, '0');
      const started_at = NEWEST.includes(n) ? `2026-12-14T00:00:${second}Z` : `2026-03-01T00:00:${second}Z`;
      unwrap(writeBatch(p, { ...made, meta: { ...made.meta, started_at } }));
    }
  });

  /** One run of the curation: the scan, then the positions that it gives are stored. */
  function curator() {
    const positions = new Map<SessionId, { scanSeq: number; deliverSeq: number; userEvents: number }>();
    let stored: Omit<ScanInput, 'positionsOf'> = { header: { position: 0, upper: null }, delivery: 0 };
    const archive = { listRecentSessions, listSessions, readEvents, sessionOrigins } as Parameters<typeof scanArchive>[1];
    return {
      stored: () => ({ ...stored, positions: positions.size }),
      /** The sessions that wait for the model, or the code of a run that stored nothing. */
      run(): SessionId[] | string {
        const outcome = scanArchive(p, archive, { headerPage: 100, eventPage: 100 }, {
          ...stored,
          positionsOf: ids => ok(new Map(ids.flatMap(id => {
            const at = positions.get(id);
            return at === undefined ? [] : [[id, at] as const];
          }))),
        });
        if (!outcome.ok) return outcome.error.code;
        for (const { sessionId, ...at } of outcome.value.moves) positions.set(sessionId, at);
        stored = { header: outcome.value.header, delivery: outcome.value.delivery };
        return outcome.value.tracked.filter(one => one.position.deliverSeq < one.eventCount)
          .map(one => one.sessionId).toSorted();
      },
    };
  }

  const share = (n: number, capture_seq: number): void => {
    unwrap(writeHeader(p, { ...header(idOf(n)), capture_seq }));
  };

  it('takes the ten sessions that started last, and the next run no old one', () => {
    const curation = curator();

    expect(curation.run()).toEqual(NEWEST.map(idOf));
    expect(curation.run()).toEqual(NEWEST.map(idOf));
  });

  it.each([['above the ten', 23, 22], ['below the ten', 3, 2], ['between them', 13, 12]] as const)(
    'stores nothing with a pair %s, and takes no old session after the repair', (_name, moved, number) => {
      share(moved, number);
      const curation = curator();

      expect(curation.run()).toBe('LOCK_BUSY');
      expect(curation.stored()).toEqual({ header: { position: 0, upper: null }, delivery: 0, positions: 0 });

      unwrap(repairAtStart(p));

      expect(curation.run()).toEqual(NEWEST.map(idOf));
      expect(curation.run()).toEqual(NEWEST.map(idOf));
    },
  );

  it('works on a store with a pair where it is not the first run', () => {
    const curation = curator();
    curation.run();

    share(3, 2);

    expect(curation.run()).toEqual(NEWEST.map(idOf));
  });
});
