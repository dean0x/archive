import { join } from 'node:path';
import { err, ok, parseTombstone } from '@internal/contract';
import type { ProjectRef, Result, SessionId, Tombstone } from '@internal/contract';
import { appendPrivate, truncateToLastNewline } from '../fsx.js';
import { guardPath } from '../guards.js';
import { scanJsonl } from './jsonl.js';
import { TOMBSTONES_PATH } from './paths.js';

const MAX_TOMBSTONES = 1_000_000;

/** Read the deletion log in ascending cursor order. A missing log is empty. */
export function readTombstones(p: ProjectRef): Result<readonly Tombstone[]> {
  const tombstones: Tombstone[] = [];
  let last = 0;
  const result = scanJsonl(p, TOMBSTONES_PATH, parseTombstone, tombstone => {
    if (tombstone.n <= last) return err('IO_ERROR');
    if (tombstones.length === MAX_TOMBSTONES) return err('INPUT_TOO_LARGE');
    tombstones.push(tombstone);
    last = tombstone.n;
    return ok(true);
  });
  return result.ok || result.error.code === 'NOT_FOUND' ? ok(tombstones) : result;
}

export interface TombstoneInput {
  readonly sessionId: SessionId;
  readonly reason: Tombstone['reason'];
  /** The `deleted_at` text: an ISO 8601 UTC time. */
  readonly deletedAt: string;
}

/**
 * Append one tombstone and flush it (contract 7.5, step 1). Call it under the main lock. A partial last line of an
 * earlier crash is cut first, so the new line starts clean. The next `n` is one above the last tombstone.
 */
export function appendTombstone(p: ProjectRef, input: TombstoneInput): Result<Tombstone> {
  const guard = guardPath(p, TOMBSTONES_PATH, 'write');
  if (!guard.ok) return guard;
  const existing = readTombstones(p);
  if (!existing.ok) return existing;
  const n = (existing.value.at(-1)?.n ?? 0) + 1;
  if (!Number.isSafeInteger(n)) return err('IO_ERROR');
  const tombstone = parseTombstone({ n, session_id: input.sessionId, deleted_at: input.deletedAt, reason: input.reason });
  if (!tombstone.ok) return tombstone;
  const path = join(p.root, TOMBSTONES_PATH);
  const repaired = truncateToLastNewline(path);
  if (!repaired.ok) return repaired;
  const appended = appendPrivate(path, `${JSON.stringify(tombstone.value)}\n`);
  return appended.ok ? ok(tombstone.value) : appended;
}
