import { NAMES, err, ok, parseSessionId } from '@internal/contract';
import type { SessionId } from '@internal/contract';
import { curationErr } from './errors.js';
import type { ShellResult } from './errors.js';

/** One forget names at most this many sessions. Each one costs one tombstone check at completion. */
export const MAX_FORGET_SESSIONS = 200;
/** The store holds at most this many pending rows, so a loop of failed forgets cannot grow it. */
export const MAX_PENDING_ROWS = 2_000;
/** The longest regex source that the match worker accepts. */
export const MAX_MATCH_SOURCE_CHARS = 1_024;
/** The longest time budget of one match run: the 300-second worker limit. */
export const MAX_MATCH_MS = 300_000;

export interface DeletionEntry {
  readonly session_id: string;
  readonly reason: 'forget' | 'retention';
}

export interface DeletionPlan {
  /** Forgotten sessions that no pending token owns. The tombstone alone proves the deletion. */
  readonly forget: readonly SessionId[];
  /** Expired sessions: their sources are marked gone and nothing is removed. */
  readonly retention: readonly SessionId[];
}

export interface MatchRequest {
  readonly source: string;
  /** The flags that make the test stateless: `g` and `y` are dropped. */
  readonly flags: string;
  readonly budgetMs: number;
}

/** Parse the session list of one forget. The result is sorted and has no repeat. */
export function parseForgetSessions(input: unknown): ShellResult<readonly SessionId[]> {
  if (!Array.isArray(input) || input.length === 0) return err('BAD_INPUT');
  const values: readonly unknown[] = input;
  if (values.length > MAX_FORGET_SESSIONS) return curationErr('CURATION_LIMIT');
  const sessions = new Set<SessionId>();
  for (const value of values) {
    const parsed = parseSessionId(value);
    if (!parsed.ok) return err('BAD_INPUT');
    sessions.add(parsed.value);
  }
  return ok([...sessions].sort());
}

/**
 * Split one page of archive deletions. A session that a pending token owns is left to that token:
 * it needs the successful outcome. A forget tombstone beats a retention tombstone of the same session.
 */
export function planDeletions(
  deletions: readonly DeletionEntry[], pending: ReadonlySet<string>,
): ShellResult<DeletionPlan> {
  const forget = new Set<SessionId>();
  const retention = new Set<SessionId>();
  for (const { session_id: id, reason } of deletions) {
    const parsed = parseSessionId(id);
    if (!parsed.ok || (reason !== 'forget' && reason !== 'retention')) return err('IO_ERROR');
    if (pending.has(parsed.value)) continue;
    (reason === 'forget' ? forget : retention).add(parsed.value);
  }
  for (const id of forget) retention.delete(id);
  return ok({ forget: [...forget].sort(), retention: [...retention].sort() });
}

/** The folder that holds a skill: the one of Claude Code, or the one that other agents read. */
export type SkillBase = typeof NAMES.claudeDir | typeof NAMES.agentsDir;

/** The stored form of the slug of a skill. */
export const STORED_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/u;

/** The path of a promoted skill, relative to the project root. The slug comes from the promotion record. */
export function skillPathOf(base: SkillBase, slug: string | undefined): string {
  return slug === undefined ? '' : `${base}/${NAMES.skillsDir}/${slug}/SKILL.md`;
}

/** The slug of a kept path that has the form of `skillPathOf` for Claude Code, else `undefined`. */
export function slugOfSkillPath(path: string): string | undefined {
  const slug = path.split('/')[2];
  return slug !== undefined && STORED_SLUG.test(slug) && skillPathOf(NAMES.claudeDir, slug) === path ? slug : undefined;
}

export function sourceIdsText(sessions: readonly string[]): string {
  return [...new Set(sessions)].sort().join(',');
}

/** Check the regex and the time budget of a match run. A bad value means an incomplete run. */
export function parseMatchRequest(regex: unknown, budgetMs: unknown): ShellResult<MatchRequest> {
  if (!(regex instanceof RegExp) || regex.source.length === 0 || regex.source.length > MAX_MATCH_SOURCE_CHARS) {
    return err('BAD_INPUT');
  }
  if (typeof budgetMs !== 'number' || !Number.isFinite(budgetMs) || budgetMs <= 0) return err('BAD_INPUT');
  return ok({
    source: regex.source,
    flags: [...regex.flags].filter(flag => flag !== 'g' && flag !== 'y').join(''),
    budgetMs: Math.min(budgetMs, MAX_MATCH_MS),
  });
}
