import { within } from '@internal/contract';
import type { ProjectRef, SessionHeader, SessionId, SideFile } from '@internal/contract';
import { isMessage, sideFileUpTo, sideOf } from '../store/side-file.js';
import type { RecallEntry } from './render.js';

/** How the rows of a session of another agent show. */

/** The name of the last field when the side file says nothing. */
const UNKNOWN_AGENT = 'unknown';
/** The part of its own session id that names a session that is a subagent as a whole. */
const SUB_CHARS = 8;

export interface ShownRow {
  readonly entry: RecallEntry;
  /** A newer row holds what this row said. A search leaves it out. */
  readonly replaced: boolean;
}

export type RowView = (entry: RecallEntry) => ShownRow;

/** A row of Claude Code shows as it is stored. */
export const asStored: RowView = entry => ({ entry, replaced: false });

/** The facts that count: the entries of the side file up to the events that the header counts. */
export function factsOf(p: ProjectRef, header: SessionHeader): SideFile | undefined {
  const side = sideOf(p, header);
  return side === undefined ? undefined : sideFileUpTo(side, header.event_count);
}

/** Each seq of each prompt that shows as a prompt when it is stored as `system`. */
function promptSeqs(side: SideFile): ReadonlySet<number> {
  return new Set(side.prompts
    .filter(([first, , mark]) => isMessage(mark, within(side.imported, first)))
    .flatMap(([first, pieces]) => Array.from({ length: pieces }, (_, i) => first + i)));
}

/** With no facts the agent of the session is not known, and no row has a mark. */
export function agentRows(id: SessionId, side: SideFile | undefined): RowView {
  const prompts = side === undefined ? new Set<number>() : promptSeqs(side);
  const replaced = new Set(side?.replaced.map(([old]) => old) ?? []);
  const whole = side !== undefined && side.parent !== null ? id.slice(0, SUB_CHARS) : undefined;
  return entry => {
    const sub = whole ?? (entry.agent.startsWith('sub:') ? entry.agent.slice(4) : undefined);
    const gone = replaced.has(entry.seq);
    const marks = [
      ...(within(side?.undone ?? [], entry.seq) ? ['undone' as const] : []),
      ...(gone ? ['replaced' as const] : []),
    ];
    return {
      replaced: gone,
      entry: {
        ...entry,
        kind: entry.kind === 'system' && prompts.has(entry.seq) ? 'prompt' : entry.kind,
        agent: side?.agent ?? UNKNOWN_AGENT,
        ...(sub === undefined ? {} : { subagent: `sub:${sub}` }),
        marks,
      },
    };
  };
}
