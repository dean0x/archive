import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES } from '@internal/contract';
import type { HookEvent } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot, initializedRoot } from '../../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../../tests/helpers/capture-batch.js';
import { spawnWithStdin } from '../../../../tests/helpers/spawn.js';
import { turn, writeSession } from '../../../../tests/helpers/worker-fixture.js';

// The runs use the built bin: run `npm run build` first. The command is the one that `init` writes into the settings.
const bin = fileURLToPath(new URL('../../dist/bin.js', import.meta.url));
const WARM_RUNS = 50;
const NOOP_P95_LIMIT_MS = 100;
// AC-1 spawn-path limit, set again from the PR 2 measurements (Orchestrator decision, 2026-12-15).
// Measured on the founder machine (Node 22.22.3, built bundle): p95 101.6 ms and 102.3 ms, cold 70.6-74.1 ms.
// Profile of the hook parent: Node start about 30 ms, `git rev-parse` in resolveProject about 15 ms,
// two fsync calls of the queue item 6-14 ms, then the detached worker spawn and module load.
// `git rev-parse` stays on the hook path. If CI measures over this limit, report the numbers; do not raise it.
const SPAWN_P95_LIMIT_MS = 150;
const IDLE_STEP_MS = 20;
const IDLE_STEPS = 500;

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

function report(path: string, cold: number, warm: readonly number[]): void {
  const sorted = [...warm].sort((left, right) => left - right);
  const median = sorted[Math.ceil(sorted.length * 0.5) - 1] ?? Number.POSITIVE_INFINITY;
  console.info(
    `Hook latency, ${path} path: cold=${cold.toFixed(1)} ms, ` +
    `p50=${median.toFixed(1)} ms, p95=${p95(warm).toFixed(1)} ms, max=${(sorted.at(-1) ?? 0).toFixed(1)} ms (${warm.length} warm runs)`,
  );
}

const workerPid = (root: string): string => join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.workerPid);
const queueFolder = (root: string): string => join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.queueDir);

/** Wait until no worker runs and no item waits, at most `IDLE_STEPS` steps. A hook that finds no worker then spawns one. */
async function waitForIdle(root: string): Promise<boolean> {
  const idle = (): boolean =>
    !existsSync(workerPid(root)) && (!existsSync(queueFolder(root)) || readdirSync(queueFolder(root)).length === 0);
  for (let step = 0; step < IDLE_STEPS && !idle(); step += 1) {
    await new Promise(resolve => setTimeout(resolve, IDLE_STEP_MS));
  }
  return idle();
}

it('exits the no-op hook path within 100 ms at p95 over 50 warm runs', () => {
  const root = emptyRoot();
  roots.push(root);
  const cold = hookRun(root, 'Stop', true);
  const warm = Array.from({ length: WARM_RUNS }, () => hookRun(root, 'Stop', true));
  report('no-op', cold, warm);
  expect(p95(warm)).toBeLessThanOrEqual(NOOP_P95_LIMIT_MS);
});

it('exits the spawn hook path within 150 ms at p95 over 50 warm runs', async () => {
  const root = initializedRoot(true);
  roots.push(root);
  writeSession(root, SESSION, turn(root, 1));
  const samples: number[] = [];
  // Each run starts when the last worker has gone, so each run queues one item and spawns one worker.
  for (let run = 0; run <= WARM_RUNS; run += 1) {
    expect(await waitForIdle(root)).toBe(true);
    samples.push(hookRun(root, 'Stop', false));
  }
  // The last worker must also finish its item. This shows that the runs queued work and started workers.
  expect(await waitForIdle(root)).toBe(true);
  const [cold = Number.POSITIVE_INFINITY, ...warm] = samples;
  report('spawn', cold, warm);
  expect(p95(warm)).toBeLessThanOrEqual(SPAWN_P95_LIMIT_MS);
}, 120_000);
