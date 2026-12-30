import { NAMES, err, ok, parseJson } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { atomicWrite, readPrivate, removePrivate } from './fsx.js';
import { archivePath, checkWriterFiles, guardPath, storePath } from './guards.js';
import { recheckProject } from './project.js';

/**
 * The two counts that a hook keeps, each in its own file: `hook-misses.json` for the hook events that had no session
 * path and were not stored, and `skipped-starts.json` for the starts of the lesson worker that a hook dropped because
 * it had no time left. A count holds no session data. The hook parent writes it, so this module loads no lock, no
 * database, no index, no redaction and no reader. A count takes no lock, tries one time and does not wait for the
 * disk, so two hooks at the same time can lose one: the number means "at least".
 */

export const MAX_HOOK_MISSES = 1_000_000_000;
/** A count and a time are shorter than this, also with the largest count. */
export const MAX_HOOK_MISS_BYTES = 128;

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

interface Counter {
  /** Read without repair. Undefined: no event is counted. */
  readonly read: (p: ProjectRef) => Result<HookMisses | undefined>;
  /** Count one event. A file that fails its checks is not replaced. */
  readonly count: (p: ProjectRef) => Result<void>;
  /** Remove the count file. A file that fails its checks stays. */
  readonly remove: (p: ProjectRef) => Result<void>;
}

function counterAt(path: string): Counter {
  const read = (p: ProjectRef): Result<HookMisses | undefined> => {
    const safe = guardPath(p, path, 'read');
    if (!safe.ok) return safe;
    const bytes = readPrivate(storePath(p, path), MAX_HOOK_MISS_BYTES);
    if (bytes.ok) return decode(bytes.value);
    return bytes.error.code === 'NOT_FOUND' ? ok(undefined) : bytes;
  };
  return {
    read,
    count: p => {
      const project = recheckProject(p);
      if (!project.ok) return project;
      const writers = checkWriterFiles(p);
      if (!writers.ok) return writers;
      const before = read(p);
      if (!before.ok) return before;
      const count = Math.min((before.value?.count ?? 0) + 1, MAX_HOOK_MISSES);
      const bytes = encode({ count, last: new Date().toISOString() });
      return atomicWrite(storePath(p, path), bytes, undefined, false);
    },
    remove: p => {
      const project = recheckProject(p);
      if (!project.ok) return project;
      const found = read(p);
      if (!found.ok) return found;
      return found.value === undefined ? ok(undefined) : removePrivate(storePath(p, path));
    },
  };
}

export const { read: readHookMisses, count: countHookMiss, remove: removeHookMisses } =
  counterAt(archivePath(NAMES.hookMisses));

export const { read: readSkippedStarts, count: countSkippedStart, remove: removeSkippedStarts } =
  counterAt(archivePath(NAMES.skippedStarts));
