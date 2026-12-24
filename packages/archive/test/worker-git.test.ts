import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { storedEvents } from '../../../tests/helpers/session-capture.js';
import { uuid } from '../../../tests/helpers/transcript.js';
import { errorCodes, queue, queueNames, runWorkerOk, turn, writeSession } from '../../../tests/helpers/worker-fixture.js';
import { doctor } from '../src/install/doctor.js';
import { checkActiveProject } from '../src/project.js';

vi.mock('node:child_process', { spy: true });
const { execFileSync: runProgram } = await vi.importActual<{ execFileSync: typeof execFileSync }>('node:child_process');

const DAY_MS = 24 * 60 * 60 * 1_000;
const ON_TIME = uuid(4_101) as SessionId;
const LATE = uuid(4_102) as SessionId;
let p: ProjectRef;
let lateFolder: string;
let gitAnswers: boolean;

// Git gives no answer for one folder of the project, as if it were stopped at its limit.
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot(true)));
  lateFolder = join(p.root, 'late');
  mkdirSync(lateFolder);
  writeSession(p.root, ON_TIME, turn(p.root, 1));
  writeSession(lateFolder, LATE, turn(lateFolder, 2));
  gitAnswers = false;
  vi.mocked(execFileSync).mockImplementation(((...call: Parameters<typeof execFileSync>) => {
    if (!gitAnswers && (call[2] as { cwd?: string }).cwd === lateFolder) throw Object.assign(new Error(), { code: 'ETIMEDOUT', status: null });
    return runProgram(...call);
  }) as typeof execFileSync);
});
afterEach(() => rmSync(p.root, { recursive: true }));

const count = (id: SessionId): number => storedEvents(p, id).length;

it('keeps an item while Git gives no answer for its folder, stores the other session, and stores it later', async () => {
  queue(p, 'Stop', LATE);
  queue(p, 'Stop', ON_TIME);

  expect(await runWorkerOk(p)).toMatchObject({ done: 1, invalid: 0 });
  expect(count(ON_TIME)).toBe(2);
  expect(() => count(LATE)).toThrow();
  expect(queueNames(p)).toHaveLength(1);
  expect(errorCodes(p)).toEqual(['GIT_FAILED']);
  expect(unwrap(doctor(p)).queue.backlog).toBe(1);

  gitAnswers = true;
  expect(await runWorkerOk(p)).toMatchObject({ done: 1, invalid: 0 });
  expect(count(LATE)).toBe(2);
  expect(queueNames(p)).toEqual([]);
});

it.each([
  { days: 29, left: 1 },
  { days: 31, left: 0 },
])('has $left item left when Git gave no answer for $days days', async ({ days, left }) => {
  queue(p, 'Stop', LATE, { queuedAt: Date.now() - days * DAY_MS });

  expect(await runWorkerOk(p)).toMatchObject({ done: 0, invalid: 1 - left });
  expect(queueNames(p)).toHaveLength(left);
  expect(errorCodes(p)).toEqual(['GIT_FAILED']);
});

it('does not pass over a file in the backfill when Git gives no answer for its folder', async () => {
  queue(p, 'SessionStart', ON_TIME);
  await runWorkerOk(p);
  expect(() => count(LATE)).toThrow();

  gitAnswers = true;
  queue(p, 'SessionStart', ON_TIME);
  await runWorkerOk(p);
  expect(count(LATE)).toBe(2);
});
