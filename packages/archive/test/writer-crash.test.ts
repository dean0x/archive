import { readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { err, ok } from '@internal/contract';
import type { ProjectRef, SessionHeader, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { BARRIER_CHILD_KILL_MS, makeBarrier, release, waitForReach } from '../../../tests/helpers/barrier.js';
import {
  OTHER_SESSION, SESSION, consumedEntries, fixtureBatch, fixtureEvent,
} from '../../../tests/helpers/capture-batch.js';
import { spawnReadyChild, spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { currentCursor, listRecentSessions, listSessions, readEvents } from '../src/api.js';
import { withLock } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';
import { findHeader, scanAllHeaders, writeHeader } from '../src/store/headers.js';
import { pathsForHeader } from '../src/store/paths.js';
import { readState } from '../src/store/state.js';
import { repairAtStart } from '../src/store/repair.js';
import { WRITE_STEPS, writeBatch } from '../src/store/writer.js';
import type { CaptureBatch, WriteStep } from '../src/store/writer.js';

// The children run the built package: run `npm run build` first.
const crashChild = fileURLToPath(new URL('../../../tests/helpers/crash-child.ts', import.meta.url));
const interleaveChild = fileURLToPath(new URL('../../../tests/helpers/interleave-child.ts', import.meta.url));
const NODE = ['--disable-warning=ExperimentalWarning'];
const BATCH_FILE = 'batch-fixture.json';

/** The source of the fixture session has five entries. An earlier clean capture may have published the first two. */
const TOTAL = 5;
const FIRST = 2;

/** A kill before these steps comes after the raise of the generation and before the header: the number stays unused. */
const AFTER_THE_RAISE: readonly WriteStep[] = ['initial-header', 'repair-tail', 'append', 'source', 'header'];

let p: ProjectRef;
const barriers: string[] = [];
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => {
  rmSync(p.root, { recursive: true });
  for (const dir of barriers.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const header = (): SessionHeader => unwrap(findHeader(p, SESSION));
const state = () => unwrap(readState(p));
const eventsFile = () => join(p.root, unwrap(pathsForHeader(header())).events);

function writeBatchFile(batch: CaptureBatch): string {
  const file = join(p.root, BATCH_FILE);
  writeFileSync(file, JSON.stringify(batch), { mode: 0o600 });
  return file;
}

function killBefore(step: WriteStep, batch: CaptureBatch) {
  return spawnWithStdin(process.execPath, [...NODE, crashChild, 'write', step, writeBatchFile(batch)], { input: '', cwd: p.root });
}

/** What a worker does after a restart: repair, then read from the stored offsets and write the rest. */
function restart(options: { repair: boolean } = { repair: true }): void {
  if (options.repair) unwrap(repairAtStart(p));
  const from = consumedEntries(p, SESSION);
  if (from < TOTAL) unwrap(writeBatch(p, fixtureBatch(SESSION, from, TOTAL)));
}

function listedCaptureSeqs(): number[] {
  const list = listSessions(p, {});
  const recent = listRecentSessions(p, {});
  return [...(list.ok ? list.value.sessions : []), ...(recent.ok ? recent.value.sessions : [])].map(s => s.capture_seq);
}

function expectWholeRecord(published: number): void {
  const { events } = unwrap(readEvents(p, SESSION, { limit: 1_000 }));
  expect(events.map(e => e.seq)).toEqual(Array.from({ length: TOTAL }, (_, i) => i + 1));
  expect(events.map(e => e.text)).toEqual(Array.from({ length: TOTAL }, (_, i) => fixtureEvent(i).text));
  expect(new Set(events.map(e => e.source_uid)).size).toBe(TOTAL);
  expect(header()).toMatchObject({ event_count: TOTAL, capture_seq: published });
  expect(state().published).toBe(published);
  expect(unwrap(listSessions(p, {})).sessions.map(s => [s.session_id, s.capture_seq])).toEqual([[SESSION, published]]);
  expect(unwrap(listRecentSessions(p, {})).sessions.map(s => s.capture_seq)).toEqual([published]);
}

describe.each([['a new session', false], ['a session with earlier captures', true]] as const)('a kill during the capture of %s', (_name, existing) => {
  const base = existing ? FIRST : 0;
  const before = existing ? 1 : 0;

  // A Claude Code batch has no side file, so it has no `side` step.
  it.each(WRITE_STEPS.filter(step => step !== 'side'))('before the %s step leaves a record that a restart completes', step => {
    if (existing) unwrap(writeBatch(p, fixtureBatch(SESSION, 0, FIRST)));

    expect(killBefore(step, fixtureBatch(SESSION, base, TOTAL))).toMatchObject({ kind: 'failed', signal: 'SIGKILL' });

    // The cursor lists never show the capture before published moves.
    const published = step === 'index' ? before + 1 : before;
    expect(listedCaptureSeqs().every(seq => seq <= published)).toBe(true);
    const after = readState(p);
    expect(after.ok ? after.value.published : 0).toBe(published);
    if (!existing && step === 'repair-tail') {
      expect(header()).toMatchObject({ capture_seq: 0, event_count: 0 });
      expect(unwrap(listSessions(p, {})).sessions).toEqual([]);
    }

    restart();
    expectWholeRecord(before + (AFTER_THE_RAISE.includes(step) ? 2 : 1));
  });
});

describe('a writer that was alive before a kill', () => {
  const THIRD = 'f7347f14-76b7-40cb-91da-193301d6afea' as SessionId;

  it.each(WRITE_STEPS.filter(step => step !== 'side'))(
    'gives no number twice and a reader with a cursor misses no session after a kill before the %s step', step => {
      unwrap(repairAtStart(p));
      unwrap(writeBatch(p, fixtureBatch(SESSION, 0, FIRST)));
      const got = new Set<SessionId>();
      let cursor = 0;
      const read = (): void => {
        const page = unwrap(listSessions(p, { afterCursor: cursor }));
        for (const session of page.sessions) got.add(session.session_id);
        cursor = page.cursor;
      };
      read();

      expect(killBefore(step, fixtureBatch(OTHER_SESSION, 0, TOTAL))).toMatchObject({ kind: 'failed', signal: 'SIGKILL' });
      read();
      // This process made its repair before the kill, and makes no new one.
      unwrap(writeBatch(p, fixtureBatch(THIRD, 0, FIRST)));
      read();

      const numbers = unwrap(scanAllHeaders(p)).map(one => one.capture_seq).filter(number => number > 0);
      expect(new Set(numbers).size).toBe(numbers.length);
      expect(listSessions(p, {}).ok).toBe(true);

      unwrap(repairAtStart(p));
      const from = consumedEntries(p, OTHER_SESSION);
      if (from < TOTAL) unwrap(writeBatch(p, fixtureBatch(OTHER_SESSION, from, TOTAL)));
      read();
      expect(unwrap(readEvents(p, OTHER_SESSION, { limit: 1_000 })).events.map(event => event.seq))
        .toEqual(Array.from({ length: TOTAL }, (_, i) => i + 1));
      expect([...got].toSorted()).toEqual([SESSION, OTHER_SESSION, THIRD].toSorted());
    },
  );
});

describe('a restart after a kill', () => {
  it.each(['tombstones', 'generation', 'initial-header', 'repair-tail', 'append', 'source'] as const)(
    'gives the same record when the worker skips the repair after a kill before the %s step', step => {
      expect(killBefore(step, fixtureBatch(SESSION, 0, TOTAL))).toMatchObject({ signal: 'SIGKILL' });
      restart({ repair: false });
      expectWholeRecord(AFTER_THE_RAISE.includes(step) ? 2 : 1);
    },
  );

  it('repairs a torn last line, loses no event and repeats none', () => {
    expect(killBefore('source', fixtureBatch(SESSION, 0, TOTAL))).toMatchObject({ signal: 'SIGKILL' });
    const file = eventsFile();
    const bytes = readFileSync(file);
    truncateSync(file, bytes.length - 20);
    restart();
    // The repair publishes the four whole lines. The batch then adds the fifth as the next capture. The number that the
    // killed write reserved stays unused.
    expectWholeRecord(3);
  });
});

describe('a writer held at a named point', () => {
  function hold(point: string, batch: CaptureBatch) {
    const dir = makeBarrier();
    barriers.push(dir);
    const child = spawnReadyChild(
      process.execPath, [...NODE, interleaveChild, 'write', point, dir, writeBatchFile(batch)], 'never printed', p.root,
      BARRIER_CHILD_KILL_MS,
    );
    return { dir, child };
  }

  it('shows no capture in the cursor lists before published moves, and loses no durable event', async () => {
    unwrap(writeBatch(p, fixtureBatch(SESSION, 0, FIRST)));
    const { dir, child } = hold('publish', fixtureBatch(SESSION, FIRST, TOTAL));
    await waitForReach(dir, 'publish');

    expect(unwrap(currentCursor(p))).toBe(1);
    expect(listedCaptureSeqs().every(seq => seq <= 1)).toBe(true);
    // A direct read may show events that are durable but not yet published.
    expect(unwrap(readEvents(p, SESSION, { limit: 1_000 })).lastSeq).toBe(TOTAL);

    release(dir, 'publish');
    expect(await child.exit).toBe(0);
    expectWholeRecord(2);
  });

  it('lets two processes repair a store where sessions share a number at the same time', async () => {
    const ids = [SESSION, OTHER_SESSION, 'f7347f14-76b7-40cb-91da-193301d6afea' as SessionId];
    for (const id of ids) unwrap(writeBatch(p, fixtureBatch(id, 0, FIRST)));
    // Each session gets the number of the first one by hand, as an earlier version could leave them.
    for (const id of ids.slice(1)) unwrap(writeHeader(p, { ...unwrap(findHeader(p, id)), capture_seq: 1 }));
    const dir = makeBarrier();
    barriers.push(dir);
    const names = ['first', 'second'];
    const children = names.map(name => spawnReadyChild(
      process.execPath, [...NODE, interleaveChild, 'repair', name, dir], 'never printed', p.root, BARRIER_CHILD_KILL_MS,
    ));
    for (const name of names) await waitForReach(dir, name);

    for (const name of names) release(dir, name);

    expect(await Promise.all(children.map(child => child.exit))).toEqual([0, 0]);
    const listed = unwrap(listSessions(p, {})).sessions;
    expect([listed.length, new Set(listed.map(session => session.capture_seq)).size]).toEqual([3, 3]);
    for (const id of ids) expect(unwrap(readEvents(p, id, { limit: 10 })).lastSeq).toBe(FIRST);
  });

  it('raises the record generation before any data and keeps a second holder out', async () => {
    const { dir, child } = hold('generation-raised', fixtureBatch(SESSION, 0, TOTAL));
    await waitForReach(dir, 'generation-raised');

    expect(state().gen_record).toBe(1);
    expect(() => header()).toThrow('NOT_FOUND');
    expect(withLock(p, 0, 2_000, () => ok(true))).toEqual(err('LOCK_BUSY'));

    release(dir, 'generation-raised');
    expect(await child.exit).toBe(0);
    expect(withLock(p, 0, 2_000, () => ok(true))).toEqual(ok(true));
    expectWholeRecord(1);
  });

  it('fails the test at the barrier time-out instead of hanging', async () => {
    const dir = makeBarrier();
    barriers.push(dir);
    await expect(waitForReach(dir, 'never-reached', 50)).rejects.toThrow('did not reach');
  });
});
