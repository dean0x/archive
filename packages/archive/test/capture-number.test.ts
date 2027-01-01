// Each stored header has a number of its own, `capture_seq`. The raise of `gen_record` reserves it before the header is
// written, so a process that stops before `published` leaves a number that no later write takes. A stop here is a throw
// at a write step: the files are the ones that a killed process leaves. `writer-crash.test.ts` and
// `agent-group.test.ts` kill a real process. A store where sessions share a number, as an earlier version could leave
// it, is made by hand.
import { chmodSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { err, ok } from '@internal/contract';
import type { ProjectRef, Result, SessionHeader, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { linearRunner } from '../../../tests/helpers/agent-session.js';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { consumedEntries, fixtureBatch, sideBatch } from '../../../tests/helpers/capture-batch.js';
import { scanArchive } from '../../curation/src/shell/worker-scan.js';
import type { ScanInput } from '../../curation/src/shell/worker-scan.js';
import { addSession } from '../src/agents/add.js';
import { sessionOrigins } from '../src/agents/origin.js';
import { listRecentSessions, listSessions, readEvents } from '../src/api.js';
import { forgetSessions } from '../src/forget.js';
import { storePath } from '../src/guards.js';
import { sampleGenerations } from '../src/index/generation.js';
import { createIndexer } from '../src/index/writer.js';
import { reindex } from '../src/maintenance.js';
import { checkActiveProject } from '../src/project.js';
import { search, show } from '../src/recall/engine.js';
import { redactText } from '../src/redact/engine.js';
import { rerunRedaction } from '../src/redact/rerun.js';
import type { ThreadRunner } from '../src/redact/runner.js';
import { findHeader, scanAllHeaders, writeHeader } from '../src/store/headers.js';
import { readTail } from '../src/store/jsonl.js';
import { STATE_PATH, pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';
import { clearUnpublished, publishCapture, readState, writeState } from '../src/store/state.js';
import { appendTombstone } from '../src/store/tombstones.js';
import { WRITE_STEPS, writeBatch, writeGroup } from '../src/store/writer.js';
import type { WriteStep } from '../src/store/writer.js';

/** The count of renames that still work. Each write of the state or of a header ends with one. */
const disk = vi.hoisted(() => ({
  renames: Number.POSITIVE_INFINITY, renamed: undefined as (() => void) | undefined,
}));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const renameSync: typeof actual.renameSync = (from, to) => {
    if (disk.renames === 0) throw new Error('invented stop');
    disk.renames -= 1;
    actual.renameSync(from, to);
    disk.renamed?.();
  };
  return { ...actual, default: { ...actual, renameSync }, renameSync };
});

const IDS = [1, 2, 3, 4, 5, 6, 7].map(n => `00000000-0000-4000-8000-00000000000${n}` as SessionId);
const [S1, S2, S3, S4, S5, S6, S7] = IDS as [SessionId, SessionId, SessionId, SessionId, SessionId, SessionId, SessionId];

let p: ProjectRef;
beforeEach(() => {
  disk.renames = Number.POSITIVE_INFINITY;
  disk.renamed = undefined;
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
      expect(page.cursor).toBeGreaterThanOrEqual(cursor);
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

describe('a state.json that is gone while sessions are stored', () => {
  const loseState = (): void => rmSync(storePath(p, STATE_PATH));
  const numberOf = (id: SessionId): number => header(id).capture_seq;

  it('gives the next write a number of its own under a writer that is alive', () => {
    write(S1);
    loseState();

    write(S2);

    expectOwnNumbers();
    expect(numberOf(S2)).toBeGreaterThan(numberOf(S1));
  });

  it('gives no number of a group a second time, to a single write or to a later group', () => {
    unwrap(writeGroup(p, [S1, S2, S3].map(id => ({ batch: batch(id) }))));
    loseState();

    write(S4);
    expect(unwrap(writeGroup(p, [S5, S6, S7].map(id => ({ batch: batch(id) })))).failed).toBe(false);

    expectOwnNumbers();
    expect(Math.min(...[S4, S5, S6, S7].map(numberOf))).toBeGreaterThan(Math.max(...[S1, S2, S3].map(numberOf)));
  });

  it('gives a batch with side data of another agent a number of its own', () => {
    write(S1);
    write(S2);
    loseState();

    unwrap(writeBatch(p, sideBatch(S3)));

    expectOwnNumbers();
    expect(numberOf(S3)).toBeGreaterThan(numberOf(S2));
  });

  it.each([['a reindex', () => reindex(p)], ['a sample of the generations', () => sampleGenerations(p)]] as const)(
    'gives no number a second time after %s made the new state', (_name, run) => {
      write(S1);
      write(S2);
      loseState();

      expect(run().ok).toBe(true);
      write(S3);

      expectOwnNumbers();
      expect(numberOf(S3)).toBeGreaterThan(numberOf(S2));
    },
  );

  it('lists each session again after the start repair, and the next write is above them', () => {
    for (const id of [S1, S2, S3]) write(id);
    loseState();

    unwrap(repairAtStart(p));

    expect(listedIds()).toEqual([S1, S2, S3]);
    const highest = Math.max(...[S1, S2, S3].map(numberOf));
    expect(state().published).toBe(highest);
    expect(state().gen_record).toBeGreaterThan(highest);
    write(S4);
    expectOwnNumbers();
    expect(numberOf(S4)).toBeGreaterThan(highest);
  });

  it('gives no number a second time where the start repair stops after it stored the new state', () => {
    write(S1);
    write(S2);
    loseState();
    disk.renames = 1;
    expect(repairAtStart(p).ok).toBe(false);
    disk.renames = Number.POSITIVE_INFINITY;

    write(S3);

    expectOwnNumbers();
    expect(numberOf(S3)).toBeGreaterThan(numberOf(S2));
  });

  it('gives the next session to a reader with a cursor from before the loss', () => {
    for (const id of [S1, S2, S3]) write(id);
    const { cursor } = unwrap(listSessions(p, {}));
    loseState();

    write(S4);

    expect(unwrap(listSessions(p, { afterCursor: cursor })).sessions.map(session => session.session_id)).toEqual([S4]);
  });

  // Each case needs a user that a file mode can stop.
  describe.skipIf(process.getuid?.() === 0)('and one part of the store can not be read', () => {
    const headerFile = (id: SessionId): string => storePath(p, unwrap(pathsForHeader(header(id))).header);
    const closed = {
      'a session folder': (id: SessionId) => ({ path: dirname(headerFile(id)), mode: 0o700 }),
      'the header of another session': (id: SessionId) => ({ path: headerFile(id), mode: 0o600 }),
    };
    const runs = {
      'a write': () => writeBatch(p, batch(S3)),
      'a sample of the generations': () => sampleGenerations(p),
      'the start repair': () => repairAtStart(p),
    };

    it.each(Object.keys(closed).flatMap(part => Object.keys(runs).map(run => [run, part])) as
      [keyof typeof runs, keyof typeof closed][])('gives an error in %s and stores no state, with %s closed', (run, part) => {
      write(S1);
      write(S2);
      loseState();
      const { path, mode } = closed[part](S2);

      chmodSync(path, 0o000);
      try {
        expect(runs[run]().ok).toBe(false);
        expect(readState(p)).toEqual(err('NOT_FOUND'));
      } finally {
        chmodSync(path, mode);
      }
    });
  });

  it('gives the first write of a new project the number 1', () => {
    const bare = unwrap(checkActiveProject(initializedRoot()));

    unwrap(writeBatch(bare, batch(S1)));

    expect(unwrap(findHeader(bare, S1)).capture_seq).toBe(1);
    rmSync(bare.root, { recursive: true, force: true });
  });
});

const sharedCount = (): number => {
  const numbers = unwrap(scanAllHeaders(p)).map(one => one.capture_seq).filter(number => number > 0);
  return numbers.length - new Set(numbers).size;
};

/**
 * A capture of version 0.3.0, made by hand from its released code: one raise of 1, then `published + 1` as the number.
 * With `stop`, its process ends before it publishes.
 */
function oldWrite(id: SessionId, stop = false): void {
  const { gen_record, published } = state();
  const from = consumedEntries(p, id);
  writeBatch(p, fixtureBatch(id, from, from + 2), { onStep: stopBefore('header') });
  unwrap(writeState(p, { ...state(), gen_record: gen_record + 1 }));
  const found = header(id);
  const tail = unwrap(readTail(p, unwrap(pathsForHeader(found)).events, 0));
  unwrap(writeHeader(p, { ...found, event_count: tail.lastSeq, capture_seq: published + 1 }));
  if (!stop) unwrap(publishCapture(p, published + 1));
}

/** The start repair of 0.3.0: one raise for the whole run, and no start where two sessions share a number. */
function oldRepair(): void {
  if (sharedCount() > 0) return;
  const headers = unwrap(scanAllHeaders(p));
  let raised = false;
  const raise = (): void => {
    if (!raised) unwrap(writeState(p, { ...state(), gen_record: state().gen_record + 1 }));
    raised = true;
  };
  const highest = Math.max(0, ...headers.map(one => one.capture_seq));
  if (highest > state().published) {
    raise();
    unwrap(publishCapture(p, highest));
  }
  for (const one of headers) {
    const tail = unwrap(readTail(p, unwrap(pathsForHeader(one)).events, one.event_count));
    if (tail.lastSeq <= one.event_count) continue;
    raise();
    const capture_seq = state().published + 1;
    unwrap(writeHeader(p, { ...one, event_count: tail.lastSeq, capture_seq }));
    unwrap(publishCapture(p, capture_seq));
  }
}

describe('a publish that fails after the header is written', () => {
  it.each([
    ['nothing', (): void => undefined, [S1, S2, S3, S4]],
    ['a forget', () => { unwrap(forgetSessions(p, [S1])); }, [S2, S3, S4]],
    ['a reindex', () => { unwrap(reindex(p)); }, [S1, S2, S3, S4]],
  ] as const)('gives no number twice with %s before another process writes', (_name, between, left) => {
    write(S1);
    write(S4);
    const cursor = reader();
    cursor.read();

    const failed = writeBatch(p, batch(S2), { onStep: step => { if (step === 'publish') disk.renames = 0; } });
    disk.renames = Number.POSITIVE_INFINITY;
    expect(failed.ok).toBe(false);
    // The process of that write stores nothing more.
    expect(writeBatch(p, batch(S3))).toEqual(err('IO_ERROR'));
    clearUnpublished(p);
    between();
    cursor.read();
    // A session that was stored before gets more rows.
    unwrap(writeBatch(p, fixtureBatch(S4, 2, 4)));
    expectOwnNumbers();
    cursor.read();
    unwrap(writeBatch(p, fixtureBatch(S2, consumedEntries(p, S2), 4)));
    write(S3);
    cursor.read();

    expectOwnNumbers();
    unwrap(repairAtStart(p));
    cursor.read();
    expect(listedIds()).toEqual(left);
    expect(left.filter(id => !cursor.got.has(id))).toEqual([]);
    expect([S2, S4].map(id => header(id).event_count)).toEqual([4, 4]);
  });
});

describe('random orders of events', () => {
  const STEPS: readonly WriteStep[] = ['generation', 'initial-header', 'append', 'source', 'header', 'publish', 'index'];
  const idOf = (n: number): SessionId => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}` as SessionId;

  /** A reader that takes a few sessions at a time and keeps the events count that it got for each one. */
  function pageReader(limit: number) {
    const seen = new Map<SessionId, number>();
    let cursor = 0;
    return {
      seen,
      read(): void {
        const page = unwrap(listSessions(p, { afterCursor: cursor, limit }));
        for (const one of page.sessions) seen.set(one.session_id, one.event_count);
        cursor = page.cursor;
      },
    };
  }

  const next = (id: SessionId) => {
    const from = consumedEntries(p, id);
    return fixtureBatch(id, from, from + 2);
  };
  /** A write of one process of this version. A stop stands for a killed process, and the next one is another process. */
  function newWrite(id: SessionId, stop?: WriteStep): void {
    const done = writeBatch(p, next(id), stop === undefined ? {} : { onStep: stopBefore(stop) });
    if (stop === undefined) unwrap(done);
    clearUnpublished(p);
  }
  function newGroup(ids: readonly SessionId[], stop?: readonly [WriteStep, number]): void {
    const members = ids.map(id => ({ batch: next(id) }));
    const done = writeGroup(p, members, stop === undefined ? {} : { onStep: stopBefore(...stop) });
    if (stop === undefined) unwrap(done);
    clearUnpublished(p);
  }

  it.each([['of this version alone', false], ['with writers and starts of 0.3.0', true]] as const)(
    'give each session %s all of its events at the reader', (_name, mixed) => {
      let pairs = 0;
      for (let seed = 1; seed <= 10; seed += 1) {
        rmSync(p.root, { recursive: true, force: true });
        p = unwrap(checkActiveProject(initializedRoot()));
        unwrap(repairAtStart(p));
        let x = seed * 7919;
        const random = (n: number): number => {
          x = (x * 1103515245 + 12345) % 2147483648;
          return Math.floor(x / 65536) % n;
        };
        const gone = new Set<SessionId>();
        const cursor = pageReader(1 + random(4));
        const pick = (): SessionId => {
          for (let tries = 0; tries < 50; tries += 1) {
            const id = idOf(1 + random(9));
            if (!gone.has(id)) return id;
          }
          return idOf(99);
        };
        const step = (): WriteStep => STEPS[random(STEPS.length)] as WriteStep;
        const three = (): SessionId[] => [...new Set([pick(), pick(), pick()])];
        let last = 0;
        for (let turn = 0; turn < 25; turn += 1) {
          switch (random(mixed ? 12 : 9)) {
            case 0: case 1: newWrite(pick()); break;
            case 2: newWrite(pick(), step()); break;
            case 3: newGroup(three()); break;
            case 4: case 5: newGroup(three(), [step(), 1 + random(3)]); break;
            case 6: unwrap(repairAtStart(p)); break;
            case 7: if (random(4) === 0) { const id = pick(); unwrap(forgetSessions(p, [id])); gone.add(id); } break;
            case 8: if (random(4) === 0) unwrap(reindex(p)); break;
            case 9: oldWrite(pick()); break;
            case 10: oldWrite(pick(), true); break;
            default: oldRepair();
          }
          if (random(2) === 0) cursor.read();
          expect(state().published).toBeGreaterThanOrEqual(last);
          last = state().published;
          if (mixed) pairs += sharedCount();
          else expect([seed, turn, sharedCount()]).toEqual([seed, turn, 0]);
        }
        unwrap(repairAtStart(p));
        for (let page = 0; page < 40; page += 1) cursor.read();
        expect(sharedCount()).toBe(0);
        for (const one of unwrap(scanAllHeaders(p))) {
          if (one.event_count === 0) continue;
          expect([seed, one.session_id, cursor.seen.get(one.session_id)]).toEqual([seed, one.session_id, one.event_count]);
        }
      }
      // The mixed run must meet the fault, else it proves nothing.
      if (mixed) expect(pairs).toBeGreaterThan(0);
    }, 60_000,
  );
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

    const rounds = [1, 2].map(() => {
      const { complete } = lateRepair();
      return [[2, 3].filter(n => numberOf(n) !== 1).length, complete];
    });

    expect(rounds).toEqual([[1, false], [2, true]]);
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

  it('lets a reader that reads after each rename of the repair miss no session', () => {
    share({ 2: 1, 4: 9, 5: 9 });
    const cursor = reader();
    cursor.read();
    let reads = 0;
    disk.renamed = () => {
      reads += 1;
      cursor.read();
    };

    expect(unwrap(repairAtStart(p))).toMatchObject({ complete: true });

    disk.renamed = undefined;
    cursor.read();
    expect(reads).toBeGreaterThan(4);
    expect([...cursor.got].toSorted()).toEqual(FIVE);
  });

  it('is repaired where one session lost its events file and one has lines above its header', () => {
    for (const id of [S1, S2, S3]) write(id);
    stopped(writeBatch(p, fixtureBatch(S3, 2, 4), { onStep: stopBefore('source') }));
    place(S2, { capture_seq: 1 });
    place(S3, { capture_seq: 1 });
    rmSync(storePath(p, unwrap(pathsForHeader(header(S2))).events));

    expect(unwrap(repairAtStart(p))).toMatchObject({ complete: true, repaired: 1, damaged: 1 });

    expectOwnNumbers();
    expect(header(S3).event_count).toBe(4);
    expect(listedIds()).toEqual([S1, S2, S3]);
    expect(state().published).toBe(Math.max(...[S1, S2, S3].map(id => header(id).capture_seq)));
  });

  it('gives the same search hits and the same citation after the repair', () => {
    // A citation names a session by the first 8 characters of its id.
    const ids = [1, 2, 3].map(n => `0000000${n}-0000-4000-8000-000000000000` as SessionId);
    for (const id of ids) unwrap(writeBatch(p, batch(id), { indexer: createIndexer() }));
    place(ids[1]!, { capture_seq: 1 });
    const found = () => [search(p, { query: 'turn' }), show(p, { citation: '00000002#1' })];
    const before = found();
    expect(before.map(one => one.ok)).toEqual([true, true]);

    unwrap(repairAtStart(p, { indexer: createIndexer() }));

    expect(header(ids[1]!).capture_seq).not.toBe(1);
    expect(found()).toEqual(before);
  });

  it('lets `archive add` store a session, and is repaired by it', async () => {
    share({ 2: 1 });
    const bytes = Buffer.from([
      { archive: 1, agent: 'my-agent', session: 'run-1', folder: p.root },
      { kind: 'prompt', text: 'Use tabs in this project.', typed: true },
    ].map(row => `${JSON.stringify(row)}\n`).join(''));

    const report = await addSession(p, bytes, {
      env: {}, clock: () => Date.parse('2026-12-29T12:00:00Z'), makeRunner: () => ({ ...linearRunner, spent: () => false }),
    });

    expect(report).toMatchObject({ outcome: 'stored' });
    expect(unwrap(scanAllHeaders(p))).toHaveLength(6);
    expectOwnNumbers();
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
