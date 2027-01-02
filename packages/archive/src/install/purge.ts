import { renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectId, ProjectRef, Result } from '@internal/contract';
import { inspectPrivate, removePrivate, statPath, syncDirectory } from '../fsx.js';
import { checkCommonDirFile, guardPath, readAnchorId, readProjectFile, storePath } from '../guards.js';
import type { ProjectLocation } from '../guards.js';
import { recheckProject, resolveInstallProject } from '../project.js';
import { system, whileBusy } from '../system.js';
import { installLockPath } from './install-lock.js';
import { checkUntracked, listTempFolders, newTempPath } from './temp-folders.js';
import { checkRemovalFolder, collectTree, removeTree } from './tree.js';

/** The steps of a purge, in order. A test seam reports each one after it is done. */
export type PurgePoint = 'renamed' | 'synced' | 'removed' | 'anchor-removed';

/** A worker or a search that still has a file of the store open ends in this time. */
const PURGE_WAIT_MS = 5_000;

/** True if the purge has to close both locks before the folder can move. */
export const purgeNeedsClosedLocks = (): boolean => !system.movesOpenFolders;

export interface PurgeOptions {
  /** A test seam, injected only. */
  readonly reached?: (point: PurgePoint) => void;
}

/** What a purge that stopped halfway leaves behind, found with no change to any file. */
export interface PurgeLeftover {
  readonly root: string;
  /** Folders under the root that have the temp name of this tool. */
  readonly folders: number;
  /** The git anchor is still there while no data folder exists. */
  readonly anchor: boolean;
  /** Another user can write the project folder or the git folder, so a purge refuses. */
  readonly removalRefused: boolean;
}

/** A purge removes by path. It refuses where another user could replace a part of the path (see `checkRemovalFolder`). */
export function checkRemovalFolders(location: ProjectLocation): Result<void> {
  const root = checkRemovalFolder(location.root);
  if (!root.ok) return root;
  return location.commonDir === null ? ok(undefined) : checkRemovalFolder(location.commonDir);
}

/**
 * Ask whether `purgeData` would accept the project folder and the git folder. It changes no file. `uninstall --purge`
 * asks this under the install lock before any participant removes data, so a refusal changes nothing. `purgeData`
 * checks again, because the folders can change between the two calls.
 */
export function checkPurgeAllowed(p: ProjectRef): Result<void> {
  const location = recheckProject(p);
  return location.ok ? checkRemovalFolders(location.value) : location;
}

/** The anchor belongs to the project that is gone. A later `init` writes a new one. */
function removeAnchor(location: ProjectLocation): Result<void> {
  if (location.commonDir === null) return ok(undefined);
  const guard = checkCommonDirFile(location, NAMES.anchor);
  return guard.ok ? removePrivate(join(location.commonDir, NAMES.anchor)) : guard;
}

/**
 * Remove the data folder of this project, after every participant has purged its own data. The caller holds the
 * install lock, `maint.db` and the main lock. The whole tree must pass the guards first, and the project folder must
 * not let other users replace entries: a link, a foreign owner, a wrong mode or a project folder that other users can write refuses the
 * purge and nothing is deleted. Then the folder moves away in one rename, so `project.json` stops resolving at once
 * and a holder that waited stops by the lock identity check (contract 2.5). A stop after that point leaves the temp
 * folder, and maybe the anchor. `finishPurge` ends the work and `uninstall --purge` runs it; the file `project.json`
 * is the last file of the tree to go, so that proof stays until the data is gone.
 */
export function purgeData(p: ProjectRef, options: PurgeOptions = {}): Result<void> {
  const reached = options.reached ?? (() => undefined);
  const location = recheckProject(p);
  if (!location.ok) return location;
  const safe = checkRemovalFolders(location.value);
  if (!safe.ok) return safe;
  const data = storePath(p, NAMES.dataDir);
  const tree = collectTree(data);
  if (!tree.ok) return tree;
  const parent = dirname(data);
  const gone = newTempPath(parent);
  try {
    whileBusy(() => renameSync(data, gone), system.movesOpenFolders ? 0 : PURGE_WAIT_MS);
  } catch {
    return err(system.movesOpenFolders ? 'IO_ERROR' : 'LOCK_BUSY');
  }
  reached('renamed');
  const synced = syncDirectory(parent);
  if (!synced.ok) return synced;
  reached('synced');
  const removed = removeTree(gone, join(gone, NAMES.project));
  if (!removed.ok) return removed;
  reached('removed');
  const anchor = removeAnchor(location.value);
  if (!anchor.ok) return anchor;
  reached('anchor-removed');
  return ok(undefined);
}

