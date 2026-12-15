import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { writeFixtureWorker } from '../../../tests/helpers/redact-fixture-worker.js';
import { storedEvents, storedOffsets } from '../../../tests/helpers/session-capture.js';
import { assistantEntry, inProcessRunner, text, userEntry, uuid } from '../../../tests/helpers/transcript.js';
import {
  errorCodes, queue, queueNames, runWorkerOk, turn, writeSession,
} from '../../../tests/helpers/worker-fixture.js';
import { MAX_RUNNERS } from '../src/capture/worker.js';
import { encodeFolderName } from '../src/capture/source-root.js';
import { checkActiveProject } from '../src/project.js';
import { createRedactionRunner, REDACTION_DROP } from '../src/redact/runner.js';
import type { ThreadRunner } from '../src/redact/runner.js';
import { readState } from '../src/store/state.js';

let p: ProjectRef;
let fixtures: string;
let entry: string;
let made: number;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot(true)));
  fixtures = mkdtempSync(join(tmpdir(), 'archive-redact-limit-'));
  entry = writeFixtureWorker(fixtures);
  made = 0;
});
afterEach(() => {
  rmSync(p.root, { recursive: true });
  rmSync(fixtures, { recursive: true, force: true });
});

const sid = (n: number): SessionId => uuid(6_000 + n) as SessionId;
const pause = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 5));
const makeRunner = (): ThreadRunner => {
  made += 1;
  return createRedactionRunner(entry);
};
const texts = (id: SessionId): string[] => storedEvents(p, id).map(event => event.text);
const isStored = (id: SessionId): boolean => {
  try {
    return storedEvents(p, id).length > 0;
  } catch {
    return false;
  }
};

/** Five entries that each use a thread start (`word` picks a timeout or a thread that ends), then one normal entry. */
function poison(id: SessionId, word: 'wait' | 'exit'): string {
  const failing = [1, 2, 3, 4, 5].map(n => userEntry(n, word === 'wait' ? `wait ${n}` : 'exit', {}, p.root));
  return writeSession(p.root, id, [...failing, assistantEntry(6, [text('normal answer')], {}, p.root)]);
}

function age(path: string, secondsAgo: number): void {
  const at = new Date(Date.now() - secondsAgo * 1_000);
  utimesSync(path, at, at);
}

describe('a session whose own events use up the thread starts', () => {
  it('is written with the marker for every event, and the next session of the run is captured normally', async () => {
    poison(sid(1), 'wait');
    writeSession(p.root, sid(2), turn(p.root, 7));
    queue(p, 'Stop', sid(1));
    await pause();
    queue(p, 'Stop', sid(2));
    await runWorkerOk(p, { makeRunner });
    // Four events timed out. The fifth and the normal one found no start left in the batch that used them.
    expect(texts(sid(1))).toEqual(Array(6).fill(REDACTION_DROP.text));
    expect(storedOffsets(p, sid(1))?.files['main']?.offset).toBeGreaterThan(0);
    expect(texts(sid(2))).toEqual(['ready', 'ready']);
    expect(queueNames(p)).toEqual([]);
    expect(made).toBe(2);
  });

  it('does not stop the backfill', async () => {
    // The backfill takes the oldest file first: the poison session, then the normal one.
    age(poison(sid(1), 'exit'), 2_000);
    age(writeSession(p.root, sid(2), turn(p.root, 7)), 1_000);
    writeSession(p.root, SESSION, turn(p.root, 8));
    queue(p, 'SessionStart', SESSION);
    await runWorkerOk(p, { makeRunner });
    expect(texts(sid(1))).toEqual(Array(6).fill(REDACTION_DROP.text));
    expect(texts(sid(2))).toEqual(['ready', 'ready']);
    expect(unwrap(readState(p)).backfill[encodeFolderName(p.root)]).toMatchObject({ complete: true });
  });
});

describe('a runner with no thread start left', () => {
  it('keeps the next session queued and stores no marker for it, then captures it on a later run', async () => {
    poison(sid(1), 'exit');
    writeSession(p.root, sid(2), turn(p.root, 7));
    queue(p, 'Stop', sid(1));
    await pause();
    queue(p, 'Stop', sid(2));
    // A runner of the caller is never replaced.
    const runner = createRedactionRunner(entry);
    try {
      await runWorkerOk(p, { runner });
    } finally {
      runner.close();
    }
    expect(texts(sid(1))).toEqual(Array(6).fill(REDACTION_DROP.text));
    expect(isStored(sid(2))).toBe(false);
    expect(queueNames(p)).toHaveLength(1);
    expect(errorCodes(p)).toEqual(['IO_ERROR']);

    await runWorkerOk(p, { runner: inProcessRunner });
    expect(texts(sid(2))).toEqual(['question 7', 'answer 7']);
    expect(queueNames(p)).toEqual([]);
  });

  it('is replaced for at most MAX_RUNNERS runners in one worker run, and the rest waits for the next run', async () => {
    const ids = Array.from({ length: MAX_RUNNERS + 2 }, (_, n) => sid(10 + n));
    for (const id of ids) {
      poison(id, 'exit');
      queue(p, 'Stop', id);
    }
    await runWorkerOk(p, { makeRunner });
    expect(made).toBe(MAX_RUNNERS);
    expect(ids.filter(isStored)).toHaveLength(MAX_RUNNERS);
    expect(queueNames(p)).toHaveLength(2);

    await runWorkerOk(p, { makeRunner });
    expect(ids.filter(isStored)).toHaveLength(MAX_RUNNERS + 2);
    expect(queueNames(p)).toEqual([]);
  });
});
