import { join } from 'node:path';
import { NAMES, ok, parseJson, parseWorkerPid } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { createPrivate, inspectPrivate, pidAlive, readPrivate, removePrivate, touchPrivate } from '../fsx.js';
import { archivePath, guardPath } from '../guards.js';

/** A pid file that nobody touched for this long counts as not alive (contract 9.1b). */
export const PID_STALE_MS = 60_000;
const PID_MAX_BYTES = 256;
const PID_PATH = archivePath(NAMES.workerPid);

export type PidState = 'alive' | 'stale' | 'absent';

export interface PidOptions {
  readonly clock?: () => number;
  /** The process check. A test passes a fake. */
  readonly alive?: (pid: number) => Result<boolean>;
}

function pidFile(p: ProjectRef, mode: 'read' | 'write'): Result<string> {
  const guard = guardPath(p, PID_PATH, mode);
  return guard.ok ? ok(join(p.root, PID_PATH)) : guard;
}

/**
 * The `worker.pid` hint. A file whose process is dead, or whose mtime is older than 60 s, is stale. A file that
 * does not parse follows its mtime: a worker may still be writing it. The hint saves a spawn and is not a lock.
 */
export function workerPidState(p: ProjectRef, options: PidOptions = {}): Result<PidState> {
  const path = pidFile(p, 'read');
  if (!path.ok) return path;
  const stat = inspectPrivate(path.value, 'file');
  if (!stat.ok) return stat;
  if (stat.value === undefined) return ok('absent');
  const age = (options.clock ?? Date.now)() - Number(stat.value.mtimeMs);
  if (age > PID_STALE_MS) return ok('stale');
  const bytes = readPrivate(path.value, PID_MAX_BYTES);
  if (!bytes.ok) return bytes.error.code === 'NOT_FOUND' ? ok('absent') : bytes;
  const json = parseJson(bytes.value.toString('utf8'));
  const parsed = json.ok ? parseWorkerPid(json.value) : json;
  if (!parsed.ok) return ok('alive');
  const running = (options.alive ?? (pid => pidAlive(pid)))(parsed.value.pid);
  if (!running.ok) return running;
  return ok(running.value ? 'alive' : 'stale');
}

/** Create the pid file exclusively. A file that exists gives `CONCURRENT_CHANGE`. */
export function createWorkerPid(p: ProjectRef, options: PidOptions = {}): Result<void> {
  const path = pidFile(p, 'write');
  if (!path.ok) return path;
  const started = new Date((options.clock ?? Date.now)()).toISOString();
  return createPrivate(path.value, `${JSON.stringify({ pid: process.pid, started_at: started })}\n`);
}

/**
 * Take the pid file for this worker. A stale file is removed once, then the create runs once more.
 * `busy` means that another worker is alive.
 */
export function acquireWorkerPid(p: ProjectRef, options: PidOptions = {}): Result<'acquired' | 'busy'> {
  const first = createWorkerPid(p, options);
  if (first.ok) return ok('acquired');
  if (first.error.code !== 'CONCURRENT_CHANGE') return first;
  const state = workerPidState(p, options);
  if (!state.ok) return state;
  if (state.value === 'alive') return ok('busy');
  const path = pidFile(p, 'write');
  if (!path.ok) return path;
  const removed = removePrivate(path.value);
  if (!removed.ok) return removed;
  const second = createWorkerPid(p, options);
  if (second.ok) return ok('acquired');
  return second.error.code === 'CONCURRENT_CHANGE' ? ok('busy') : second;
}

/** The live worker does this at each batch, so the file stays younger than 60 s. */
export function touchWorkerPid(p: ProjectRef, options: PidOptions = {}): Result<void> {
  const path = pidFile(p, 'write');
  return path.ok ? touchPrivate(path.value, new Date((options.clock ?? Date.now)())) : path;
}

/** Remove the pid file if it names this process. A file of another worker stays. */
export function releaseWorkerPid(p: ProjectRef): Result<void> {
  const path = pidFile(p, 'write');
  if (!path.ok) return path;
  const bytes = readPrivate(path.value, PID_MAX_BYTES);
  if (!bytes.ok) return bytes.error.code === 'NOT_FOUND' ? ok(undefined) : bytes;
  const json = parseJson(bytes.value.toString('utf8'));
  const parsed = json.ok ? parseWorkerPid(json.value) : json;
  return parsed.ok && parsed.value.pid === process.pid ? removePrivate(path.value) : ok(undefined);
}
