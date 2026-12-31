import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { checkActiveProject, listSessions, readEvents } from '@internal/archive';
import { NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { bestOf } from '../../../tests/helpers/best-of.js';
import { reportSync, runBuiltHook, waitFor, workersEnded } from '../../../tests/helpers/built-bin.js';
import { OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import { turn, writeSession } from '../../../tests/helpers/worker-fixture.js';

/** AC-2: a turn shows in `readEvents` within 3 s of its Stop hook. */
const AC2_READ_LIMIT_MS = 3_000;
const START_WAIT_MS = 10_000;
const WORKER_EXIT_LIMIT_MS = 3_000;
/** A worker that starts this late has not written its pid file when its hook has ended. */
const LATE_WORKER_MS = 1_500;

const roots: string[] = [];
function newProject(): ProjectRef {
  const root = initializedRoot(true);
  roots.push(root);
  return unwrap(checkActiveProject(root));
}

const workerGone = (root: string): boolean => !existsSync(join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.workerPid));
afterEach(async () => {
  // Let each worker finish before its project folder goes.
  await workersEnded();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

const stored = (p: ProjectRef, sessionId: string): number => {
  const page = readEvents(p, sessionId, { limit: 100 });
  return page.ok ? page.value.events.length : 0;
};

it('captures the session of a Stop hook through the detached worker, and the hook itself prints nothing', async () => {
  const elapsed = await bestOf(AC2_READ_LIMIT_MS, async () => {
    const p = newProject();
    writeSession(p.root, SESSION, turn(p.root, 1));
    const hook = runBuiltHook(p.root, 'Stop', SESSION);
    const hookExit = performance.now();
    expect(hook).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
    if (!await waitFor(() => stored(p, SESSION) === 2, START_WAIT_MS)) return false;
    const captureMs = performance.now() - hookExit;
    expect(unwrap(readEvents(p, SESSION, { limit: 100 })).events.map(event => event.text)).toEqual(['question 1', 'answer 1']);
    if (!await waitFor(() => workerGone(p.root), WORKER_EXIT_LIMIT_MS)) return false;
    expect(readdirSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.queueDir))).toEqual([]);
    return captureMs;
  });
  expect(elapsed).toBeLessThan(AC2_READ_LIMIT_MS);
}, 200_000);

it('stores the last turn and the end of a session without a sync in the hook', async () => {
  const p = newProject();
  writeSession(p.root, SESSION, turn(p.root, 1));
  const run = runBuiltHook(p.root, 'SessionEnd', SESSION, ['--import', reportSync]);
  expect(run).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
  expect(await waitFor(() => stored(p, SESSION) === 2, START_WAIT_MS)).toBe(true);
  expect(await waitFor(() => workerGone(p.root), WORKER_EXIT_LIMIT_MS)).toBe(true);
  expect(unwrap(listSessions(p, {})).sessions).toMatchObject([{ session_id: SESSION, status: 'ended' }]);
  expect(readdirSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.queueDir))).toEqual([]);
}, 60_000);

it('has a cleanup that waits for a worker that has not written its pid file yet', async () => {
  const p = newProject();
  writeSession(p.root, SESSION, turn(p.root, 1));
  expect(runBuiltHook(p.root, 'Stop', SESSION, [], LATE_WORKER_MS)).toMatchObject({ kind: 'clean' });
  expect(workerGone(p.root)).toBe(true);
  await workersEnded();
  expect(stored(p, SESSION)).toBe(2);
}, 60_000);

it('captures a second session with a second hook after the first worker has gone', async () => {
  const p = newProject();
  writeSession(p.root, SESSION, turn(p.root, 1));
  writeSession(p.root, OTHER_SESSION, turn(p.root, 2));
  expect(runBuiltHook(p.root, 'Stop', SESSION)).toMatchObject({ kind: 'clean' });
  expect(await waitFor(() => stored(p, SESSION) === 2, START_WAIT_MS)).toBe(true);
  expect(await waitFor(() => workerGone(p.root), WORKER_EXIT_LIMIT_MS)).toBe(true);
  expect(runBuiltHook(p.root, 'SessionEnd', OTHER_SESSION)).toMatchObject({ kind: 'clean' });
  expect(await waitFor(() => stored(p, OTHER_SESSION) === 2, START_WAIT_MS)).toBe(true);
}, 120_000);
