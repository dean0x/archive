import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { forgetSessions } from './forget.js';
import type { ForgetReport } from './forget.js';
import { replaceIndex } from './index/generation.js';
import { rerunRedaction as rerun, sourceLocator } from './redact/rerun.js';
import type { RerunOptions, RerunReport } from './redact/rerun.js';

export type { ForgetReport, RerunReport };

export interface ReindexReport {
  /** The index generation that the rebuild published. */
  readonly generation: number;
}

/** The variables that the source lookup reads. The caller passes its whole environment, and nothing else is used. */
const ENV_KEYS = [NAMES.claudeConfigDirEnv, 'HOME'] as const;

/** Parse an environment at the boundary: an object whose two relevant values are strings or absent. */
function parseEnv(input: unknown): Result<NodeJS.ProcessEnv> {
  try {
    if (typeof input !== 'object' || input === null) return err('BAD_INPUT');
    const env: NodeJS.ProcessEnv = {};
    for (const key of ENV_KEYS) {
      const value: unknown = Reflect.get(input, key);
      if (value !== undefined && typeof value !== 'string') return err('BAD_INPUT');
      if (value !== undefined) env[key] = value;
    }
    return ok(env);
  } catch {
    return err('BAD_INPUT');
  }
}

/** `forget` of a list of sessions (contract 7.5). */
export function forget(p: ProjectRef, sessionIds: unknown): Result<ForgetReport> {
  return forgetSessions(p, sessionIds);
}

/** `reindex` (contract 7.4): a new index generation from the record. The cursor and every record stay. */
export function reindex(p: ProjectRef): Result<ReindexReport> {
  return replaceIndex(p);
}

/** `redact --rerun` (contract 7.3). The sources are the Claude Code folder that `env` names. */
export async function rerunRedaction(
  p: ProjectRef, env: unknown, options: Pick<RerunOptions, 'makeRunner'> = {},
): Promise<Result<RerunReport>> {
  const parsed = parseEnv(env);
  return parsed.ok ? rerun(p, { ...options, sources: sourceLocator(p, parsed.value) }) : parsed;
}

export { matchSessions } from './match.js';
export type { MatchReport } from './match.js';
