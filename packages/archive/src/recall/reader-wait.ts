import type { ProjectRef } from '@internal/contract';
import { readCache } from '../agents/cache.js';
import { coveredAgent, readDecision } from '../agents/decision.js';
import { AGENT_TABLE } from '../agents/table.js';
import type { AgentTable } from '../agents/table.js';
import { waitForScan, wakeRaised } from '../agents/wake.js';
import { workerPidState } from '../capture/pid.js';

export interface ReaderWaitChoice {
  readonly table?: AgentTable;
  /** The clock and the sleep of the wait. */
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** True if a scan of this project reads the sessions of at least one agent. */
function readsAgents(p: ProjectRef, table: AgentTable): boolean {
  const decision = readDecision(p);
  return decision.state === 'valid' && table.some(row => coveredAgent(decision.decision, row) !== undefined);
}

/** True if new text is on its way: a worker is asked to look, or one is at work. */
function readerDue(p: ProjectRef): boolean {
  const raised = wakeRaised(p);
  if (raised.ok && raised.value) return true;
  const worker = workerPidState(p);
  return worker.ok && worker.value === 'alive';
}

async function waited(p: ProjectRef, { table = AGENT_TABLE, ...clock }: ReaderWaitChoice): Promise<number> {
  if (!readsAgents(p, table) || !readerDue(p)) return 0;
  const before = readCache(p);
  if (!before.ok) return 0;
  const wait = await waitForScan(p, { lastScan: before.value.stamp, ...clock });
  if (!wait.ok || wait.value === 'fresh') return 0;
  const after = readCache(p);
  return after.ok ? after.value.unread ?? 0 : 0;
}

/**
 * Give a reader of the sessions of other agents a short time, if one has work, and then say how many sessions still
 * wait to be read. It raises no flag and starts no worker. It is 0 when there was no wait, and after any failure.
 */
export async function waitForReader(p: ProjectRef, choice: ReaderWaitChoice): Promise<number> {
  try {
    return await waited(p, choice);
  } catch {
    // A search must not fail because of its wait.
    return 0;
  }
}
