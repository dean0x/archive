import { ok, parseSessionIds } from '@internal/contract';
import type {
  ProjectRef, PromptEntry, ReplacedPair, Result, SeqRange, SessionHeader, SessionId, SideFile,
} from '@internal/contract';
import { recheckProject } from '../project.js';
import { fullSideLists, isOtherAgent, sideFileUpTo, sideOf } from '../store/side-file.js';
import { stableSessions } from '../store/snapshot.js';
import { mayUse, readDecision } from './decision-read.js';
import type { DecisionRead } from './decision-read.js';
import { AGENT_TABLE } from './table.js';

/**
 * Who made a session, how far its prompts are proven, and if it may give notes. This module loads no redaction rules,
 * no lock and no SQLite.
 */

export interface SessionOrigin {
  /** `claude-code`, a source key or an added name. `null`: the agent is not known. */
  readonly agent: string | null;
  /** The trust class: 1 has a proven mark of the person, 2 has none, 3 is not to be trusted. */
  readonly class: 1 | 2 | 3;
  /** `skip`: nothing of this session goes into notes. */
  readonly notes: 'yes' | 'skip';
  /** `null`: the kinds of the events say which are prompts, as for Claude Code. */
  readonly prompts: readonly PromptEntry[] | null;
  readonly imported: readonly SeqRange[];
  readonly undone: readonly SeqRange[];
  readonly estimated: readonly SeqRange[];
  readonly replaced: readonly ReplacedPair[];
}

const NONE: readonly never[] = Object.freeze([]);
const NO_LISTS = { imported: NONE, undone: NONE, estimated: NONE, replaced: NONE };

const CLAUDE_CODE: SessionOrigin = Object.freeze({
  agent: 'claude-code', class: 1, notes: 'yes', prompts: null, ...NO_LISTS,
});

// The side file also holds the choice of the person, so without it nothing may go out.
const NOT_KNOWN: SessionOrigin = Object.freeze({ agent: null, class: 3, notes: 'skip', prompts: NONE, ...NO_LISTS });

/** The class of a session of another agent. Give the side file as it was read, not a cut copy. */
export function classOf(side: SideFile): SessionOrigin['class'] {
  if (side.way !== 'reader' || fullSideLists(side).length > 0) return 3;
  const row = AGENT_TABLE.find(one => one.key === side.agent);
  // Claude Code keeps its own ids, so its key under another id proves nothing.
  return row === undefined || row.key === 'claude-code' ? 3 : row.class;
}

/**
 * The origin of each session of one call. A side file is read only for a session of another agent, and the decision
 * file at most one time, at the first such session. A session of an agent that may not be used gives no notes.
 */
export function originReader(p: ProjectRef): (header: SessionHeader) => SessionOrigin {
  let decision: DecisionRead | undefined;
  return header => {
    if (!isOtherAgent(header.session_id)) return CLAUDE_CODE;
    const side = sideOf(p, header);
    if (side === undefined) return NOT_KNOWN;
    decision ??= readDecision(p);
    const notes = mayUse(decision, side.agent) ? side.notes : 'skip';
    const { prompts, imported, undone, estimated, replaced } = sideFileUpTo(side, header.event_count);
    return { agent: side.agent, class: classOf(side), notes, prompts, imported, undone, estimated, replaced };
  };
}

/** The session ids of a caller, parsed at the boundary, each one time. */
export function askedSessions(input: unknown): Result<ReadonlySet<SessionId>> {
  const ids = parseSessionIds(input);
  return ids.ok ? ok(new Set(ids.value)) : ids;
}

/**
 * The headers of the asked sessions that are published and not deleted, from one read of the headers and the
 * tombstones. The project is checked first, and with no id nothing else is read.
 */
export function askedHeaders(p: ProjectRef, ids: ReadonlySet<SessionId>): Result<readonly SessionHeader[]> {
  if (ids.size === 0) {
    const project = recheckProject(p);
    return project.ok ? ok([]) : project;
  }
  const snapshot = stableSessions(p);
  return snapshot.ok ? ok(snapshot.value.sessions.filter(header => ids.has(header.session_id))) : snapshot;
}

/**
 * The origin of each of 1 to 1,000 sessions. A session with no published header, or with a tombstone, is not in the
 * map.
 */
export function sessionOrigins(p: ProjectRef, input: unknown): Result<ReadonlyMap<SessionId, SessionOrigin>> {
  const ids = askedSessions(input);
  if (!ids.ok) return ids;
  const headers = askedHeaders(p, ids.value);
  if (!headers.ok) return headers;
  const originOf = originReader(p);
  return ok(new Map(headers.value.map(header => [header.session_id, originOf(header)])));
}
