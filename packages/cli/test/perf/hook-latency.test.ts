import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, release } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkActiveProject, listSessions } from '@internal/archive';
import { NAMES } from '@internal/contract';
import { DEVFLOW_DIR } from '../../../curation/src/core/devflow-config.js';
import type { HookEvent, ProjectRef } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot, initializedRoot, unwrap } from '../../../../tests/helpers/archive-project.js';
import { MAX_HOOK_REPEATS, archiveErrorLog, internalLines, runBuiltHookKept } from '../../../../tests/helpers/built-bin.js';
import { SESSION } from '../../../../tests/helpers/capture-batch.js';
import { SPAWN_KILL_MS, spawnWithStdin } from '../../../../tests/helpers/spawn.js';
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
// AC-1 spawn-path target, set again from the PR 2 measurements (2026-12-15).
// Measured on one development machine (Node 22.22.3, built bundle): p95 101.6 ms and 102.3 ms, cold 70.6-74.1 ms.
// Profile of the hook parent: Node start about 30 ms, `git rev-parse` in resolveProject about 15 ms,
// two fsync calls of the queue item 6-14 ms, then the detached worker spawn and module load.
// `git rev-parse` stays on the hook path. If a strict run measures over a target, report the numbers; do not raise it.
const SPAWN_TARGET_MS = 150;
const NOOP_P95_LIMIT_MS = STRICT ? NOOP_TARGET_MS : HANG_BOUND_MS;
const SPAWN_P95_LIMIT_MS = STRICT ? SPAWN_TARGET_MS : HANG_BOUND_MS;

const IDLE_STEP_MS = 20;
const IDLE_STEPS = 500;
const IDLE_LIMIT_MS = IDLE_STEPS * IDLE_STEP_MS;
// A drain starts at most 1 + MAX_HOOK_REPEATS hooks, then waits for idle.
const DRAIN_LIMIT_MS = (1 + MAX_HOOK_REPEATS) * SPAWN_KILL_MS + IDLE_LIMIT_MS;
// Let the child kill report a hang before the test limit. Keep one extra kill interval for setup.
const NOOP_TEST_TIMEOUT_MS = (WARM_RUNS + 2) * SPAWN_KILL_MS;
const SPAWN_TEST_TIMEOUT_MS = (WARM_RUNS + 1) * (IDLE_LIMIT_MS + SPAWN_KILL_MS + DRAIN_LIMIT_MS) + IDLE_LIMIT_MS + SPAWN_KILL_MS;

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

function report(path: string, cold: number, warm: readonly number[], limit: number, overruns = 0): void {
  const sorted = [...warm].sort((left, right) => left - right);
  const median = sorted[Math.ceil(sorted.length * 0.5) - 1] ?? Number.POSITIVE_INFINITY;
  console.info(
    `Hook latency, ${path} path: cold=${cold.toFixed(1)} ms, ` +
    `p50=${median.toFixed(1)} ms, p95=${p95(warm).toFixed(1)} ms, max=${(sorted.at(-1) ?? 0).toFixed(1)} ms ` +
    `(${warm.length} warm runs, p95 limit ${limit} ms, ${STRICT ? 'strict' : 'hang bound'}, ` +
    `${overruns} handler budget overruns), ` +
    `${platform()} ${release()} ${arch()}, node ${process.version}`,
  );
}

const workerPid = (root: string): string => join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.workerPid);
const queueFolder = (root: string): string => join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.queueDir);
const queueNames = (root: string): string[] => (existsSync(queueFolder(root)) ? readdirSync(queueFolder(root)) : []);
// A write that the handler budget cut leaves a temp name. The worker removes it only after one hour, and it is no work.
const queuedItems = (root: string): number => queueNames(root).filter(name => !name.startsWith(NAMES.queueTempPrefix)).length;
const queuedTemps = (root: string): number => queueNames(root).filter(name => name.startsWith(NAMES.queueTempPrefix)).length;

/** The events that the archive holds for the session. A worker that has not stored its turn yet gives a lower count. */
function storedEvents(p: ProjectRef): number {
  const page = listSessions(p, {});
  return page.ok ? (page.value.sessions.find(header => header.session_id === SESSION)?.event_count ?? 0) : 0;
}

const ERROR_LOG_SHOWN = 2_000;

