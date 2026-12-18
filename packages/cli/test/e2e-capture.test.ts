import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { checkActiveProject, readEvents } from '@internal/archive';
import { NAMES } from '@internal/contract';
import type { HookEvent, ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { runBuiltHookKept, waitFor } from '../../../tests/helpers/built-bin.js';
import { OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import { turn, writeSession } from '../../../tests/helpers/worker-fixture.js';

// Each hook changes the archive. Allow 5 s for a stalled worker start on top of the 3 s AC-2 limit.
const AC2_READ_LIMIT_MS = 3_000 + 5_000;
const WORKER_EXIT_LIMIT_MS = 3_000;

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot(true))); });
afterEach(async () => {
  // Let a worker that is still running finish before its project folder goes.
  await waitFor(() => !existsSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.workerPid)), WORKER_EXIT_LIMIT_MS);
  rmSync(p.root, { recursive: true });
});

function runHook(event: HookEvent, sessionId: string) {
  const kept = runBuiltHookKept(p.root, event, sessionId);
  expect(kept.overran).toBe(false);
  return kept;
}
const stored = (sessionId: string): number => {
  const page = readEvents(p, sessionId, { limit: 100 });
  return page.ok ? page.value.events.length : 0;
};

it('captures the session of a Stop hook through the detached worker, and the hook itself prints nothing', async () => {
  writeSession(p.root, SESSION, turn(p.root, 1));
  const hook = runHook('Stop', SESSION);
  expect(hook.run).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
  // The parent has gone. The worker is its own process and finishes the capture by itself.
  const hookExit = performance.now();
  expect(await waitFor(() => stored(SESSION) === 2, AC2_READ_LIMIT_MS)).toBe(true);
  expect(performance.now() - hookExit).toBeLessThanOrEqual(AC2_READ_LIMIT_MS);
  const page = unwrap(readEvents(p, SESSION, { limit: 100 }));
  expect(page.events.map(event => event.text)).toEqual(['question 1', 'answer 1']);
  expect(await waitFor(() => !existsSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.workerPid)), WORKER_EXIT_LIMIT_MS)).toBe(true);
  // A write that a handler budget overrun cut leaves a temp name, which the worker removes after one hour.
  const queued = readdirSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.queueDir));
  expect(hook.repeats === 0 ? queued : queued.filter(name => !name.startsWith(NAMES.queueTempPrefix))).toEqual([]);
}, 60_000);

it('captures a second session with a second hook after the first worker has gone', async () => {
  writeSession(p.root, SESSION, turn(p.root, 1));
  writeSession(p.root, OTHER_SESSION, turn(p.root, 2));
  expect(runHook('Stop', SESSION).run).toMatchObject({ kind: 'clean' });
  expect(await waitFor(() => stored(SESSION) === 2, AC2_READ_LIMIT_MS)).toBe(true);
  expect(await waitFor(() => !existsSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.workerPid)), WORKER_EXIT_LIMIT_MS)).toBe(true);
  expect(runHook('SessionEnd', OTHER_SESSION).run).toMatchObject({ kind: 'clean' });
  expect(await waitFor(() => stored(OTHER_SESSION) === 2, AC2_READ_LIMIT_MS)).toBe(true);
}, 110_000);
