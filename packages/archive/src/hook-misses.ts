import { NAMES, err, ok, parseJson } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { atomicWrite, readPrivate, removePrivate } from './fsx.js';
import { archivePath, checkWriterFiles, guardPath, storePath } from './guards.js';
import { recheckProject } from './project.js';

/**
 * The count of the hook events that had no session path and were not stored, in `hook-misses.json`. It holds no session
 * data. The hook parent writes it, so this module loads no lock, no database, no index, no redaction and no reader. A
 * count takes no lock, tries one time and does not wait for the disk, so two hooks at the same time can lose one: the
 * number means "at least".
 */

export const MAX_HOOK_MISSES = 1_000_000_000;
/** A count and a time are shorter than this, also with the largest count. */
export const MAX_HOOK_MISS_BYTES = 128;

const PATH = archivePath(NAMES.hookMisses);

export interface HookMisses {
  readonly count: number;
  /** The UTC time of the last event. */
  readonly last: string;
}

const encode = ({ count, last }: HookMisses): Buffer => Buffer.from(`${JSON.stringify({ v: 1, count, last })}\n`);

/** Accept only the bytes that the writer makes. */
function decode(bytes: Buffer): Result<HookMisses> {
  const json = parseJson(bytes.toString('utf8'));
  if (!json.ok) return json;
  const { value } = json;
  if (typeof value !== 'object' || value === null || !('count' in value) || !('last' in value)) return err('BAD_INPUT');
  const { count, last } = value;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > MAX_HOOK_MISSES ||
      typeof last !== 'string') return err('BAD_INPUT');
  const at = Date.parse(last);
  if (Number.isNaN(at) || new Date(at).toISOString() !== last) return err('BAD_INPUT');
  const misses = { count, last };
  return encode(misses).equals(bytes) ? ok(misses) : err('BAD_INPUT');
}

/** Read without repair. Undefined: no event is counted. */
export function readHookMisses(p: ProjectRef): Result<HookMisses | undefined> {
  const safe = guardPath(p, PATH, 'read');
  if (!safe.ok) return safe;
  const bytes = readPrivate(storePath(p, PATH), MAX_HOOK_MISS_BYTES);
  if (bytes.ok) return decode(bytes.value);
  return bytes.error.code === 'NOT_FOUND' ? ok(undefined) : bytes;
}

/** Count one event. A file that fails its checks is not replaced. */
export function countHookMiss(p: ProjectRef): Result<void> {
  const project = recheckProject(p);
  if (!project.ok) return project;
  const writers = checkWriterFiles(p);
  if (!writers.ok) return writers;
  const before = readHookMisses(p);
  if (!before.ok) return before;
  const count = Math.min((before.value?.count ?? 0) + 1, MAX_HOOK_MISSES);
  return atomicWrite(storePath(p, PATH), encode({ count, last: new Date().toISOString() }), undefined, false);
}

/** Remove the count file. A file that fails its checks stays. */
export function removeHookMisses(p: ProjectRef): Result<void> {
  const project = recheckProject(p);
  if (!project.ok) return project;
  const found = readHookMisses(p);
  if (!found.ok) return found;
  return found.value === undefined ? ok(undefined) : removePrivate(storePath(p, PATH));
}
