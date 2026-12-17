import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { checkActiveProject, readEvents } from '@internal/archive';
import { NAMES } from '@internal/contract';
import type { HookEvent, ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { runBuiltHook, waitFor } from '../../../tests/helpers/built-bin.js';
import { OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import { turn, writeSession } from '../../../tests/helpers/worker-fixture.js';

/** AC-2: a turn shows in `readEvents` within 3 s of its Stop hook. */
const AC2_READ_LIMIT_MS = 3000;

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot(true))); });
afterEach(async () => {
  // Let a worker that is still running finish before its project folder goes.
  await waitFor(() => !existsSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.workerPid)), AC2_READ_LIMIT_MS);
  rmSync(p.root, { recursive: true });
});

const runHook = (event: HookEvent, sessionId: string) => runBuiltHook(p.root, event, sessionId);
const stored = (sessionId: string): number => {
  const page = readEvents(p, sessionId, { limit: 100 });
  return page.ok ? page.value.events.length : 0;
};

it('captures the session of a Stop hook through the detached worker, and the hook itself prints nothing', async () => {
  writeSession(p.root, SESSION, turn(p.root, 1));
  const hook = runHook('Stop', SESSION);
  expect(hook).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
  // The parent has gone. The worker is its own process and finishes the capture by itself.
  const hookExit = performance.now();
  expect(await waitFor(() => stored(SESSION) === 2, AC2_READ_LIMIT_MS)).toBe(true);
  expect(performance.now() - hookExit).toBeLessThanOrEqual(AC2_READ_LIMIT_MS);
  const page = unwrap(readEvents(p, SESSION, { limit: 100 }));
  expect(page.events.map(event => event.text)).toEqual(['question 1', 'answer 1']);
  expect(await waitFor(() => !existsSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.workerPid)), AC2_READ_LIMIT_MS)).toBe(true);
  expect(readdirSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.queueDir))).toEqual([]);
});

it('captures a second session with a second hook after the first worker has gone', async () => {
  writeSession(p.root, SESSION, turn(p.root, 1));
  writeSession(p.root, OTHER_SESSION, turn(p.root, 2));
  expect(runHook('Stop', SESSION)).toMatchObject({ kind: 'clean' });
  expect(await waitFor(() => stored(SESSION) === 2, AC2_READ_LIMIT_MS)).toBe(true);
  expect(await waitFor(() => !existsSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.workerPid)), AC2_READ_LIMIT_MS)).toBe(true);
  expect(runHook('SessionEnd', OTHER_SESSION)).toMatchObject({ kind: 'clean' });
  expect(await waitFor(() => stored(OTHER_SESSION) === 2, AC2_READ_LIMIT_MS)).toBe(true);
});
