import { isUtf8 } from 'node:buffer';
import { err, ok, parseDecisionFile, parseJson } from '@internal/contract';
import type { AgentDecision, DecisionFile, ProjectRef, Result } from '@internal/contract';
import { readPrivate } from '../fsx.js';
import { guardPath, storePath } from '../guards.js';
import { isManagedOnDisk } from '../project.js';
import { AGENTS_PATH } from '../store/paths.js';

/**
 * The read of the decision file `agents.json`, with the one form that the file can have. A hook parent loads this
 * module, so it takes no lock and writes nothing. `decision.ts` writes the file.
 */

const MAX_BYTES = 64 * 1024;

export type DecisionRead =
  | { readonly state: 'managed' | 'absent' | 'damaged' }
  | { readonly state: 'valid'; readonly decision: DecisionFile };

/** The bytes of the file, or `null` when there is no file. */
export function readDecisionBytes(p: ProjectRef): Result<Buffer | null> {
  const safe = guardPath(p, AGENTS_PATH, 'read');
  if (!safe.ok) return safe;
  const bytes = readPrivate(storePath(p, AGENTS_PATH), MAX_BYTES);
  return !bytes.ok && bytes.error.code === 'NOT_FOUND' ? ok(null) : bytes;
}

/** The entry of an agent as text. A scan keeps it, so that a later reader sees whether the entry changed. */
export const coverText = (entry: AgentDecision | undefined): string => JSON.stringify(entry) ?? '';

export function decodeDecision(bytes: Buffer): Result<DecisionFile> {
  if (!isUtf8(bytes)) return err('UNTRUSTED_FILE');
  const json = parseJson(bytes.toString('utf8'));
  const file = json.ok ? parseDecisionFile(json.value) : json;
  return file.ok ? file : err('UNTRUSTED_FILE');
}

export function readDecision(p: ProjectRef): DecisionRead {
  const managed = isManagedOnDisk(p);
  if (!managed.ok) return { state: 'damaged' };
  if (managed.value) return { state: 'managed' };
  const bytes = readDecisionBytes(p);
  if (!bytes.ok) return { state: 'damaged' };
  if (bytes.value === null) return { state: 'absent' };
  const file = decodeDecision(bytes.value);
  return file.ok ? { state: 'valid', decision: file.value } : { state: 'damaged' };
}

/** May this agent be used? Not in a managed project, not with a damaged file, and not when `off` names the agent. */
export function mayUse(read: DecisionRead, agent: string): boolean {
  return read.state === 'absent' || (read.state === 'valid' && !read.decision.off.includes(agent));
}
