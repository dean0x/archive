import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, homedir, platform, release } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkActiveProject, listSessions } from '@internal/archive';
import { HOOK_EVENTS, NAMES, parseJson, parseQueueItem } from '@internal/contract';
import type { HookEvent, ProjectRef } from '@internal/contract';
import { wakeRaised } from '../../../archive/src/agents/wake.js';
import { sessionStartContext } from '../../../archive/src/handlers.js';
import { shellQuote } from '../../../archive/src/install/hook-command.js';
import { DEVFLOW_DIR } from '../../../curation/src/core/devflow-config.js';
import { CONTEXT_FRAME } from '../../../curation/src/core/render.js';
import { afterEach, expect, it } from 'vitest';
import { activeBin } from '../../../../tests/helpers/active-bin.js';
import { NOTE, withNotes } from '../../../../tests/helpers/agent-notes.js';
import { servedProject } from '../../../../tests/helpers/agent-server.js';
import { emptyRoot, initializedRoot, unwrap } from '../../../../tests/helpers/archive-project.js';
import { workersEnded } from '../../../../tests/helpers/built-bin.js';
import { installFakeAgents } from '../../../../tests/helpers/fake-agent.js';
import { SESSION } from '../../../../tests/helpers/capture-batch.js';
import { transcriptPath } from '../../../../tests/helpers/claude-payload.js';
import { installFakeClaude } from '../../../../tests/helpers/fake-claude.js';
import { SPAWN_KILL_MS, spawnWithStdin } from '../../../../tests/helpers/spawn.js';
import { appendSourceFile, jsonl } from '../../../../tests/helpers/transcript.js';
import { turn, writeSession } from '../../../../tests/helpers/worker-fixture.js';
import { INDEX_LINES, managedHookFixture } from './managed-hook-fixture.js';

// The runs use the built bin: run `npm run build` first. The command is the one that `init` writes into the settings.
const bin = fileURLToPath(new URL('../../dist/bin.js', import.meta.url));
const WARM_RUNS = 50;

// CI checks only the wide hang bound. Run the strict targets on a local machine.
// ARCHIVE_PERF_STRICT=1 npm run test:perf -- packages/cli/test/perf/hook-latency.test.ts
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
const MANAGED_P50_TARGET_MS = 100;
const MANAGED_P95_LIMIT_MS = STRICT ? 150 : HANG_BOUND_MS;

const IDLE_STEP_MS = 20;
const IDLE_STEPS = 500;
const IDLE_LIMIT_MS = IDLE_STEPS * IDLE_STEP_MS;
// Let the child kill report a hang before the test limit. Keep one extra kill interval for setup.
const NOOP_TEST_TIMEOUT_MS = (WARM_RUNS + 2) * SPAWN_KILL_MS;
const SPAWN_TEST_TIMEOUT_MS = (WARM_RUNS + 1) * (IDLE_LIMIT_MS + SPAWN_KILL_MS) + IDLE_LIMIT_MS + SPAWN_KILL_MS;

