import type { loadLifecycle } from '@internal/archive';
import { CLI_COMMAND_NAME } from '@internal/contract';

/**
 * The lines of `init` about the other agents of this machine: at most one for each fact, with no question and no path.
 */

type Lifecycle = Extract<Awaited<ReturnType<typeof loadLifecycle>>, { ok: true }>['value'];
export type Joined = NonNullable<ReturnType<Lifecycle['joinAgents']>>;
type EntryState = Joined['entries'][number]['state'];

/** After these states the agent has our entry. */
const HAS_ENTRY: ReadonlySet<EntryState> = new Set(['added', 'adopted', 'repaired', 'kept']);
/** After these states the person has to look. */
const NEEDS_PERSON: ReadonlySet<EntryState> = new Set(['no-way', 'not-ours', 'no-place', 'failed', 'later']);

/** Does another agent have our MCP entry, so that recall works there? */
export const hasMcpEntry = (joined: Joined): boolean =>
  joined.entries.some(entry => entry.kind === 'mcp' && HAS_ENTRY.has(entry.state));

export function foundLines({ found }: Joined): readonly string[] {
  return found.length === 0 ? [] : [`${found.length === 1 ? 'Agent' : 'Agents'} found: ${found.join(', ')}.`];
}

/** Only with an agent found, and only when its sessions are covered now. */
export function olderLines({ found, decision, waiting }: Joined): readonly string[] {
  if (found.length === 0 || decision === undefined) return [];
  if (waiting === null) return decision === 'written' ? ['Older sessions of these agents are added in the background.'] : [];
  if (waiting === 0) return [];
  const [sessions, are] = waiting === 1 ? ['session', 'is'] : ['sessions', 'are'];
  return [`Older ${sessions} of other agents that ${are} added in the background: ${waiting}.`];
}

export function problemLines({ entries, failed }: Joined): readonly string[] {
  // An entry that is held back brings its own line, so the general line does not count it.
  const notes = entries.flatMap(entry => entry.note ?? []);
  const ask = entries.some(entry => NEEDS_PERSON.has(entry.state))
    ? [`Run ${CLI_COMMAND_NAME} doctor to see which agent has no entry yet.`] : [];
  if (failed === undefined) return [...notes, ...ask];
  const notYet = 'The other agents are not set up yet:';
  return [...notes, ...ask, failed === 'taken'
    ? `${notYet} another project on the list of this machine has the same place.`
    : `${notYet} ${failed}. Run ${CLI_COMMAND_NAME} init again.`];
}
