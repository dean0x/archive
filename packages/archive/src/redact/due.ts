import { isOtherAgent, ok } from '@internal/contract';
import type { ProjectRef, Result, SessionHeader, SideFile } from '@internal/contract';
import { toolTableOf } from '../agents/tools.js';
import { pathsForHeader } from '../store/paths.js';
import type { SessionPaths } from '../store/paths.js';
import { readSideFile } from '../store/side-file.js';

/**
 * Which sessions a rerun does. `redact --rerun` and `doctor` ask it here, so this module loads no redaction runner.
 */

/** The side file of a session of another agent. A missing, damaged or later file gives nothing: no known agent. */
export function sideOfSession(p: ProjectRef, paths: SessionPaths): Result<SideFile | undefined> {
  const record = readSideFile(p, paths);
  return record.ok ? ok(record.value.state === 'known' ? record.value.side : undefined) : record;
}

/**
 * The present version of the tool table of a session of another agent whose side file holds another one, or nothing.
 * A session with no side file holds no version.
 */
function staleTools(p: ProjectRef, header: SessionHeader): Result<string | undefined> {
  if (!isOtherAgent(header.session_id)) return ok(undefined);
  const paths = pathsForHeader(header);
  if (!paths.ok) return paths;
  const side = sideOfSession(p, paths.value);
  if (!side.ok || side.value === undefined) return side.ok ? ok(undefined) : side;
  const { version } = toolTableOf(side.value.agent);
  return ok(side.value.tools === version ? undefined : version);
}

/** A session that the pass rewrites. */
export interface Due {
  readonly header: SessionHeader;
  /** The tool table version to store at the end, or nothing. */
  readonly tools: string | undefined;
}

/** A session whose floor is below the version of the rule set, or whose tool table is not the present one. */
export function dueSessions(p: ProjectRef, live: readonly SessionHeader[], version: number): Result<readonly Due[]> {
  const due: Due[] = [];
  for (const header of live) {
    const tools = staleTools(p, header);
    if (!tools.ok) return tools;
    if (header.redaction_floor < version || tools.value !== undefined) due.push({ header, tools: tools.value });
  }
  return ok(due.toSorted(({ header: a }, { header: b }) =>
    a.started_at.localeCompare(b.started_at) || a.session_id.localeCompare(b.session_id)));
}
