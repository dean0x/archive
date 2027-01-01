import type { ProjectRef } from '@internal/contract';
import { readCache } from '../agents/cache-read.js';
import type { AgentsCache } from '../agents/cache-read.js';
import { agentSessionCounts } from '../agents/counts.js';
import { readDecision } from '../agents/decision-read.js';
import { agentFound } from '../agents/found.js';
import type { AgentFound } from '../agents/found.js';
import { homeOf } from '../agents/served.js';
import { AGENT_TABLE } from '../agents/table.js';
import type { AgentRow, AgentTable } from '../agents/table.js';
import { isManagedOnDisk } from '../project.js';
import { readHeld } from '../store/held.js';
import type { EntryReport } from './agent-entries.js';
import { placeLines, usedInProject } from './agent-places.js';
import { isInstalled } from './install.js';
import { agentHere, otherAgentHere } from './join-agents.js';
import { isListed, readMachineFile } from './machine-file.js';

/**
 * What `doctor` says about the sessions of other agents in a stand-alone project: a field of the report and the lines
 * about them. It writes nothing and opens no settings file. The only program that it starts is Git, for an active agent
 * that keeps files in each project. No text of a session and no full path gets into either: a line about such a file
 * names its folder only below the project folder or a work folder. A hook process never loads this module.
 */

const MAX_HELD_IDS = 10;

/** The counts of the last scan that the report gives for an active agent. */
const COUNTS = [
  'waiting', 'folderGone', 'noAnswer', 'overLimit', 'tooLarge', 'unknownRows', 'stored', 'startedElsewhere',
] as const;

type Counts = Readonly<Record<(typeof COUNTS)[number], number | null>>;

export interface OtherAgent extends Partial<Counts> {
  readonly agent: AgentRow['key'];
  readonly found: AgentFound;
  /** `not-read`: this version does not read the agent. */
  readonly state: 'active' | 'off' | 'not-read';
  readonly class: AgentRow['class'];
  /** The version of the agent that passed the checks, or `null`. */
  readonly proof: string | null;
  /** For an active agent: one word for each of its entries. */
  readonly entry?: EntryReport['words'][string];
  /** For an active agent that keeps files in each project: how many of them are not read. */
  readonly refused?: number;
}

export interface OtherAgentsField {
  /** The end of the last full scan, or `null`, also when nothing of another agent is here. */
  readonly lastRead: string | null;
  /** The sessions of this project that are held back: at most 10 ids, and the full count. */
  readonly held: { readonly ids: readonly string[]; readonly count: number };
  readonly agents: readonly OtherAgent[];
}

export interface OtherAgentsInput {
  readonly env: NodeJS.ProcessEnv;
  readonly table?: AgentTable;
  /** The words of the entries, from the one pass that asks each program. */
  readonly words: EntryReport['words'];
}

export interface OtherAgentsReport {
  readonly field: OtherAgentsField;
  readonly notes: readonly string[];
}

const heldIds = (cache: AgentsCache | undefined, letIn: ReadonlySet<string>): readonly string[] =>
  [...(cache?.sessions.values() ?? [])]
    .flatMap(entry => (entry.kind === 'ours' && entry.state === 'held' && !letIn.has(entry.id) ? [entry.id] : []));

function heldLines(ids: readonly string[]): readonly string[] {
  const lines = ids.slice(0, MAX_HELD_IDS).map(id =>
    `A session is like a forgotten one, so it is not stored. To store it, run: archive add --held ${id}`);
  return ids.length > MAX_HELD_IDS ? [...lines, `and ${ids.length - MAX_HELD_IDS} more`] : lines;
}

function olderLine({ state, waiting }: OtherAgent, product: string): readonly string[] {
  if (state !== 'active' || waiting === undefined || waiting === null || waiting === 0) return [];
  const [sessions, are, them] = waiting === 1 ? ['session', 'is', 'it'] : ['sessions', 'are', 'them'];
  return [`${waiting} older ${product} ${sessions} ${are} not in the archive. To add ${them}, run: archive init`];
}

function elsewhereLine({ state, startedElsewhere }: OtherAgent, product: string): readonly string[] {
  if (state !== 'active' || startedElsewhere === undefined || startedElsewhere === null || startedElsewhere === 0) return [];
  const [sessions, are] = startedElsewhere === 1 ? ['session', 'is'] : ['sessions', 'are'];
  return [`${startedElsewhere} ${product} ${sessions} began in another folder and ${are} not stored.`];
}

