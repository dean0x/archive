import { ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { recheckProject } from '../project.js';
import { readCache, readMarks } from './cache-read.js';
import type { KeptCounts } from './cache-read.js';
import { coverText, readDecision } from './decision-read.js';

/**
 * What the last scan counted for the sessions of other agents, for a command that reports it. It takes no lock and
 * loads no redaction rules.
 */

export type AgentSessionCounts = Omit<KeptCounts, 'cover'> & { readonly startedElsewhere?: number };

/**
 * The counts of each agent that the decision file names and does not turn off. It is empty for a managed project, and
 * with no valid decision file or no cache. `waiting` counts only while the entry of the agent is the one of the scan,
 * so `init` ends it at once.
 */
export function agentSessionCounts(p: ProjectRef): Result<Readonly<Record<string, AgentSessionCounts>>> {
  const active = recheckProject(p);
  if (!active.ok) return active;
  // The managed check comes first in it, so a managed project opens neither file.
  const decision = readDecision(p);
  if (decision.state !== 'valid') return ok({});
  const cache = readCache(p);
  if (!cache.ok) return cache;
  const { agents, off } = decision.decision;
  const marks = readMarks(p);
  return ok(Object.fromEntries(Object.entries(cache.value.counts ?? {}).flatMap(([agent, { cover, ...counts }]) => {
    if (off.includes(agent) || !Object.hasOwn(agents, agent)) return [];
    const waiting = coverText(agents[agent]) === cover ? counts.waiting : 0;
    const elsewhere = marks.ok ? marks.value.startedElsewhere[agent] : undefined;
    return [[agent, { ...counts, waiting, ...(elsewhere === undefined ? {} : { startedElsewhere: elsewhere }) }]];
  })));
}