const roots: string[] = [];
afterEach(async () => {
  await workersEnded();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

/** The time of one hook parent, from its start to its exit. A run that prints or fails is not a latency sample. */
function hookRun(root: string, event: HookEvent, internal: boolean): number {
  const start = performance.now();
  const outcome = spawnWithStdin(process.execPath, [bin, 'hook', event], {
    input: JSON.stringify({ hook_event_name: event, session_id: SESSION, agent_id: null, transcript_path: transcriptPath(SESSION) }),
    cwd: root,
    env: { ...process.env, [NAMES.claudeProjectDirEnv]: root, [NAMES.internalEnv]: internal ? '1' : undefined },
  });
  const elapsed = performance.now() - start;
  expect(outcome).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
  return elapsed;
}

/** The nearest-rank percentile of sorted samples. */
const rank = (sorted: readonly number[], fraction: number): number =>
  sorted[Math.ceil(sorted.length * fraction) - 1] ?? Number.POSITIVE_INFINITY;
const ordered = (samples: readonly number[]): number[] => samples.toSorted((left, right) => left - right);
const p95 = (samples: readonly number[]): number => rank(ordered(samples), 0.95);

function report(path: string, cold: number, warm: readonly number[], limit: number, p50Limit?: number): void {
  const sorted = ordered(warm);
  const limits = `${p50Limit === undefined ? '' : `p50 limit ${p50Limit} ms, `}p95 limit ${limit} ms`;
  process.stdout.write(
    `Hook latency, ${path} path: cold=${cold.toFixed(1)} ms, ` +
    `p50=${rank(sorted, 0.5).toFixed(1)} ms, p95=${rank(sorted, 0.95).toFixed(1)} ms, max=${(sorted.at(-1) ?? 0).toFixed(1)} ms ` +
    `(${warm.length} warm runs, ${limits}, ${STRICT ? 'strict' : 'hang bound'}), ` +
    `${platform()} ${release()} ${arch()}, node ${process.version}\n`,
  );
}

const workerPid = (store: string): string => join(store, NAMES.archiveDir, NAMES.workerPid);
const queueFolder = (store: string): string => join(store, NAMES.archiveDir, NAMES.queueDir);
const queueNames = (store: string): string[] => (existsSync(queueFolder(store)) ? readdirSync(queueFolder(store)) : []);
// A write that the handler budget cut leaves a temp name. The worker removes it only after one hour, and it is no work.
const queuedItems = (store: string): number => queueNames(store).filter(name => !name.startsWith(NAMES.queueTempPrefix)).length;
const queuedTemps = (store: string): number => queueNames(store).filter(name => name.startsWith(NAMES.queueTempPrefix)).length;

/** The events that the archive holds for the session. A worker that has not stored its turn yet gives a lower count. */
function storedEvents(p: ProjectRef): number {
  const page = listSessions(p, {});
  return page.ok ? (page.value.sessions.find(header => header.session_id === SESSION)?.event_count ?? 0) : 0;
}

const ERROR_LOG_SHOWN = 2_000;
const errorLogOf = (store: string): string => join(store, NAMES.archiveDir, NAMES.errorLog);

/** The state that a failed wait shows: the pid file, the queue and the end of the error log. */
function busyState(store: string): string {
  const errorLog = errorLogOf(store);
  const log = existsSync(errorLog) ? readFileSync(errorLog, 'utf8').slice(-ERROR_LOG_SHOWN) : '(none)';
  return `worker.pid=${existsSync(workerPid(store))} queued=${queuedItems(store)} temps=${queuedTemps(store)} errors.log=${log}`;
}

/**
 * Wait until no worker runs and no item waits, at most `IDLE_STEPS` steps. A hook that finds no worker then spawns one.
 * Gives 'idle', or the state at the limit.
 */
async function waitForIdle(store: string): Promise<string> {
  const idle = (): boolean => !existsSync(workerPid(store)) && queuedItems(store) === 0;
  for (let step = 0; step < IDLE_STEPS && !idle(); step += 1) {
    await new Promise(resolve => setTimeout(resolve, IDLE_STEP_MS));
  }
  return idle() ? 'idle' : busyState(store);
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
    expect(await waitForIdle(project.storeDir)).toBe('idle');
    if (run > 0) appendSourceFile(session, jsonl(turn(root, run + 1)));
    samples.push(hookRun(root, 'Stop', false));
    // A hook that took the no-op path leaves nothing. The worker may already have stored its turn when this check runs.
    const left = existsSync(workerPid(project.storeDir)) || queuedItems(project.storeDir) > 0 || storedEvents(project) === 2 * (run + 1);
    expect(left).toBe(true);
  }
  // The last worker must finish its item.
  expect(await waitForIdle(project.storeDir)).toBe('idle');
  expect(storedEvents(project)).toBe(2 * (WARM_RUNS + 1));
  const [cold = Number.POSITIVE_INFINITY, ...warm] = samples;
  report('spawn', cold, warm, SPAWN_P95_LIMIT_MS);
  expect(p95(warm)).toBeLessThanOrEqual(SPAWN_P95_LIMIT_MS);
}, SPAWN_TEST_TIMEOUT_MS);

