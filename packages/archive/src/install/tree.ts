import { join } from 'node:path';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { inspectPrivate, listPrivateDir, removePrivate, removePrivateDir } from '../fsx.js';

const MAX_ENTRIES = 100_000;
const MAX_DEPTH = 64;

export interface TreeEntries {
  /** Files, in the order that the walk found them. */
  readonly files: readonly string[];
  /** Folders, each before its children. Remove them in reverse. */
  readonly dirs: readonly string[];
}

/**
 * Walk a tree of this tool. Every part is a private file or folder of this user and never a link; any other part gives
 * `UNTRUSTED_FILE` and the caller changes nothing. The walk is bounded by entry count and by depth.
 */
export function collectTree(root: string): Result<TreeEntries> {
  const files: string[] = [];
  const dirs: string[] = [];
  const pending: { readonly path: string; readonly depth: number }[] = [{ path: root, depth: 0 }];
  for (let seen = 0; seen <= MAX_ENTRIES; seen += 1) {
    const next = pending.pop();
    if (next === undefined) return ok({ files, dirs });
    const stat = inspectPrivate(next.path);
    if (!stat.ok) return stat;
    if (stat.value === undefined) return err(next.depth === 0 ? 'NOT_FOUND' : 'CONCURRENT_CHANGE');
    if (!stat.value.isDirectory()) {
      files.push(next.path);
      continue;
    }
    if (next.depth >= MAX_DEPTH) return err('UNTRUSTED_FILE');
    dirs.push(next.path);
    const names = listPrivateDir(next.path, MAX_ENTRIES - seen);
    if (!names.ok) return names.error.code === 'INPUT_TOO_LARGE' ? names : err('UNTRUSTED_FILE');
    for (const name of names.value) pending.push({ path: join(next.path, name), depth: next.depth + 1 });
  }
  return err('INPUT_TOO_LARGE');
}

/** Remove a tree after the whole tree passed the walk. A failed walk removes nothing. */
export function removeTree(root: string): Result<void> {
  const tree = collectTree(root);
  if (!tree.ok) return tree;
  for (const file of tree.value.files) {
    const removed = removePrivate(file);
    if (!removed.ok) return removed;
  }
  for (const dir of [...tree.value.dirs].reverse()) {
    const removed = removePrivateDir(dir);
    if (!removed.ok) return removed;
  }
  return ok(undefined);
}
