import { err, ok, parseTombstone } from '@internal/contract';
import type { ProjectRef, Result, Tombstone } from '@internal/contract';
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