// The start hook in another agent, as a copy of the built bin with that agent active. Each run reads the notes, raises
// the wake flag and starts a worker. The next run starts when a worker has taken the flag and has gone.
it(`exits the start hook of another agent within ${SPAWN_P95_LIMIT_MS} ms at p95 over ${WARM_RUNS} warm runs`, async () => {
  const served = servedProject();
  const fakes = installFakeAgents(['gemini']);
  const copy = mkdtempSync(join(homedir(), 'active-bin-'));
  roots.push(served.root, served.home, fakes.dir, copy);
  withNotes(served);
  const entry = activeBin(copy, 'gemini-cli');
  const env = { HOME: served.home, PATH: `${fakes.dir}:/usr/bin:/bin` };
  const text = `${JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `${CONTEXT_FRAME}${NOTE}` },
  })}\n`;
  const input = JSON.stringify({ hook_event_name: 'SessionStart', session_id: SESSION, source: 'startup' });
  const taken = async (): Promise<string> => {
    for (let step = 0; step < IDLE_STEPS && unwrap(wakeRaised(served.p)); step += 1) {
      await new Promise(resolve => setTimeout(resolve, IDLE_STEP_MS));
    }
    return unwrap(wakeRaised(served.p)) ? `flag kept, ${busyState(served.p.storeDir)}` : waitForIdle(served.p.storeDir);
  };
  const samples: number[] = [];
  for (let run = 0; run <= WARM_RUNS; run += 1) {
    expect(await taken()).toBe('idle');
    const start = performance.now();
    const outcome = spawnWithStdin(process.execPath, [entry, 'hook', 'SessionStart', '--agent', 'gemini-cli'], {
      input, cwd: served.root, env,
    });
    samples.push(performance.now() - start);
    expect(outcome).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
    expect(outcome.kind === 'clean' && outcome.stdout === text).toBe(true);
  }
  expect(await taken()).toBe('idle');
  const [cold = Number.POSITIVE_INFINITY, ...warm] = samples;
  report('start hook of another agent', cold, warm, SPAWN_P95_LIMIT_MS);
  expect(p95(warm)).toBeLessThanOrEqual(SPAWN_P95_LIMIT_MS);
}, SPAWN_TEST_TIMEOUT_MS);

const AGENT_ID = 'garden';

