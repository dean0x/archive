import { DECISION_LIST_MAX, err, ok, parseDecisionFile } from '@internal/contract';
import type { AgentDecision, DecisionFile, ProjectRef, Result } from '@internal/contract';
import { startRights } from '../capture/spawn.js';
import type { StartReason } from '../capture/spawn.js';
import { CAPTURE_HOLD_MS } from '../deadline.js';
import { atomicWrite } from '../fsx.js';
import { guardPath, storePath } from '../guards.js';
import { withLock } from '../lock.js';
import { isManagedOnDisk } from '../project.js';
import { AGENTS_PATH } from '../store/paths.js';
import { decodeDecision, readDecision, readDecisionBytes } from './decision-read.js';
import { AGENT_TABLE } from './table.js';
import type { AgentRow, AgentTable } from './table.js';

export { readDecision };
export type { DecisionRead } from './decision-read.js';

/**
 * The decision file `agents.json` of a project store: from which moment the sessions of each agent join. Only `init`
 * and the first worker of a version write it. A managed project has no such file and never reads one. A file that
 * does not parse, also one with a field that this version does not know, is left as it is.
 */

const LOCK_WAIT_MS = 2_000;
const MOMENT = /^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
const EMPTY: DecisionFile = Object.freeze({ v: 1, agents: Object.freeze({}), off: Object.freeze([]) });

export interface SessionStart {
  readonly agent: string;
  /** An ISO 8601 time with `Z` or an offset, or `null` when the session has none. */
  readonly start: string | null;
  /** The start time is a guess, for example from the time of a file. */
  readonly estimated: boolean;
  /** The parent session, or the origin of an import. A parent with no proven start time is `unknown`. */
  readonly parent: 'none' | 'unknown' | { readonly start: string };
}

export type DecisionWrite = 'written' | 'unchanged' | 'managed' | 'no-right';

export interface DecisionWriteOptions {
  readonly table?: AgentTable;
  readonly clock?: () => number;
  /** Runs under the lock, after the read and before the write. */
  readonly onStep?: (step: 'read') => void;
  /** Asked under the lock, directly before the write. False writes nothing. */
  readonly allowed?: () => boolean;
}

/** The entry to store for an active agent, or `undefined` when its present entry stays. */
type Cover = (present: AgentDecision | undefined, now: string) => AgentDecision | undefined;

/** The moment of a time text, else `NaN`, which is after no moment. A day that does not exist is no moment. */
function moment(time: string): number {
  const wall = MOMENT.exec(time)?.[1];
  if (wall === undefined) return Number.NaN;
  const day = Date.parse(`${wall}Z`);
  return Number.isFinite(day) && new Date(day).toISOString().startsWith(wall) ? Date.parse(time) : Number.NaN;
}

/**
 * The entry that covers an agent whose sessions a scan reads: the agent is active, the file names it and does not turn
 * it off. Claude Code has its own capture.
 */
export function coveredAgent(decision: DecisionFile, row: AgentRow): AgentDecision | undefined {
  if (!row.active || row.key === 'claude-code' || decision.off.includes(row.key)) return undefined;
  return Object.hasOwn(decision.agents, row.key) ? decision.agents[row.key] : undefined;
}

/** Does a session join, or does it wait for `init`? */
export function decide(decision: DecisionFile, session: SessionStart): 'join' | 'wait' {
  const covered = Object.hasOwn(decision.agents, session.agent) ? decision.agents[session.agent] : undefined;
  if (covered === undefined || decision.off.includes(session.agent)) return 'wait';
  if (covered.scope === 'all') return 'join';
  const since = moment(covered.since);
  const startsAfter = (time: string): boolean => moment(time) > since;
  if (session.start === null || session.estimated || !startsAfter(session.start)) return 'wait';
  if (session.parent === 'none') return 'join';
  return session.parent !== 'unknown' && startsAfter(session.parent.start) ? 'join' : 'wait';
}

const sameBytes = (a: Buffer | null, b: Buffer | null): boolean => a === null || b === null ? a === b : a.equals(b);

/** Call with the main lock held. It keeps `off` and each source key that no active row has. */
function writeUnderLock(p: ProjectRef, options: DecisionWriteOptions, cover: Cover): Result<DecisionWrite> {
  const managed = isManagedOnDisk(p);
  if (!managed.ok) return managed;
  if (managed.value) return ok('managed');
  const before = readDecisionBytes(p);
  if (!before.ok) return before;
  const file = before.value === null ? ok(EMPTY) : decodeDecision(before.value);
  if (!file.ok) return file;
  const { agents } = file.value;
  const now = new Date((options.clock ?? Date.now)()).toISOString();
  const changes = (options.table ?? AGENT_TABLE).filter(row => row.active).flatMap(row => {
    const next = cover(Object.hasOwn(agents, row.key) ? agents[row.key] : undefined, now);
    return next === undefined ? [] : [[row.key, next] as const];
  });
  if (changes.length === 0) return ok('unchanged');
  const covered = { ...agents, ...Object.fromEntries(changes) };
  if (Object.keys(covered).length > DECISION_LIST_MAX) return err('INPUT_TOO_LARGE');
  const next = parseDecisionFile({ ...file.value, agents: covered });
  if (!next.ok) return next;
  options.onStep?.('read');
  // The person edits this file with no lock. A change after the read above must not be lost.
  const again = readDecisionBytes(p);
  if (!again.ok) return again;
  if (!sameBytes(before.value, again.value)) return err('CONCURRENT_CHANGE');
  const safe = guardPath(p, AGENTS_PATH, 'write');
  if (!safe.ok) return safe;
  if (options.allowed?.() === false) return ok('no-right');
  const saved = atomicWrite(storePath(p, AGENTS_PATH), `${JSON.stringify(next.value)}\n`);
  return saved.ok ? ok('written') : saved;
}

function write(p: ProjectRef, options: DecisionWriteOptions, cover: Cover): Result<DecisionWrite> {
  return withLock(p, LOCK_WAIT_MS, CAPTURE_HOLD_MS, () => writeUnderLock(p, options, cover));
}

/**
 * The write of the first worker of a version: each active agent that the file does not name gets this moment, so
 * only its new sessions join. An agent that is there does not change. A reason with no right writes nothing.
 */
export function coverNewAgents(p: ProjectRef, reason: StartReason, options: DecisionWriteOptions = {}): Result<DecisionWrite> {
  if (!startRights(reason).writesDecision) return ok('no-right');
  // Each worker calls this. A file that names each active agent needs no lock and no write.
  const present = readDecision(p);
  if (present.state === 'valid' && (options.table ?? AGENT_TABLE)
    .every(row => !row.active || Object.hasOwn(present.decision.agents, row.key))) return ok('unchanged');
  return write(p, options, (entry, now) => entry === undefined ? { since: now, scope: 'from-update' } : undefined);
}

/** The write of `init`: all sessions of each active agent join. A present moment stays. */
export function coverAllAgents(p: ProjectRef, options: DecisionWriteOptions = {}): Result<DecisionWrite> {
  return write(p, options, (present, now) => present?.scope === 'all' ? undefined : { since: present?.since ?? now, scope: 'all' });
}