/** The state that a failed wait shows: the pid file, the queue and the end of the error log. */
function busyState(root: string): string {
  const errorLog = archiveErrorLog(root);
  const log = existsSync(errorLog) ? readFileSync(errorLog, 'utf8').slice(-ERROR_LOG_SHOWN) : '(none)';
  return `worker.pid=${existsSync(workerPid(root))} queued=${queuedItems(root)} temps=${queuedTemps(root)} errors.log=${log}`;
}

/**
 * Wait until no worker runs and no item waits, at most `IDLE_STEPS` steps. A hook that finds no worker then spawns one.
 * Gives 'idle', or the state at the limit.
 */
async function waitForIdle(root: string): Promise<string> {
  const idle = (): boolean => !existsSync(workerPid(root)) && queuedItems(root) === 0;
  for (let step = 0; step < IDLE_STEPS && !idle(); step += 1) {
    await new Promise(resolve => setTimeout(resolve, IDLE_STEP_MS));
  }
  return idle() ? 'idle' : busyState(root);
}

/** Run one hook on the spawn path. Gives its time, and true if its handler spent the time budget. */
function sampledHook(root: string): { readonly elapsed: number; readonly overran: boolean } {
  const before = internalLines(root);
  const elapsed = hookRun(root, 'Stop', false);
  return { elapsed, overran: internalLines(root) > before };
}

/**
 * A hook whose handler spends its time budget (for example a slow `fsync` on a shared CI runner) gets `INTERNAL` and
 * exits (contract 9.1a). It may exit before it spawns the worker, and a cut write leaves only a temp name. Its turn
 * then waits for the next hook. Run that next hook outside the samples until one keeps its budget, and wait for idle.
 */
async function drainAfterOverrun(root: string): Promise<string> {
  const drain = runBuiltHookKept(root, 'Stop', SESSION);
  expect(drain.run).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
  expect(drain.overran).toBe(false);
  return waitForIdle(root);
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
  let overruns = 0;
  // Each run starts when the last worker has gone, and a new turn is waiting in the source file. So each run queues one
  // item and spawns one worker, and that worker stores two new events.
  for (let run = 0; run <= WARM_RUNS; run += 1) {
    expect(await waitForIdle(root)).toBe('idle');
    if (run > 0) appendSourceFile(session, jsonl(turn(root, run + 1)));
    const { elapsed, overran } = sampledHook(root);
    samples.push(elapsed);
    if (overran) {
      overruns += 1;
      expect(await drainAfterOverrun(root)).toBe('idle');
      expect(storedEvents(project)).toBe(2 * (run + 1));
      continue;
    }
    // A hook that took the no-op path leaves nothing. The worker may already have stored its turn when this check runs.
    const left = existsSync(workerPid(root)) || queuedItems(root) > 0 || storedEvents(project) === 2 * (run + 1);
    expect(left).toBe(true);
  }
  // The last worker must also finish its item. Every turn is then stored: by the worker of its own run, or after a
  // handler budget overrun by the worker of a drain hook.
  expect(await waitForIdle(root)).toBe('idle');
  expect(storedEvents(project)).toBe(2 * (WARM_RUNS + 1));
  const [cold = Number.POSITIVE_INFINITY, ...warm] = samples;
  report('spawn', cold, warm, SPAWN_P95_LIMIT_MS, overruns);
  expect(p95(warm)).toBeLessThanOrEqual(SPAWN_P95_LIMIT_MS);
}, SPAWN_TEST_TIMEOUT_MS);

it.skipIf(!STRICT)('reads a ledger of 104 entries within 300 ms at p95', () => {
  const root = initializedRoot(true);
  roots.push(root);
  const dir = join(root, DEVFLOW_DIR, NAMES.curationDir);
  mkdirSync(dir, { recursive: true });
  const rows = Array.from({ length: 104 }, (_, n) =>
    `## ADR-${n + 1}: Garden note ${n + 1}\n\n- **Scope**: \`garden/*\`\n- **Decision**: Check the seedlings.\n`);
  writeFileSync(join(dir, 'decisions.md'), rows.join('\n'));
  const warm = Array.from({ length: WARM_RUNS }, () => {
    const start = performance.now();
    const run = spawnWithStdin(process.execPath, [bin, 'notes', 'seedlings'], { input: '', cwd: root });
    const elapsed = performance.now() - start;
    expect(run).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
    expect(run.kind === 'clean' && run.stdout.includes('ADR-104')).toBe(true);
    return elapsed;
  });
  console.info(`Notes latency: p95=${p95(warm).toFixed(1)} ms (${WARM_RUNS} runs)`);
  expect(p95(warm)).toBeLessThanOrEqual(300);
}, NOOP_TEST_TIMEOUT_MS);