function searchLine({ state }: OtherAgent, { product, noSearch }: AgentTable[number]): readonly string[] {
  if (state !== 'active' || noSearch === undefined) return [];
  return [`${product} has no search of the archive, because ${noSearch}. ` +
    'In the project folder, run: archive recall search <words>'];
}

/** Is the project on the list of this machine? A machine file that can not be read or trusted has its own line. */
function isOffTheList(p: ProjectRef, env: NodeJS.ProcessEnv): boolean {
  const home = homeOf(env);
  if (home === undefined || !isInstalled(p)) return false;
  const machine = readMachineFile(home);
  if (!machine.ok || machine.value.state === 'unsafe') return false;
  return machine.value.state !== 'valid' || !isListed(machine.value.file, p);
}

/** `undefined` for a managed project, and when the mode can not be known: nothing is said and nothing is read. */
export function otherAgents(p: ProjectRef, input: OtherAgentsInput): OtherAgentsReport | undefined {
  const { env, table = AGENT_TABLE, words } = input;
  const managed = isManagedOnDisk(p);
  if (!managed.ok || managed.value) return undefined;

  const decision = readDecision(p);
  const off: readonly string[] = decision.state === 'valid' ? decision.decision.off : [];
  const counted = agentSessionCounts(p);
  const cache = readCache(p);
  const held = readHeld(p);
  const ids = heldIds(cache.ok ? cache.value : undefined, held.ok ? held.value.letIn : new Set());

  const home = homeOf(env);
  const isHere = (row: AgentTable[number]): boolean => home !== undefined && agentHere(row, env, home);
  // With no other agent on the machine, no session or entry of one and no file of one in a work folder, an active agent
  // gets the same lines as one that is not read. A scan that found no session of an agent keeps counts of zero for it.
  const others = table.filter(row => row.key !== 'claude-code');
  const hasSession = (row: AgentTable[number]): boolean =>
    counted.ok && Object.values(counted.value[row.key] ?? {}).some(count => count > 0);
  const shown = (home !== undefined && otherAgentHere(table, env, home)) || others.some(row => row.active
    && (hasSession(row) || Object.values(words[row.key] ?? {}).some(word => word !== 'none') ||
      (!off.includes(row.key) && usedInProject(row, p))));
  const placesOf = home === undefined ? undefined : placeLines(p, env, home);
  const rows = others.map(row => {
    const state: OtherAgent['state'] = off.includes(row.key) ? 'off' : row.active ? 'active' : 'not-read';
    const counts = counted.ok ? counted.value[row.key] : undefined;
    const places = state === 'active' && shown ? placesOf?.(row) : undefined;
    const of: OtherAgent = {
      agent: row.key, found: agentFound(row, env), state, class: row.class, proof: row.proof ?? null,
      ...(state === 'active' && shown ? {
        entry: words[row.key] ?? {},
        // Counts with no value for a name have none of its sessions. No counts give null.
        ...Object.fromEntries(COUNTS.map(name => [name, counts === undefined ? null : counts[name] ?? 0])) as Counts,
      } : {}),
      ...(places?.refused === undefined ? {} : { refused: places.refused }),
    };
    return { row, of, placeNotes: places?.notes ?? [] };
  });

  const notes = [
    ...rows.flatMap(({ row, of }) => olderLine(of, row.product)),
    ...rows.flatMap(({ row, of }) => elsewhereLine(of, row.product)),
    ...rows.flatMap(({ placeNotes }) => placeNotes),
    ...rows.flatMap(({ row, of }) => (isHere(row) ? searchLine(of, row) : [])),
    ...heldLines(ids),
    ...(held.ok ? []
      : ['held.jsonl has a line that can not be read, so no new session of another agent is stored.']),
    ...(decision.state === 'damaged'
      ? ['agents.json can not be read, so the archive stores no session of another agent.'] : []),
    ...(decision.state !== 'damaged' && rows.some(({ row, of }) => of.state === 'active' && isHere(row)) && isOffTheList(p, env)
      ? ['This project is not on the list of this machine, so the other agents do not get its history. Run archive init.']
      : []),
  ];
  return {
    field: {
      lastRead: shown && cache.ok ? cache.value.stamp : null,
      held: { ids: ids.slice(0, MAX_HELD_IDS), count: ids.length },
      agents: rows.map(({ of }) => of),
    },
    notes,
  };
}
