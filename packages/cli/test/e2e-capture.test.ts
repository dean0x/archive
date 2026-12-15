import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkActiveProject, readEvents } from '@internal/archive';
import { NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { turn, writeSession } from '../../../tests/helpers/worker-fixture.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
/** AC-2: a turn shows in `readEvents` within 3 s of its Stop hook. */
const AC2_READ_LIMIT_MS = 3000;
const WAIT_STEP_MS = 50;
const WAIT_STEPS = AC2_READ_LIMIT_MS / WAIT_STEP_MS;

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot(true))); });
afterEach(async () => {
  // Let a worker that is still running finish before its project folder goes.
  await waitFor(() => !existsSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.workerPid)));
  rmSync(p.root, { recursive: true });
});

/** Poll a condition at a fixed step, at most `WAIT_STEPS` times. */
async function waitFor(done: () => boolean): Promise<boolean> {
  for (let step = 0; step < WAIT_STEPS; step += 1) {
    if (done()) return true;
    await new Promise(resolve => setTimeout(resolve, WAIT_STEP_MS));
  }
  return done();
}

function runHook(event: string, sessionId: string) {
  return spawnWithStdin(process.execPath, ['--no-experimental-sqlite', bin, 'hook', event], {
    input: JSON.stringify({ hook_event_name: event, session_id: sessionId, agent_id: null }),
    env: { ...process.env, [NAMES.claudeProjectDirEnv]: p.root },
  });
}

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
  expect(await waitFor(() => stored(SESSION) === 2)).toBe(true);
  expect(performance.now() - hookExit).toBeLessThanOrEqual(AC2_READ_LIMIT_MS);
  const page = unwrap(readEvents(p, SESSION, { limit: 100 }));
  expect(page.events.map(event => event.text)).toEqual(['question 1', 'answer 1']);
  expect(await waitFor(() => !existsSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.workerPid)))).toBe(true);
  expect(readdirSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.queueDir))).toEqual([]);
});

it('captures a second session with a second hook after the first worker has gone', async () => {
  writeSession(p.root, SESSION, turn(p.root, 1));
  writeSession(p.root, OTHER_SESSION, turn(p.root, 2));
  expect(runHook('Stop', SESSION)).toMatchObject({ kind: 'clean' });
  expect(await waitFor(() => stored(SESSION) === 2)).toBe(true);
  expect(await waitFor(() => !existsSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.workerPid)))).toBe(true);
  expect(runHook('SessionEnd', OTHER_SESSION)).toMatchObject({ kind: 'clean' });
  expect(await waitFor(() => stored(OTHER_SESSION) === 2)).toBe(true);
});
