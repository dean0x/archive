import { dirname, join } from 'node:path';
import { NAMES } from '@internal/contract';
import type { ErrorCode, ProjectRef, QueueItem, Result } from '@internal/contract';
import { inspectPrivate, syncDirectory, syncPrivate } from '../fsx.js';
import type { PathKind } from '../fsx.js';
import { archivePath, guardPath, storePath } from '../guards.js';

const QUEUE = archivePath(NAMES.queueDir);
const MARKS = archivePath(NAMES.marksDir);

export type HookPathSync = (p: ProjectRef, path: string, kind: PathKind) => Result<void>;

const flush: HookPathSync = (p, path, kind) =>
  (kind === 'file' ? syncPrivate : syncDirectory)(storePath(p, path));

/** Track the versions that this worker has tried. A log replacement has a new inode. */
export function hookFileSync(p: ProjectRef, log: (code: ErrorCode) => void, sync: HookPathSync = flush) {
  const tried = new Map<string, string>();
  const items = new Set<string>();
  function path(relative: string, kind: PathKind): boolean {
    if (!guardPath(p, relative, 'read').ok) return false;
    const stat = inspectPrivate(storePath(p, relative), kind);
    if (!stat.ok || stat.value === undefined) return false;
    const version = `${stat.value.dev}:${stat.value.ino}:${stat.value.mtimeNs}:${stat.value.size}`;
    if (tried.get(relative) === version) return false;
    tried.set(relative, version);
    const result = sync(p, relative, kind);
    if (!result.ok) log(result.error.code);
    return true;
  }
  return {
    seen: (name: string) => items.has(name),
    item(name: string, item: QueueItem): void {
      if (items.has(name)) return;
      items.add(name);
      path(join(QUEUE, name), 'file');
      path(join(MARKS, item.session_id), 'file');
    },
    directories(): void {
      const queue = path(QUEUE, 'directory');
      const marks = path(MARKS, 'directory');
      if (queue || marks) path(dirname(QUEUE), 'directory');
    },
    logs(): void {
      for (const name of [NAMES.archiveDir, NAMES.curationDir]) {
        const folder = join(NAMES.dataDir, name);
        if (path(join(folder, NAMES.errorLog), 'file')) path(folder, 'directory');
      }
    },
  };
}
