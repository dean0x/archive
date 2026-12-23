import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import type { HookEvent, ProjectRef, SessionId } from '@internal/contract';
import { createPrivate } from '../../packages/archive/src/fsx.js';
import { planEnqueue, raiseOverflow } from '../../packages/archive/src/capture/queue.js';
import type { Enqueued } from '../../packages/archive/src/capture/queue.js';
import { encodeFolderName } from '../../packages/archive/src/capture/source-root.js';
import { runCaptureWorker } from '../../packages/archive/src/capture/worker.js';
import type { WorkerOptions, WorkerReport } from '../../packages/archive/src/capture/worker.js';
import { archivePath } from '../../packages/archive/src/guards.js';
import { unwrap } from './archive-project.js';
import { assistantEntry, jsonl, text, userEntry, writeSourceFile, inProcessRunner } from './transcript.js';

/** The source root of the isolated test home: `$HOME/.claude/projects`. No test reads the real Claude Code folder. */
export function testSourceRoot(): string {
  const root = join(homedir(), NAMES.claudeDir, NAMES.claudeProjectsDir);
  mkdirSync(root, { recursive: true });
  return root;
}

/** The folder that Claude Code uses for sessions that start in `cwd`. */
export function sourceFolderFor(cwd: string): string {
  const folder = join(testSourceRoot(), encodeFolderName(cwd));
  mkdirSync(folder, { recursive: true });
  return folder;
}

/** One user turn and one assistant turn, each with the given `cwd`. `n` keeps the entries of two sessions apart. */
export function turn(cwd: string, n: number, prompt = `question ${n}`, answer = `answer ${n}`) {
  return [
    userEntry(2 * n - 1, prompt, {}, cwd),
    assistantEntry(2 * n, [text(answer)], {}, cwd),
  ];
}

export function writeSession(cwd: string, sessionId: string, entries: readonly (Record<string, unknown> | string)[], folder = sourceFolderFor(cwd)): string {
  return writeSourceFile(folder, `${sessionId}${NAMES.jsonlSuffix}`, jsonl(entries));
}

export function writeSubagent(folder: string, sessionId: string, name: string, entries: readonly (Record<string, unknown> | string)[]): string {
  return writeSourceFile(join(folder, sessionId, NAMES.subagentsDir), name, jsonl(entries));
}

export function linkSession(folder: string, sessionId: string, target: string): void {
  symlinkSync(target, join(folder, `${sessionId}${NAMES.jsonlSuffix}`));
}

export function workerEnv(p: ProjectRef): NodeJS.ProcessEnv {
  return {
    [NAMES.internalEnv]: '1', [NAMES.projectRootEnv]: p.root, [NAMES.claudeProjectDirEnv]: p.root, HOME: homedir(),
  };
}

const noWait = (): Promise<void> => Promise.resolve();

/**
 * Run the worker in this process, with the engine in this thread and no wait between the tail rechecks. A test that
 * passes `makeRunner` gets the runners that the worker makes from it, not the engine in this thread.
 */
export async function runWorker(p: ProjectRef, options: WorkerOptions = {}, env: NodeJS.ProcessEnv = workerEnv(p)) {
  const engine = options.makeRunner === undefined ? { runner: inProcessRunner } : {};
  return runCaptureWorker(env, { ...engine, sleep: noWait, ...options });
}

export async function runWorkerOk(p: ProjectRef, options: WorkerOptions = {}): Promise<WorkerReport> {
  return unwrap(await runWorker(p, options));
}

/**
 * Seed the queue with the same checks and names as `enqueue`. The write is synchronous, so a test can queue items
 * in a plain function. `enqueue` has its own tests for the asynchronous write.
 */
export function queue(
  p: ProjectRef, event: HookEvent, sessionId: SessionId | string, extra: { checkout?: 'p' | `l:${string}` | null; agentId?: string | null; bound?: number; queuedAt?: number } = {},
): Enqueued {
  const plan = unwrap(planEnqueue(p, {
    event, sessionId: sessionId as SessionId, agentId: (extra.agentId ?? null) as never,
    // A null checkout is a value of its own, so `??` would turn it into the default.
    checkout: 'checkout' in extra ? (extra.checkout ?? null) : 'p',
  }, {
    ...(extra.bound === undefined ? {} : { bound: extra.bound }),
    clock: () => extra.queuedAt ?? Date.now(),
  }));
  if (plan.kind === 'overflow') {
    unwrap(raiseOverflow(p));
    return 'overflow';
  }
  unwrap(createPrivate(plan.temp, plan.bytes));
  renameSync(plan.temp, plan.target);
  return 'queued';
}

export function queueNames(p: ProjectRef): string[] {
  return readdirSync(join(p.root, archivePath(NAMES.queueDir))).sort();
}

export function errorCodes(p: ProjectRef): string[] {
  try {
    return readFileSync(join(p.root, archivePath(NAMES.errorLog)), 'utf8').trim().split('\n').filter(Boolean)
      .map(line => (JSON.parse(line) as { code: string }).code);
  } catch {
    return [];
  }
}
