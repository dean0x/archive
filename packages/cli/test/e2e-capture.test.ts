import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { checkActiveProject, listSessions, readEvents } from '@internal/archive';
import { NAMES } from '@internal/contract';
import type { HookEvent, ProjectRef } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { bestOf } from '../../../tests/helpers/best-of.js';
import { internalLines, runBuiltHook, runBuiltHookKept, stallFsync, waitFor } from '../../../tests/helpers/built-bin.js';
import { OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import { turn, writeSession } from '../../../tests/helpers/worker-fixture.js';

/** AC-2: a turn shows in `readEvents` within 3 s of its Stop hook. */
const AC2_READ_LIMIT_MS = 3_000;
const START_WAIT_MS = 10_000;
const WORKER_EXIT_LIMIT_MS = 3_000;

const roots: string[] = [];
function newProject(): ProjectRef {
  const root = initializedRoot(true);
  roots.push(root);
  return unwrap(checkActiveProject(root));
}

const workerGone = (root: string): boolean => !existsSync(join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.workerPid));
afterEach(async () => {
  // Let each worker finish before its project folder goes.
  for (const root of roots.splice(0)) {
    await waitFor(() => workerGone(root), WORKER_EXIT_LIMIT_MS);
    rmSync(root, { recursive: true });
  }
});

function runHook(p: ProjectRef, event: HookEvent, sessionId: string) {
  const kept = runBuiltHookKept(p.root, event, sessionId);
  expect(kept.overran).toBe(false);
  return kept;
}
const stored = (p: ProjectRef, sessionId: string): number => {
  const page = readEvents(p, sessionId, { limit: 100 });
  return page.ok ? page.value.events.length : 0;
};

it('captures the session of a Stop hook through the detached worker, and the hook itself prints nothing', async () => {
  const elapsed = await bestOf(AC2_READ_LIMIT_MS, async () => {
    const p = newProject();
    writeSession(p.root, SESSION, turn(p.root, 1));
    const hook = runHook(p, 'Stop', SESSION);
    const hookExit = performance.now();
    expect(hook.run).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
    expect(await waitFor(() => stored(p, SESSION) === 2, START_WAIT_MS)).toBe(true);
    const captureMs = performance.now() - hookExit;
    const page = unwrap(readEvents(p, SESSION, { limit: 100 }));
    expect(page.events.map(event => event.text)).toEqual(['question 1', 'answer 1']);
    expect(await waitFor(() => workerGone(p.root), WORKER_EXIT_LIMIT_MS)).toBe(true);
    // A hook overrun can leave a temp file. The worker removes it after one hour.
    const queued = readdirSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.queueDir));
    expect(hook.repeats === 0 ? queued : queued.filter(name => !name.startsWith(NAMES.queueTempPrefix))).toEqual([]);
    return captureMs;
  });
  expect(elapsed).toBeLessThan(AC2_READ_LIMIT_MS);
}, 200_000); // Three attempts: each allows Git, up to four hooks, capture, and worker exit.

it('stores the last turn and the end of a session when the fsync of the hook never ends', async () => {
  const p = newProject();
  writeSession(p.root, SESSION, turn(p.root, 1));
  const run = runBuiltHook(p.root, 'SessionEnd', SESSION, ['--import', stallFsync]);
  expect(run).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
  // The hook has spent its budget in the fsync, so this run really had the stall.
  expect(internalLines(p.root)).toBe(1);
  expect(await waitFor(() => stored(p, SESSION) === 2, START_WAIT_MS)).toBe(true);
  expect(await waitFor(() => workerGone(p.root), WORKER_EXIT_LIMIT_MS)).toBe(true);
  expect(unwrap(listSessions(p, {})).sessions).toMatchObject([{ session_id: SESSION, status: 'ended' }]);
  expect(readdirSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.queueDir))).toEqual([]);
}, 60_000);

it('captures a second session with a second hook after the first worker has gone', async () => {
  const p = newProject();
  writeSession(p.root, SESSION, turn(p.root, 1));
  writeSession(p.root, OTHER_SESSION, turn(p.root, 2));
  expect(runHook(p, 'Stop', SESSION).run).toMatchObject({ kind: 'clean' });
  expect(await waitFor(() => stored(p, SESSION) === 2, START_WAIT_MS)).toBe(true);
  expect(await waitFor(() => workerGone(p.root), WORKER_EXIT_LIMIT_MS)).toBe(true);
  expect(runHook(p, 'SessionEnd', OTHER_SESSION).run).toMatchObject({ kind: 'clean' });
  expect(await waitFor(() => stored(p, OTHER_SESSION) === 2, START_WAIT_MS)).toBe(true);
}, 120_000);
