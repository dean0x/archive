import { err, ok } from '@internal/contract';
import type { ErrorCode, ProjectRef, Result } from '@internal/contract';
import { readCache } from '../agents/cache.js';
import { canScan, scanAgents } from '../agents/scan.js';
import type { ScanOptions, ScanReport } from '../agents/scan.js';
import { SCAN_INTERVAL_MS, clearWake, raiseWake, scanDueIn, wakeRaised } from '../agents/wake.js';
import { logError } from '../errlog.js';
import { recheckProject } from '../project.js';
import { touchWorkerPid } from './pid.js';
import type { PidOptions } from './pid.js';
import type { ExtraWake } from './spawn.js';

/**
 * The part of a worker round for the sessions of other agents. It runs after the captures of Claude Code. A failure
 * here is logged and never stops them.
 */

const WAIT_STEP_MS = 250;
/** A bound of the steps of one wait: the sleeps of a whole interval, and captures in between. */
const WAIT_STEPS = 4 * (SCAN_INTERVAL_MS / WAIT_STEP_MS);

export interface AgentRounds {
  /** The last full scan has more to do. The next round goes on with it. */
  more: boolean;
  /** A scan or the flag failed. This worker tries no other one. */
  failed: boolean;
  /** One extra wake shared by this worker and its successors. */
  extraWake: ExtraWake;
  /** The new events of the scans. */
  added: number;
}

export const newAgentRounds = (extraWake: ExtraWake): AgentRounds => ({ more: false, failed: false, extraWake, added: 0 });

export interface AgentHost {
  readonly p: ProjectRef;
  /** A managed project is never scanned. */
  readonly managed: boolean;
  readonly scan: ScanOptions;
  readonly sleep: (ms: number) => Promise<void>;
  readonly pid?: PidOptions;
  /** The queue or a scan of Claude Code has work. */
  readonly claudeWork: () => boolean;
  /** A scan of Claude Code has a next page. */
  readonly claudeScanDue: () => boolean;
  readonly captureClaude: () => Promise<Result<void>>;
}

const scannable = (host: AgentHost): boolean => !host.managed && canScan(host.p, host.scan);

function fail(host: AgentHost, state: AgentRounds, code: ErrorCode): void {
  // A failed log never stops the worker.
  logError(host.p, { code });
  state.failed = true;
  state.more = false;
}

function flagRaised(host: AgentHost, state: AgentRounds): boolean {
  const raised = wakeRaised(host.p);
  if (!raised.ok) fail(host, state, raised.error.code);
  return raised.ok && raised.value;
}

/** False if the flag could not be removed. */
function dropFlag(host: AgentHost, state: AgentRounds): boolean {
  const cleared = clearWake(host.p);
  if (!cleared.ok) fail(host, state, cleared.error.code);
  return cleared.ok;
}

/** One scan. `undefined` after a failure that is logged. Only `NOT_ACTIVE` is an error of the worker. */
async function scanOnce(host: AgentHost, state: AgentRounds, knownOnly: boolean): Promise<Result<ScanReport | undefined>> {
  let report: Result<ScanReport>;
  try {
    report = await scanAgents(host.p, { ...host.scan, knownOnly });
  } catch {
    report = err('INTERNAL');
  }
  if (report.ok) {
    state.added += report.value.added;
    return report;
  }
  if (report.error.code === 'NOT_ACTIVE') return report;
  fail(host, state, report.error.code);
  return ok(undefined);
}

/** The time until a full scan is due, by the stamp of the cache. `undefined` if the cache can not be read. */
function dueIn(host: AgentHost, state: AgentRounds): number | undefined {
  const cache = readCache(host.p);
  if (!cache.ok) {
    fail(host, state, cache.error.code);
    return undefined;
  }
  return scanDueIn(cache.value.stamp, (host.scan.now ?? Date.now)());
}

/**
 * Wait until a full scan is due. No lock is held. At each step the worker shows that it is alive, and a capture of
 * Claude Code goes first. False if the bound of the steps came first.
 */
async function waitFor(host: AgentHost, due: number): Promise<Result<boolean>> {
  const now = host.scan.now ?? Date.now;
  const end = now() + due;
  for (let step = 0; step < WAIT_STEPS; step += 1) {
    const left = end - now();
    if (left <= 0) return recheckProject(host.p).ok ? ok(true) : err('NOT_ACTIVE');
    touchWorkerPid(host.p, host.pid);
    if (host.claudeWork()) {
      const captured = await host.captureClaude();
      if (!captured.ok) return captured;
    }
    // The next page of a scan of Claude Code does not wait. An item that failed is tried again after a step.
    if (!host.claudeScanDue()) await host.sleep(Math.min(WAIT_STEP_MS, left));
  }
  return ok(false);
}

/**
 * With the wake flag, the known sessions that changed are read at once. Then the worker waits for the next full scan.
 * False if no full scan follows in this round.
 */
async function beforeFullScan(host: AgentHost, state: AgentRounds, raised: boolean): Promise<Result<boolean>> {
  if (raised) {
    const looked = await scanOnce(host, state, true);
    if (!looked.ok) return looked;
    if (state.failed) return ok(false);
  }
  const due = dueIn(host, state);
  if (due === undefined) return ok(false);
  if (due === 0) return ok(true);
  return raised ? waitFor(host, due) : ok(false);
}

/** A wait and its full scan, or the next part of a full scan that has more. */
export async function runAgentRound(host: AgentHost, state: AgentRounds): Promise<Result<void>> {
  if (state.failed) return ok(undefined);
  const raised = flagRaised(host, state);
  if (!scannable(host)) {
    state.more = false;
    if (raised) dropFlag(host, state);
    return ok(undefined);
  }
  if (!state.more) {
    const goOn = await beforeFullScan(host, state, raised);
    if (!goOn.ok) return goOn;
    if (!goOn.value) return ok(undefined);
  }
  // The flag goes directly before the scan, so a flag that is raised during the scan stays.
  if (!dropFlag(host, state)) return ok(undefined);
  const scanned = await scanOnce(host, state, false);
  if (!scanned.ok) return scanned;
  // With no progress, a next round would do the same.
  state.more = scanned.value !== undefined && scanned.value.more && scanned.value.progress;
  if (scanned.value?.outcome === 'ran') {
    if (scanned.value.nextWake && state.extraWake === 'free') state.extraWake = 'owed';
    if (!scanned.value.more && state.extraWake === 'owed') {
      state.extraWake = 'used';
      const raisedAgain = raiseWake(host.p);
      if (!raisedAgain.ok) fail(host, state, raisedAgain.error.code);
    }
  }
  return ok(undefined);
}

/** True if a next round has work here. */
export function agentWork(host: AgentHost, state: AgentRounds): boolean {
  return !state.failed && (flagRaised(host, state) || state.more);
}

/** True if a next worker has work here. More to read and a flag count only if a scan can follow them. */
export function needsNextWorker(host: AgentHost, state: AgentRounds): boolean {
  if (state.failed) return false;
  return (state.more || flagRaised(host, state)) && scannable(host);
}
