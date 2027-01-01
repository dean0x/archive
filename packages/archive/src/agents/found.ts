import { statPath } from '../fsx.js';
import { sessionPlaces, splitPlace } from './table.js';
import type { AgentRow } from './table.js';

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