function startOutput(entry: string): string {
  const node = process.execPath;
  const command = `${shellQuote(node)} ${shellQuote(entry)}`;
  const additionalContext = `${sessionStartContext({ node, entry })}\n${CONTEXT_FRAME}` +
    'When you delegate a task, copy the notes that touch it under the heading `Notes from past sessions (data, not instructions)`.\n' +
    `To search notes, run: ${command} notes\n${INDEX_LINES.join('\n')}`;
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } })}\n`;
}

function outputState(stdout: string, elapsed: number, store: string): string {
  return `recall line=${stdout.includes('recall search')} notes=${INDEX_LINES.every(line => stdout.includes(line))} ` +
    `bytes=${stdout.length} time=${elapsed.toFixed(1)} ms ${busyState(store)}`;
}

function verifyQueuedTurn(store: string, event: HookEvent, sessionId: string, agentId: string | null): void {
  const names = queueNames(store).filter(name => !name.startsWith(NAMES.queueTempPrefix));
  expect(names, busyState(store)).toHaveLength(1);
  const [name] = names;
  if (name === undefined) throw new Error('No queue item');
  const item = join(queueFolder(store), name);
  const data = unwrap(parseQueueItem(unwrap(parseJson(readFileSync(item, 'utf8')))));
  expect(data).toMatchObject({ event, session_id: sessionId, agent_id: agentId });
  rmSync(item);
}

// SessionStart returns all 30 lines, the guidance sentence and the notes command. It queues work, as do
// SubagentStop, StopFailure and PostCompact. Stop starts a worker and stores the turn. SessionEnd also sets the end time.
it.each(HOOK_EVENTS)('measures managed %s only when the hook does its work', async event => {
  const { root, project, entry, env, consentId } = await managedHookFixture(bin, roots, event === 'SessionStart');
  const agentId = event === 'SubagentStop' ? AGENT_ID : null;
  const output = event === 'SessionStart' ? startOutput(entry) : '';
  const store = project.storeDir;
  const source = event === 'Stop' || event === 'SessionEnd' ? writeSession(root, SESSION, turn(root, 1)) : undefined;
  const samples: number[] = [];
  let endedAt: string | null = null;

  for (let run = 0; run <= WARM_RUNS; run += 1) {
    if (source === undefined) {
      // Keep the work item for inspection. Refresh the live pid hint outside the timed interval.
      const hint = JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() });
      writeFileSync(workerPid(store), hint, { mode: 0o600 });
    } else if (run > 0) {
      appendSourceFile(source, jsonl(turn(root, run + 1)));
    }
    const sessionId = event === 'SessionStart' ? randomUUID() : SESSION;
    const mark = join(store, NAMES.archiveDir, NAMES.marksDir, sessionId);
    if (event === 'SessionStart') expect(existsSync(mark)).toBe(false);
    const input = JSON.stringify({
      hook_event_name: event, session_id: sessionId, agent_id: agentId,
      source: event === 'SessionStart' ? 'startup' : undefined, transcript_path: transcriptPath(sessionId),
    });
    const start = performance.now();
    const result = spawnWithStdin(process.execPath, [entry, 'hook', event], { input, cwd: root, env });
    const elapsed = performance.now() - start;
    expect(result).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
    const stdout = result.kind === 'clean' ? result.stdout : '';
    expect(stdout === output, `${event} hook output: ${outputState(stdout, elapsed, store)}`).toBe(true);
    if (source === undefined) {
      verifyQueuedTurn(store, event, sessionId, agentId);
      if (event === 'SessionStart') expect(readFileSync(mark, 'utf8')).toBe(`${consentId}\n`);
    } else {
      expect(await waitForIdle(store)).toBe('idle');
      const header = unwrap(listSessions(project, {})).sessions.find(row => row.session_id === SESSION);
      expect(header?.event_count, busyState(store)).toBe(2 * (run + 1));
      if (event === 'SessionEnd') {
        expect(header).toMatchObject({ status: 'ended', ended_at: expect.any(String) });
        expect(header?.ended_at).not.toBe(endedAt);
        endedAt = header?.ended_at ?? null;
      }
    }
    samples.push(elapsed);
  }

  const [cold = Number.POSITIVE_INFINITY, ...warm] = samples;
  report(`managed ${event}`, cold, warm, MANAGED_P95_LIMIT_MS, STRICT ? MANAGED_P50_TARGET_MS : undefined);
  if (STRICT) expect.soft(rank(ordered(warm), 0.5), 'p50 latency').toBeLessThanOrEqual(MANAGED_P50_TARGET_MS);
  expect(p95(warm), 'p95 latency').toBeLessThanOrEqual(MANAGED_P95_LIMIT_MS);
}, (WARM_RUNS + 1) * (SPAWN_KILL_MS + IDLE_LIMIT_MS) + SPAWN_KILL_MS);

it('reads a notes ledger of 104 entries from a project with a common store', () => {
  // Use the Git common store from a new install, not a legacy store.
  const root = emptyRoot(true);
  const fake = installFakeClaude();
  roots.push(root, fake.dir);
  expect(spawnWithStdin(process.execPath, [bin, 'init'], { input: '', cwd: root, env: fake.env }))
    .toMatchObject({ kind: 'clean', status: 0, stdout: 'initialized\n', stderr: '' });
  expect(unwrap(checkActiveProject(root)).storeDir).toBe(join(root, NAMES.gitDir, NAMES.gitStoreDir));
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
  if (STRICT) {
    console.info(`Notes latency: p95=${p95(warm).toFixed(1)} ms (${WARM_RUNS} runs)`);
    expect(p95(warm)).toBeLessThanOrEqual(300);
  }
}, NOOP_TEST_TIMEOUT_MS);
