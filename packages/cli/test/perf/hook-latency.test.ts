import { existsSync, readdirSync, rmSync } from 'node:fs';
import { arch, platform, release } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkActiveProject, listSessions } from '@internal/archive';
import { NAMES } from '@internal/contract';
import type { HookEvent, ProjectRef } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot, initializedRoot, unwrap } from '../../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../../tests/helpers/capture-batch.js';
import { spawnWithStdin } from '../../../../tests/helpers/spawn.js';
import { appendSourceFile, jsonl } from '../../../../tests/helpers/transcript.js';
import { turn, writeSession } from '../../../../tests/helpers/worker-fixture.js';

// The runs use the built bin: run `npm run build` first. The command is the one that `init` writes into the settings.
const bin = fileURLToPath(new URL('../../dist/bin.js', import.meta.url));
const WARM_RUNS = 50;

// Two limits, chosen by one explicit switch. CI does not set it, so CI asserts only a wide hang bound on the p95 of
// both paths and prints p50, p95 and max with the platform and the Node version into the job log. The targets are
// asserted only in a local run: `ARCHIVE_PERF_STRICT=1 npm run test:perf -- packages/cli/test/perf/hook-latency.test.ts`.
// The targets came from one development machine, so a shared CI runner must not gate on them.
const STRICT = process.env.ARCHIVE_PERF_STRICT === '1';
const HANG_BOUND_MS = 500;
const NOOP_TARGET_MS = 100;
// AC-1 spawn-path target, set again from the PR 2 measurements (Orchestrator decision, 2026-12-15).
// Measured on the founder machine (Node 22.22.3, built bundle): p95 101.6 ms and 102.3 ms, cold 70.6-74.1 ms.
// Profile of the hook parent: Node start about 30 ms, `git rev-parse` in resolveProject about 15 ms,
// two fsync calls of the queue item 6-14 ms, then the detached worker spawn and module load.
// `git rev-parse` stays on the hook path. If a strict run measures over a target, report the numbers; do not raise it.
const SPAWN_TARGET_MS = 150;
const NOOP_P95_LIMIT_MS = STRICT ? NOOP_TARGET_MS : HANG_BOUND_MS;
const SPAWN_P95_LIMIT_MS = STRICT ? SPAWN_TARGET_MS : HANG_BOUND_MS;

const IDLE_STEP_MS = 20;
const IDLE_STEPS = 500;
const IDLE_LIMIT_MS = IDLE_STEPS * IDLE_STEP_MS;
// `spawnWithStdin` kills a hook that runs longer than 5 s, so one run is at most this long.
const HOOK_RUN_LIMIT_MS = 5_000;
// The worst case of a test that passes: every run takes its full limit. A run that goes over fails its own check first.
const NOOP_TEST_TIMEOUT_MS = (WARM_RUNS + 1) * HOOK_RUN_LIMIT_MS;
const SPAWN_TEST_TIMEOUT_MS = (WARM_RUNS + 1) * (IDLE_LIMIT_MS + HOOK_RUN_LIMIT_MS) + IDLE_LIMIT_MS;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

/** The time of one hook parent, from its start to its exit. A run that prints or fails is not a latency sample. */
function hookRun(root: string, event: HookEvent, internal: boolean): number {
  const start = performance.now();
  const outcome = spawnWithStdin(process.execPath, [bin, 'hook', event], {
    input: JSON.stringify({ hook_event_name: event, session_id: SESSION, agent_id: null }),
    cwd: root,
    env: { ...process.env, [NAMES.claudeProjectDirEnv]: root, [NAMES.internalEnv]: internal ? '1' : undefined },
  });
  const elapsed = performance.now() - start;
  expect(outcome).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
  return elapsed;
}

/** The nearest-rank p95 of the samples. */
function p95(samples: readonly number[]): number {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * 0.95) - 1] ?? Number.POSITIVE_INFINITY;
}

