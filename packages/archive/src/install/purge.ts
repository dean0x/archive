import { randomBytes } from 'node:crypto';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { removePrivate, syncDirectory } from '../fsx.js';
import { checkCommonDirFile } from '../guards.js';
import { recheckProject } from '../project.js';
import { collectTree, removeTree } from './tree.js';

/**
 * Remove the data folder of this project, after every participant has purged its own data. The caller holds the
 * install lock, `maint.db` and the main lock. The whole tree must pass the guards first: a link, a foreign owner or a
 * wrong mode refuses the purge and nothing is deleted. Then the folder moves away in one rename, so `project.json` stops
 * resolving at once and a holder that waited stops by the lock identity check (contract 2.5). A crash after that point
 * leaves a temp folder that the next `init` removes, and never a data folder without its `project.json`.
 */
export function purgeData(p: ProjectRef): Result<void> {
  const location = recheckProject(p);
  if (!location.ok) return location;
  const data = join(p.root, NAMES.dataDir);
  const tree = collectTree(data);
  if (!tree.ok) return tree;
  const gone = join(p.root, `${NAMES.dataTempPrefix}${randomBytes(6).toString('hex')}`);
  try {
    renameSync(data, gone);
  } catch {
    return err('IO_ERROR');
  }
  const synced = syncDirectory(p.root);
  if (!synced.ok) return synced;
  const removed = removeTree(gone);
  if (!removed.ok) return removed;
  if (location.value.commonDir === null) return ok(undefined);
  // The anchor belongs to the project that is gone. A later `init` writes a new one.
  const guard = checkCommonDirFile(location.value, NAMES.anchor);
  return guard.ok ? removePrivate(join(location.value.commonDir, NAMES.anchor)) : guard;
}
