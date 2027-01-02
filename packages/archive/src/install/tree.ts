import { dirname, join } from 'node:path';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { inspectPrivate, listPrivateDir, removePrivate, removePrivateDir, statPath } from '../fsx.js';
import { system } from '../system.js';

const OTHERS_WRITE = 0o002;
const STICKY = 0o1000;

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

/**
 * Check a folder in which the tool removes entries by path. A folder that other users can write, with no sticky bit,
 * lets them rename or replace an entry between the walk and the unlink. Such a folder gives `UNTRUSTED_FILE`. A folder
 * that only the group can write is accepted: a default setup gives each user a private group. Every folder inside a
 * walked tree is private (mode 0700), so this check is for the folder that holds the tree.
 */
export function checkRemovalFolder(path: string): Result<void> {
  const stat = statPath(path);
  if (!stat.ok) return stat;
  if (stat.value === undefined) return err('NOT_FOUND');
  if (!stat.value.isDirectory()) return err('UNTRUSTED_FILE');
  const swappable = system.modeBits(stat.value, OTHERS_WRITE) !== 0 && system.modeBits(stat.value, STICKY) === 0;
  return swappable ? err('UNTRUSTED_FILE') : ok(undefined);
}

/**
 * Remove a tree after the whole tree passed the walk. A failed walk, or a holding folder that other users can write,
 * removes nothing. The file `last` goes after every other file, so a stop in the middle leaves it as the proof of the
 * tree.
 */
export function removeTree(root: string, last?: string): Result<void> {
  const holder = checkRemovalFolder(dirname(root));
  if (!holder.ok) return holder;
  const tree = collectTree(root);
  if (!tree.ok) return tree;
  const files = [...tree.value.files.filter(file => file !== last), ...tree.value.files.filter(file => file === last)];
  for (const file of files) {
    const removed = removePrivate(file);
    if (!removed.ok) return removed;
  }
  for (const dir of [...tree.value.dirs].reverse()) {
    const removed = removePrivateDir(dir);
    if (!removed.ok) return removed;
  }
  return ok(undefined);
}
