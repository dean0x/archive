import { join } from 'node:path';
import { NAMES, err, ok, parseSessionId, parseSubagentFileName } from '@internal/contract';
import type { ProjectRef, Result, SessionId } from '@internal/contract';
import { isOtherAgent } from '../agents/copies.js';
import { sourceDiffers } from '../parser/source-reader.js';
import type { SessionSource } from '../parser/session.js';
import { listSessionFiles } from '../store/headers.js';
import { sessionPaths } from '../store/paths.js';
import type { SessionPaths } from '../store/paths.js';
import { readSource } from '../store/sources.js';
import type { CaptureVerdict } from './backfill.js';
import { locateSession } from './session-source.js';
import type { LocatedSession } from './session-source.js';
import type { RootCache } from './source-root.js';

/** One run looks at this many known sessions. The cursor keeps the rest for the next run. */
export const CATCHUP_SESSIONS = 500;

export interface KnownSession {
  readonly id: SessionId;
  readonly paths: SessionPaths;
}

/**
 * Every session of Claude Code that has a header, in id order. The header is the first file that a capture writes.
 * A session of another agent has no source of Claude Code, so it takes no place in a run.
 */
export function knownSessions(p: ProjectRef): Result<readonly KnownSession[]> {
  const files = listSessionFiles(p);
  if (!files.ok) return files;
  const known: KnownSession[] = [];
  for (const { year, month, name } of files.value) {
    if (!name.endsWith(NAMES.jsonSuffix) || name.endsWith(NAMES.sourceSuffix)) continue;
    const id = parseSessionId(name.slice(0, -NAMES.jsonSuffix.length));
    if (!id.ok || isOtherAgent(id.value)) continue;
    const paths = sessionPaths(id.value, year, month);
    if (paths.ok) known.push({ id: id.value, paths: paths.value });
  }
  return ok(known.toSorted((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id))));
}

export interface CatchUpContext {
  readonly p: ProjectRef;
  readonly root: string;
  readonly folders: readonly string[];
  /** The HMAC key of `state.json`, as bytes. */
  readonly key: Buffer;
  readonly cache?: RootCache;
  readonly managed?: boolean;
  /** Check a known session before any source read. */
  readonly eligible?: (id: SessionId) => Result<boolean>;
  /** Capture the listed sources of one session. */
  readonly capture: (id: SessionId, sources: readonly SessionSource[]) => Promise<Result<CaptureVerdict>>;
}

export interface CatchUpStep {
  /** The last session that this run looked at. Null if it looked at none. */
  readonly after: SessionId | null;
  /** True once the run has looked at the last known session. */
  readonly complete: boolean;
  readonly examined: number;
  readonly captured: number;
}

/**
 * The sources to read for a session, or undefined if its stored offsets still describe every source: same size, same
 * mtime and same head and tail fingerprints. A stored subagent file that is gone stays in the list, so that the parser
 * drops its offsets.
 */
function sourcesToRead(
  context: CatchUpContext, located: LocatedSession, id: SessionId, known: KnownSession,
): Result<readonly SessionSource[] | undefined> {
  const stored = readSource(context.p, known.paths);
  if (!stored.ok) return stored;
  const sources: SessionSource[] = [located.main, ...located.subagents];
  const files = stored.value?.files ?? {};
  let differs = stored.value === undefined;
  for (const [key, previous] of Object.entries(files)) {
    const live = key === 'main' ? located.main : located.subagents.find(source => source.key === key);
    if (live === undefined) {
      if (!parseSubagentFileName(key).ok) continue;
      sources.push({ key, path: join(context.root, located.folder, id, NAMES.subagentsDir, key) });
      differs = true;
      continue;
    }
    const changed = sourceDiffers(live.path, context.key, previous);
    if (!changed.ok) return changed;
    // Consent can lapse after a batch. The file can still have unread lines at the same size and mtime.
    differs = differs || changed.value || (context.managed === true && previous.offset < previous.size);
  }
  // A source file that the offsets do not name yet has bytes to capture.
  differs = differs || sources.some(source => files[source.key] === undefined);
  return ok(differs ? sources : undefined);
}

/**
 * One bounded run of the catch-up: for each known session after the cursor, compare its stored offsets with its
 * source files, and capture the ones that differ (contract 9.1b). A session whose source cannot be found, or does
 * not belong to this project, is left alone. A failure of the store stops the run.
 */
export async function runCatchUp(
  context: CatchUpContext, after: SessionId | null, limit: number = CATCHUP_SESSIONS,
): Promise<Result<CatchUpStep>> {
  if (!Number.isSafeInteger(limit) || limit < 1) return err('BAD_INPUT');
  const all = knownSessions(context.p);
  if (!all.ok) return all;
  const pending = all.value.filter(session => after === null || session.id > after);
  let examined = 0;
  let captured = 0;
  let last: SessionId | null = after;
  for (const known of pending.slice(0, limit)) {
    examined += 1;
    last = known.id;
    const eligible = context.eligible?.(known.id);
    if (eligible?.ok === false) return eligible;
    if (eligible?.value === false) continue;
    const located = locateSession(context.p, context.root, context.folders, known.id, context.cache);
    if (!located.ok) continue;
    const sources = sourcesToRead(context, located.value, known.id, known);
    // A source that fails its checks, or that cannot be read, is not this run's work.
    if (!sources.ok || sources.value === undefined) continue;
    const verdict = await context.capture(known.id, sources.value);
    if (!verdict.ok) return verdict;
    if (verdict.value === 'captured') captured += 1;
  }
  return ok({ after: last, complete: pending.length <= limit, examined, captured });
}