/**
 * Remove one temp folder if this tool wrote it. The proof is a valid `project.json` in the folder whose id matches the
 * anchor (no anchor, no match needed), or a tree with no file at all. A name that fits the shape is never proof. A
 * folder that is not ours stays and gives `false`. A folder that is ours but fails a check gives its code and stays.
 */
function finishFolder(location: ProjectLocation, parent: string, name: string, anchor: ProjectId | null): Result<boolean> {
  const folder = join(parent, name);
  const own = inspectPrivate(folder, 'directory');
  if (!own.ok || own.value === undefined) return ok(false);
  const tree = collectTree(folder);
  const id = readProjectFile(join(folder, NAMES.project));
  if (id.ok) {
    if (anchor !== null && id.value !== anchor) return ok(false);
  } else if (!tree.ok || tree.value.files.length > 0) {
    return ok(false);
  }
  const untracked = checkUntracked(location, name, parent);
  if (!untracked.ok) return untracked;
  if (!tree.ok) return tree;
  const removed = removeTree(folder, join(folder, NAMES.project));
  return removed.ok ? ok(true) : removed;
}

function storeAbsent(location: ProjectLocation): Result<boolean> {
  const safe = guardPath(location, NAMES.dataDir, 'read');
  if (!safe.ok) return safe;
  const data = statPath(storePath(location, NAMES.dataDir));
  return data.ok ? ok(data.value === undefined) : data;
}

/** Find the old install lock and prove that the selected store does not exist. */
export function findMissingInstall(cwd: string): Result<ProjectLocation | undefined> {
  const located = resolveInstallProject(cwd);
  if (!located.ok) return located;
  const location = located.value;
  const absent = storeAbsent(location);
  if (!absent.ok) return absent;
  if (!absent.value) return ok(undefined);
  const anchor = readAnchorId(location);
  if (!anchor.ok) return anchor;
  const path = installLockPath(location.root);
  if (!path.ok) return path;
  const lock = inspectPrivate(path.value, 'file');
  if (!lock.ok) return lock;
  return ok(lock.value === undefined ? undefined : location);
}

function recoveryParents(location: ProjectLocation): Result<readonly string[]> {
  const legacy = statPath(storePath({ root: location.root }, NAMES.dataDir));
  if (!legacy.ok) return legacy;
  const parents = location.commonDir === null ? [] : [location.commonDir];
  if (legacy.value === undefined) parents.push(location.root);
  return ok(parents);
}

/**
 * Finish a purge that stopped after its rename. The caller holds the install lock. With no data folder, it removes each
 * temp folder that this tool wrote and then the git anchor, which belongs to the project that is gone. It gives `true`
 * when it removed something and `false` when nothing was left. A project folder that other users can write gives
 * `UNTRUSTED_FILE` and nothing is removed.
 */
export function finishPurge(root: string): Result<boolean> {
  const located = resolveInstallProject(root);
  if (!located.ok) return located;
  const location = located.value;
  if (location.root !== root) return err('CONCURRENT_CHANGE');
  const absent = storeAbsent(location);
  if (!absent.ok) return absent;
  if (!absent.value) return ok(false);
  const safe = checkRemovalFolders(location);
  if (!safe.ok) return safe;
  const anchor = readAnchorId(location);
  if (!anchor.ok) return anchor;
  const parents = recoveryParents(location);
  if (!parents.ok) return parents;
  let finished = false;
  for (const parent of parents.value) {
    const names = listTempFolders(parent);
    if (!names.ok) return names;
    for (const name of names.value) {
      const done = finishFolder(location, parent, name, anchor.value);
      if (!done.ok) return done;
      finished = finished || done.value;
    }
  }
  if (anchor.value === null) return ok(finished);
  const removed = removeAnchor(location);
  return removed.ok ? ok(true) : removed;
}

/** Look for what a purge that stopped halfway leaves. It changes no file and takes no lock, so `finishPurge` decides again. */
export function findPurgeLeftover(cwd: string): Result<PurgeLeftover> {
  const located = resolveInstallProject(cwd);
  if (!located.ok) return located;
  const location = located.value;
  const removalRefused = !checkRemovalFolders(location).ok;
  const absent = storeAbsent(location);
  if (!absent.ok) return absent;
  if (!absent.value) return ok({ root: location.root, folders: 0, anchor: false, removalRefused });
  const parents = recoveryParents(location);
  if (!parents.ok) return parents;
  let folders = 0;
  for (const parent of parents.value) {
    const names = listTempFolders(parent);
    if (names.ok) folders += names.value.length;
  }
  const anchor = readAnchorId(location);
  return ok({ root: location.root, folders, anchor: anchor.ok && anchor.value !== null, removalRefused });
}
