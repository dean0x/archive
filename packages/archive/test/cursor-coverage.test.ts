import { rmSync } from 'node:fs';
import type { ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { fixtureBatch } from '../../../tests/helpers/capture-batch.js';
import { createSessionReaders, listRecentSessions, readEvents } from '../src/api.js';
import { checkActiveProject } from '../src/project.js';
import { writeBatch } from '../src/store/writer.js';

const SESSION_COUNT = 4;
const SESSION_PAGE = 1;
const EVENT_PAGE = 2;
const MAX_STEPS = 500;

/** A capture adds `events` new entries to the session with this index. Later captures add events to earlier sessions. */
const SCRIPT: ReadonlyArray<readonly [session: number, events: number]> = [
  [0, 3], [1, 2], [0, 2], [2, 1], [1, 3], [0, 1], [3, 2], [2, 2], [1, 1], [3, 1],
];

const sessionIds: readonly SessionId[] = Array.from({ length: SESSION_COUNT }, (_, i) =>
  `0b7c2f1e-1d2a-4c3b-9e8f-${i.toString(16).padStart(12, '0')}` as SessionId);

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

/** The real writer, one scripted capture at a time. It counts the events that it published per session. */
function createWriter() {
  const written = new Map<SessionId, number>();
  let next = 0;
  return {
    written,
    remaining: () => SCRIPT.length - next,
    capture(): void {
      const step = SCRIPT[next];
      if (step === undefined) return;
      next += 1;
      const id = sessionIds[step[0]] as SessionId;
      const from = written.get(id) ?? 0;
      expect(unwrap(writeBatch(p, fixtureBatch(id, from, from + step[1]))).outcome).toBe('published');
      written.set(id, from + step[1]);
    },
  };
}

type ListSessions = ReturnType<typeof createSessionReaders>['listSessions'];

/** A curation consumer that makes one page read per step and resumes from each returned cursor. */
function createConsumer(listSessions: ListSessions) {
  let cursor = 0;
  let queue: SessionId[] = [];
  let listEmpty = false;
  const lastSeq = new Map<SessionId, number>();
  const seqs = new Map<SessionId, number[]>();
  const listed: Array<readonly [SessionId, number]> = [];
  const cursors: number[] = [];

  return {
    seqs, listed, cursors,
    done: () => listEmpty && queue.length === 0,
    /** Pages the events of the first listed session, or else lists the next page of sessions. */
    step(): void {
      const head = queue[0];
      if (head !== undefined) {
        const afterSeq = lastSeq.get(head) ?? 0;
        const page = unwrap(readEvents(p, head, { afterSeq, limit: EVENT_PAGE }));
        if (page.events.length === 0) queue = queue.slice(1);
        seqs.set(head, [...(seqs.get(head) ?? []), ...page.events.map(e => e.seq)]);
        lastSeq.set(head, page.lastSeq);
        return;
      }
      const page = unwrap(listSessions(p, { afterCursor: cursor, limit: SESSION_PAGE }));
      cursors.push(page.cursor);
      for (const s of page.sessions) listed.push([s.session_id, s.capture_seq]);
      listEmpty = page.sessions.length === 0;
      queue = page.sessions.map(s => s.session_id);
      cursor = page.cursor;
    },
  };
}

/** The consumer ends when the script is spent and a page is empty. The step count bounds the loop. */
function drive(consumer: ReturnType<typeof createConsumer>, writer: ReturnType<typeof createWriter>, between: () => void): void {
  for (let steps = 0; steps < MAX_STEPS; steps += 1) {
    between();
    consumer.step();
    if (writer.remaining() === 0 && consumer.done()) return;
  }
  throw new Error('the consumer did not finish');
}

function expectEverythingReadOnce(consumer: ReturnType<typeof createConsumer>, writer: ReturnType<typeof createWriter>): void {
  expect(writer.written.size).toBe(SESSION_COUNT);
  for (const [id, count] of writer.written) {
    expect(consumer.seqs.get(id)).toEqual(Array.from({ length: count }, (_, i) => i + 1));
  }
  // A session is listed again only under a higher capture_seq, so no capture is listed twice and no cursor goes back.
  const listedSeqs = consumer.listed.map(([, seq]) => seq);
  expect(new Set(listedSeqs).size).toBe(listedSeqs.length);
  expect(listedSeqs).toEqual(listedSeqs.toSorted((a, b) => a - b));
  expect(consumer.cursors).toEqual(consumer.cursors.toSorted((a, b) => a - b));
  for (const id of writer.written.keys()) expect(consumer.listed.some(([listedId]) => listedId === id)).toBe(true);
}

it('reads every session and event once when captures are published between page reads', () => {
  const writer = createWriter();
  const consumer = createConsumer(createSessionReaders().listSessions);
  writer.capture();
  drive(consumer, writer, () => {
    writer.capture();
    const recent = unwrap(listRecentSessions(p, { limit: 2 }));
    expect(recent.sessions.every(s => s.capture_seq <= recent.upperCursor)).toBe(true);
  });
  expectEverythingReadOnce(consumer, writer);
});

it('reads every session and event once when a capture is published during the header scan', () => {
  const writer = createWriter();
  let armed = false;
  const readers = createSessionReaders(() => {
    if (!armed) return;
    armed = false;
    writer.capture();
  });
  const consumer = createConsumer(readers.listSessions);
  writer.capture();
  drive(consumer, writer, () => { armed = true; });
  expectEverythingReadOnce(consumer, writer);
});
