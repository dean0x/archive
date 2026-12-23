import { spawnSync } from 'node:child_process';
import { existsSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES } from '@internal/contract';
import type { ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { spawnReadyChild } from '../../../tests/helpers/spawn.js';
import { storedEvents } from '../../../tests/helpers/session-capture.js';
import { uuid } from '../../../tests/helpers/transcript.js';
import { errorCodes, queue, queueNames, runWorker, runWorkerOk, turn, workerEnv, writeSession } from '../../../tests/helpers/worker-fixture.js';
import { writeConsentMark } from '../src/capture/consent.js';
import { archivePath } from '../src/guards.js';
import { checkActiveProject } from '../src/project.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot(true))); });
afterEach(() => rmSync(p.root, { recursive: true }));

const sid = (n: number): SessionId => uuid(4_000 + n) as SessionId;
const pidFile = () => join(p.root, archivePath(NAMES.workerPid));
const capturedTurns = (id: SessionId) => storedEvents(p, id).length;

function session(n: number): SessionId {
  writeSession(p.root, sid(n), turn(p.root, n));
  return sid(n);
}

describe('one worker run', () => {
  it('captures the items of two sessions in one run', async () => {
    queue(p, 'Stop', session(1));
    queue(p, 'Stop', session(2));
    const report = await runWorkerOk(p);
    expect(report).toMatchObject({ done: 2, rounds: 1 });
    expect([capturedTurns(sid(1)), capturedTurns(sid(2))]).toEqual([2, 2]);
    expect(queueNames(p)).toEqual([]);
  });

  it('runs one capture for several items of one session and removes all of them', async () => {
    const id = session(1);
    queue(p, 'Stop', id);
    queue(p, 'SubagentStop', id, { agentId: 'a1' });
    queue(p, 'PostCompact', id);
    const report = await runWorkerOk(p);
    expect(report.done).toBe(3);
    expect(capturedTurns(id)).toBe(2);
    expect(queueNames(p)).toEqual([]);
  });
});

describe('a file that a power cut left empty or cut off', () => {
  it.each(['', '{"v":1,"event":"St'])('drops an item with the bytes %j and captures the next one', async bytes => {
    const id = session(1);
    queue(p, 'Stop', id, { queuedAt: Date.now() - 1_000 });
    const [damaged = ''] = queueNames(p);
    writeFileSync(join(p.root, archivePath(NAMES.queueDir), damaged), bytes);
    queue(p, 'Stop', id);
    expect(await runWorkerOk(p)).toMatchObject({ done: 1, invalid: 1, rounds: 1 });
    expect(errorCodes(p)).toEqual(['BAD_INPUT']);
    expect(capturedTurns(id)).toBe(2);
    expect(queueNames(p)).toEqual([]);
  });

  it.each(['', 'aaaa'])('refuses the session of a mark with the bytes %j and captures the next one', async bytes => {
    const id = 'a'.repeat(32);
    const consent = join(p.root, 'fixture-consent.json');
    writeFileSync(consent, JSON.stringify({ v: 1, all: true, bundle: '1.0.0', projects: {
      [join(p.root, NAMES.gitDir)]: { state: 'on', id, at: '2000-01-01T00:00:00.000Z' },
    } }), { mode: 0o600 });
    for (const n of [1, 2]) {
      expect(await writeConsentMark(p, session(n), id)).toBe(true);
      queue(p, 'Stop', sid(n));
    }
    writeFileSync(join(p.root, archivePath(NAMES.marksDir), sid(1)), bytes);
    const report = unwrap(await runWorker(p, {}, { ...workerEnv(p), [NAMES.consentFileEnv]: consent }));
    expect(report).toMatchObject({ done: 1, refused: 1, rounds: 1 });
    expect(capturedTurns(sid(2))).toBe(2);
    expect(queueNames(p)).toEqual([]);
  });
});

describe('the main lock is held by another process', () => {
  it('keeps the item queued while the lock is held, and captures it after the release', async () => {
    const id = session(1);
    const childPath = fileURLToPath(new URL('../../../tests/helpers/lock-child.ts', import.meta.url));
    const holder = spawnReadyChild(process.execPath, ['--disable-warning=ExperimentalWarning', childPath, 'hold-main'], 'acquired\n', p.root);
    expect(await holder.ready).toBe(true);
    // A hook takes no lock, so it queues its item at once. The worker cannot get the lock in its wait.
    queue(p, 'Stop', id);
    const blocked = await runWorker(p, { waitMs: 50 });
    expect(blocked.ok ? 'ok' : blocked.error.code).toBe('LOCK_BUSY');
    expect(queueNames(p)).toHaveLength(1);
    expect(existsSync(pidFile())).toBe(false);
    writeFileSync(join(p.root, 'release-lock-fixture'), '');
    expect(await holder.exit).toBe(0);
    await runWorkerOk(p);
    expect(capturedTurns(id)).toBe(2);
    expect(queueNames(p)).toEqual([]);
  });
});

describe('around the removal of the pid file', () => {
  it('captures an item that arrives just before the pid file goes, and one that arrives just after, in the same run', async () => {
    queue(p, 'Stop', session(1));
    const late = [session(2), session(3)];
    const points: string[] = [];
    const report = await runWorkerOk(p, {
      between: point => {
        points.push(point);
        if (point === 'before-pid-release' && points.length === 1) queue(p, 'Stop', late[0] as SessionId);
        if (point === 'after-pid-release' && points.length === 2) queue(p, 'Stop', late[1] as SessionId);
      },
    });
    expect(report.done).toBe(3);
    expect([1, 2, 3].map(n => capturedTurns(sid(n)))).toEqual([2, 2, 2]);
    expect(queueNames(p)).toEqual([]);
    expect(existsSync(pidFile())).toBe(false);
  });

  it('leaves an item that arrives after the last check for the next worker', async () => {
    queue(p, 'Stop', session(1));
    const late = session(2);
    await runWorkerOk(p, {
      // The worker has checked the queue already when this item comes. The parent that queues it sees no pid file.
      between: point => { if (point === 'after-pid-release') queueMicrotask(() => undefined); },
      maxRounds: 1,
    });
    queue(p, 'Stop', late);
    expect(existsSync(pidFile())).toBe(false);
    await runWorkerOk(p);
    expect(capturedTurns(late)).toBe(2);
  });
});

describe('the round bound', () => {
  it('leaves the items that are left after 20 rounds, and the next worker captures them', async () => {
    queue(p, 'Stop', session(1));
    let queued = 1;
    const report = await runWorkerOk(p, {
      between: point => {
        // Every round ends with a new item, so the queue never runs dry.
        if (point === 'before-pid-release' && queued < 40) {
          queued += 1;
          queue(p, 'Stop', session(queued));
        }
      },
    });
    expect(report.rounds).toBe(20);
    expect(report.done).toBe(20);
    expect(queueNames(p)).toHaveLength(1);
    const next = await runWorkerOk(p);
    expect(next.done).toBeGreaterThanOrEqual(1);
    expect(capturedTurns(sid(21))).toBe(2);
  });
});

describe('a pid file that a killed worker left', () => {
  it('does not block the next worker when its process is gone', async () => {
    const gone = spawnSync(process.execPath, ['--version']);
    writeFileSync(pidFile(), `${JSON.stringify({ pid: gone.pid, started_at: '2026-12-14T00:00:00Z' })}\n`);
    queue(p, 'Stop', session(1));
    await runWorkerOk(p);
    expect(capturedTurns(sid(1))).toBe(2);
    expect(existsSync(pidFile())).toBe(false);
  });

  it('does not block the next worker when the file is older than 60 s', async () => {
    writeFileSync(pidFile(), `${JSON.stringify({ pid: process.pid, started_at: '2026-12-14T00:00:00Z' })}\n`);
    const old = new Date(Date.now() - 120_000);
    utimesSync(pidFile(), old, old);
    queue(p, 'Stop', session(1));
    await runWorkerOk(p);
    expect(capturedTurns(sid(1))).toBe(2);
  });

  it('gives way to a live worker and leaves its pid file and the queue as they are', async () => {
    writeFileSync(pidFile(), `${JSON.stringify({ pid: process.pid, started_at: '2026-12-14T00:00:00Z' })}\n`);
    queue(p, 'Stop', session(1));
    const report = await runWorkerOk(p);
    expect(report).toMatchObject({ outcome: 'busy', rounds: 0 });
    expect(queueNames(p)).toHaveLength(1);
    expect(existsSync(pidFile())).toBe(true);
  });
});
