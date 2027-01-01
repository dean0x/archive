import { join } from 'node:path';
import { NAMES, err, indexName, ok, parseSessionId } from '@internal/contract';
import type { Result, SessionHeader } from '@internal/contract';
import { stagingName } from '../fsx.js';
import { archivePath } from '../guards.js';

export const SESSIONS_PATH = archivePath(NAMES.sessionsDir);
export const STATE_PATH = archivePath(NAMES.state);
export const TOMBSTONES_PATH = archivePath(NAMES.tombstones);
export const FEEDBACK_PATH = archivePath(NAMES.feedback);
export const CONFIG_PATH = archivePath(NAMES.config);
export const HELD_PATH = archivePath(NAMES.heldFile);
export const AGENTS_PATH = archivePath(NAMES.agentsFile);
export const AGENTS_CACHE_PATH = archivePath(NAMES.agentsCache);
export const AGENTS_MARKS_PATH = archivePath(NAMES.agentsMarks);
export const WAKE_PATH = archivePath(NAMES.wakeFlag);

export interface SessionPaths {
  readonly dir: string;
  readonly header: string;
  readonly events: string;
  readonly source: string;
  /** The side file of a session of another agent. A Claude Code session has none. */
  readonly side: string;
}

export function sessionYearPath(year: number): Result<string> {
  if (!Number.isInteger(year) || year < 0 || year > 9999) return err('BAD_INPUT');
  return ok(join(SESSIONS_PATH, String(year).padStart(4, '0')));
}

export function sessionMonthPath(year: number, month: number): Result<string> {
  if (!Number.isInteger(month) || month < 1 || month > 12) return err('BAD_INPUT');
  const dir = sessionYearPath(year);
  return dir.ok ? ok(join(dir.value, String(month).padStart(2, '0'))) : dir;
}

export function sessionPaths(id: unknown, year: number, month: number): Result<SessionPaths> {
  const session = parseSessionId(id);
  if (!session.ok) return session;
  const dir = sessionMonthPath(year, month);
  if (!dir.ok) return dir;
  return ok({
    dir: dir.value,
    header: join(dir.value, `${session.value}${NAMES.jsonSuffix}`),
    events: join(dir.value, `${session.value}${NAMES.jsonlSuffix}`),
    source: join(dir.value, `${session.value}${NAMES.sourceSuffix}`),
    side: join(dir.value, `${session.value}${NAMES.agentSuffix}`),
  });
}

/** The contract header parser checks that started_at is a UTC timestamp. */
export function pathsForHeader(header: Pick<SessionHeader, 'session_id' | 'started_at'>): Result<SessionPaths> {
  const { session_id, started_at } = header;
  return sessionPaths(session_id, Number(started_at.slice(0, 4)), Number(started_at.slice(5, 7)));
}

export function indexPath(generation: number): Result<string> {
  const name = indexName(generation);
  return name.ok ? ok(archivePath(name.value)) : name;
}

export function indexStagingPath(generation: number): Result<string> {
  const index = indexName(generation);
  if (!index.ok) return index;
  const stage = stagingName(index.value.slice(0, -NAMES.databaseSuffix.length));
  return stage.ok ? ok(archivePath(stage.value)) : stage;
}