function report(path: string, cold: number, warm: readonly number[], limit: number): void {
  const sorted = [...warm].sort((left, right) => left - right);
  const median = sorted[Math.ceil(sorted.length * 0.5) - 1] ?? Number.POSITIVE_INFINITY;
  console.info(
    `Hook latency, ${path} path: cold=${cold.toFixed(1)} ms, ` +
    `p50=${median.toFixed(1)} ms, p95=${p95(warm).toFixed(1)} ms, max=${(sorted.at(-1) ?? 0).toFixed(1)} ms ` +
    `(${warm.length} warm runs, p95 limit ${limit} ms, ${STRICT ? 'strict' : 'hang bound'}), ` +
    `${platform()} ${release()} ${arch()}, node ${process.version}`,
  );
}

const workerPid = (root: string): string => join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.workerPid);
const queueFolder = (root: string): string => join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.queueDir);
const queuedItems = (root: string): number => (existsSync(queueFolder(root)) ? readdirSync(queueFolder(root)).length : 0);

/** The events that the archive holds for the session. A worker that has not stored its turn yet gives a lower count. */
function storedEvents(p: ProjectRef): number {
  const page = listSessions(p, {});
  return page.ok ? (page.value.sessions.find(header => header.session_id === SESSION)?.event_count ?? 0) : 0;
}

/** Wait until no worker runs and no item waits, at most `IDLE_STEPS` steps. A hook that finds no worker then spawns one. */
async function waitForIdle(root: string): Promise<boolean> {
  const idle = (): boolean => !existsSync(workerPid(root)) && queuedItems(root) === 0;
  for (let step = 0; step < IDLE_STEPS && !idle(); step += 1) {
    await new Promise(resolve => setTimeout(resolve, IDLE_STEP_MS));
  }
  return idle();
}

it(`exits the no-op hook path within ${NOOP_P95_LIMIT_MS} ms at p95 over ${WARM_RUNS} warm runs`, () => {
  const root = emptyRoot();
  roots.push(root);
  const cold = hookRun(root, 'Stop', true);
  const warm = Array.from({ length: WARM_RUNS }, () => hookRun(root, 'Stop', true));
  report('no-op', cold, warm, NOOP_P95_LIMIT_MS);
  expect(p95(warm)).toBeLessThanOrEqual(NOOP_P95_LIMIT_MS);
}, NOOP_TEST_TIMEOUT_MS);

it(`exits the spawn hook path within ${SPAWN_P95_LIMIT_MS} ms at p95 over ${WARM_RUNS} warm runs`, async () => {
  const root = initializedRoot(true);
  roots.push(root);
  const project = unwrap(checkActiveProject(root));
  const session = writeSession(root, SESSION, turn(root, 1));
  const samples: number[] = [];
  // Each run starts when the last worker has gone, and a new turn is waiting in the source file. So each run queues one
  // item and spawns one worker, and that worker stores two new events.
  for (let run = 0; run <= WARM_RUNS; run += 1) {
    expect(await waitForIdle(root)).toBe(true);
    if (run > 0) appendSourceFile(session, jsonl(turn(root, run + 1)));
    samples.push(hookRun(root, 'Stop', false));
    // A hook that took the no-op path leaves nothing. The worker may already have stored its turn when this check runs.
    const left = existsSync(workerPid(root)) || queuedItems(root) > 0 || storedEvents(project) === 2 * (run + 1);
    expect(left).toBe(true);
  }
  // The last worker must also finish its item. Every run then stored its own turn, so each one spawned a worker.
  expect(await waitForIdle(root)).toBe(true);
  expect(storedEvents(project)).toBe(2 * (WARM_RUNS + 1));
  const [cold = Number.POSITIVE_INFINITY, ...warm] = samples;
  report('spawn', cold, warm, SPAWN_P95_LIMIT_MS);
  expect(p95(warm)).toBeLessThanOrEqual(SPAWN_P95_LIMIT_MS);
}, SPAWN_TEST_TIMEOUT_MS);
