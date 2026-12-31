import type { ErrorCode, ProjectRef } from '@internal/contract';
import { agentSessionCounts } from '../agents/counts.js';
import { coverAllAgents } from '../agents/decision.js';
import type { DecisionWrite } from '../agents/decision.js';
import { readDecision } from '../agents/decision-read.js';
import { homeOf } from '../agents/served.js';
import { AGENT_TABLE, hasOtherAgent, sessionPlaces, splitPlace } from '../agents/table.js';
import type { AgentRow, AgentTable } from '../agents/table.js';
import { statPath } from '../fsx.js';
import { isManagedOnDisk } from '../project.js';
import { MADE, hasEntryFolder, setUpEntries } from './agent-entries.js';
import type { EntryOutcome } from './agent-entries.js';
import type { HookCommandSource } from './hook-command.js';
import { listProject } from './machine-file.js';

/**
 * The last step of `init`: the other agents of this machine join the project. It returns data only, and no step of it
 * fails `init`. A hook process never loads this module.
 */

export type AgentFound = 'found' | 'not-found' | 'unknown';

/**
 * Is the agent on this machine? It looks only if a folder or file is there: the part of each place before its first
 * `*`. It reads no content and lists no folder. A bad variable or a place that is not known gives `unknown`.
 */
export function agentFound(row: AgentRow, env: NodeJS.ProcessEnv): AgentFound {
  const places = sessionPlaces(row, env);
  if (!places.ok || places.value === null) return 'unknown';
  let found: AgentFound = 'not-found';
  for (const place of places.value) {
    const there = statPath(splitPlace(place).folder);
    if (!there.ok) found = 'unknown';
    else if (there.value !== undefined) return 'found';
  }
  return found;
}

/** Are the sessions of this agent here, or the folder that gets our entry? A place that can not be checked counts. */
export const agentHere = (row: AgentRow, env: NodeJS.ProcessEnv, home: string): boolean =>
  agentFound(row, env) !== 'not-found' || hasEntryFolder(row.key, env, home);

/**
 * Is an active agent other than Claude Code on this machine? Without one, nothing of the other agents is written outside
 * the project, and no line speaks of them.
 */
export const otherAgentHere = (table: AgentTable, env: NodeJS.ProcessEnv, home: string): boolean =>
  table.some(row => row.active && row.key !== 'claude-code' && agentHere(row, env, home));

export interface JoinOptions {
  /** The environment that finds the programs and holds HOME and the variables of the agents. */
  readonly env: NodeJS.ProcessEnv;
  /** The node binary and the cli entry that our entries name. */
  readonly source: HookCommandSource;
  readonly table?: AgentTable;
}

export interface Joined {
  /** The products of the other agents that are on this machine and are not off in the project. */
  readonly found: readonly string[];
  /** The older sessions of other agents that waited before this run. `null`: the last scan left no count. */
  readonly waiting: number | null;
  /** What the step of the decision file gave. Absent: it did not run, or it failed. */
  readonly decision?: DecisionWrite;
  readonly entries: readonly EntryOutcome[];
  /** The first step that failed: its code, or `taken` for a place that another listed project has. */
  readonly failed?: ErrorCode | 'taken';
  /** The run changed the decision file, the machine list or an entry. */
  readonly changed: boolean;
}

/** The sum of the waiting sessions of the last scan. A count that can not be read is no count. */
function waitingSessions(p: ProjectRef): number | null {
  const counts = agentSessionCounts(p);
  const all = counts.ok ? Object.values(counts.value) : [];
  return all.length === 0 ? null : all.reduce((sum, one) => sum + one.waiting, 0);
}

function found(p: ProjectRef, table: AgentTable, env: NodeJS.ProcessEnv): readonly string[] {
  const decision = readDecision(p);
  // With a file that can not be read, the off list is not known.
  if (decision.state === 'damaged') return [];
  const off = decision.state === 'valid' ? decision.decision.off : [];
  return table.filter(row => row.active && row.key !== 'claude-code' && !off.includes(row.key) &&
    agentFound(row, env) === 'found').map(row => row.product);
}

/**
 * All sessions of each active agent join, the project goes on the list of this machine, and the entries are added. A
 * step that fails stops the steps after it, and a new run does them. A second run changes nothing. `undefined`: there
 * is nothing to say. No other agent is active, the project is managed, there is no HOME, or no other agent is on this
 * machine. In the last case the project records the yes, so a later agent is covered, and nothing else is written.
 */
export function joinAgents(p: ProjectRef, options: JoinOptions): Joined | undefined {
  const { env, source, table = AGENT_TABLE } = options;
  const home = homeOf(env);
  if (!hasOtherAgent(table) || home === undefined) return undefined;
  const managed = isManagedOnDisk(p);
  if (managed.ok && managed.value) return undefined;
  const here = otherAgentHere(table, env, home);

  // Before the next write: a count ends when the entry of its agent changes.
  const waiting = here ? waitingSessions(p) : null;
  const report = (over: Partial<Joined>): Joined =>
    ({ found: found(p, table, env), waiting, entries: [], changed: false, ...over });
  if (!managed.ok) return here ? report({ failed: managed.error.code }) : undefined;

  const covered = coverAllAgents(p, { table });
  if (!here) return undefined;
  if (!covered.ok) return report({ failed: covered.error.code });
  const decision = covered.value;
  const decided = decision === 'written';

  // The machine list is the last file that gives the project to other agents.
  const listed = listProject(p, home);
  if (!listed.ok) return report({ decision, failed: listed.error.code, changed: decided });
  if (listed.value === 'taken') return report({ decision, failed: 'taken', changed: decided });
  const joined = decided || listed.value === 'written';

  const entries = setUpEntries(p, { env, source, table, noWait: true, putBack: true });
  if (!entries.ok) return report({ decision, failed: entries.error.code, changed: joined });
  const made = entries.value.some(entry => MADE.has(entry.state));
  return report({ decision, entries: entries.value, changed: joined || made });
}
