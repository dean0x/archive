import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { listSourceDir } from '../fsx.js';
import { gitTracked } from '../git.js';
import type { ProjectLocation } from '../guards.js';

const MAX_ROOT_ENTRIES = 100_000;
// The folders that `init` and a purge build carry this tail. Nothing else under the temp prefix is ours.
const TEMP_TAIL = /^[0-9a-f]{12}$/;

/** A new temp path beside the store. */
export function newTempPath(parent: string): string {
  return join(parent, `${NAMES.dataTempPrefix}${randomBytes(6).toString('hex')}`);
}

/** List candidate temp names. The name does not prove ownership. */
export function listTempFolders(parent: string): Result<readonly string[]> {
  const names = listSourceDir(parent, MAX_ROOT_ENTRIES);
  if (!names.ok) return names;
  const prefix = NAMES.dataTempPrefix;
  return ok(names.value.filter(name => name.startsWith(prefix) && TEMP_TAIL.test(name.slice(prefix.length))).toSorted());
}

/** A folder in which Git tracks a path is not a leftover of this tool. A Git failure refuses too, so nothing is removed. */
export function checkUntracked(location: ProjectLocation, name: string, parent = location.root): Result<void> {
  if (location.commonDir === null || parent === location.commonDir) return ok(undefined);
  const tracked = gitTracked(location.root, name);
  if (!tracked.ok) return tracked;
  return tracked.value ? err('TRACKED_FILES') : ok(undefined);
}
