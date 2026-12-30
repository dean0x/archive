import { storePath } from '@internal/archive';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { INDEX_FILE, isHookFileName } from '../core/hook-files.js';
import { INSTALL_RECORD_NAME } from '../core/install.js';
import { RUNNER_RECORD_NAME } from '../core/runner-record.js';
import { claimIsLive } from './claims.js';
import { STORE_DIR, STORE_FILE } from './db.js';
import type { Store, StoreDeadline } from './db.js';
import { restoreDevflow } from './devflow-switch.js';
import type { SwitchEnv } from './devflow-switch.js';
import { listPrivateDirectory, removeEmptyPrivateDirectory, removePrivateFile } from './fsguard.js';
import { revoke } from './install.js';
import type { ArchivePort } from './ports.js';
import { liveOwner, sameOwner, withStore } from './purge.js';
import type { ChildControl } from './purge.js';
import { callDeadline } from './purge-tx.js';
import { purgeWrite, readClaim } from './store.js';

export interface PurgeFilesDeps extends SwitchEnv {
  readonly archive: Pick<ArchivePort, 'guardPath' | 'checkActiveProject' | 'removeAnchorSibling'>;
  readonly children: ChildControl;
}

/** The store files that curation writes in its folder, in the order that the purge removes them: the journal goes before the database. */
const STORE_FILES: readonly string[] = [
  `${STORE_FILE}${NAMES.journalSuffix}`, STORE_FILE, NAMES.errorLog, `${NAMES.errorLog}.1`,
  NAMES.curatorCallLog, `${NAMES.curatorCallLog}.1`,
];

/** True for a file that curation wrote: a store file, a file of the hook path, or a temporary file that a crash left. */
const isKnownFile = (name: string): boolean => STORE_FILES.includes(name) || isHookFileName(name);

/**
 * The known names that the folder holds, in removal order. The index file goes first, so that no hook loads text while
 * the store is taken down. The other files of the hook path and the temporary files follow the store files.
 */
function removalOrder(names: readonly string[]): readonly string[] {
  const hookNames = names.filter(name => isHookFileName(name) && name !== INDEX_FILE);
  return [INDEX_FILE, ...STORE_FILES, ...hookNames].filter(name => names.includes(name));
}
/** A curation folder with more entries than this holds foreign files, and the purge refuses it. */
const MAX_FOLDER_ENTRIES = 64;

/** The project that the call names must be the project that `project.json` names now. */
function checkProject(p: ProjectRef, deps: PurgeFilesDeps): ShellResult<void> {
  const current = deps.archive.checkActiveProject(p.root);
  if (!current.ok) return current;
  return current.value.projectId === p.projectId ? ok(undefined) : err('UNTRUSTED_FILE');
}

/**
 * Stop the users of the store and keep them out. A live worker is stopped through the child port, which confirms
 * its exit or fails closed. Then the identity is disabled and its generation rises, and the claim and the unused
 * slots go, so a late commit is stale. All in one writer transaction that checks the project identity only.
 */
function quiesce(store: Store, deps: PurgeFilesDeps, deadline: StoreDeadline): ShellResult<void> {
  const owner = liveOwner(store, deps.now(), deadline);
  if (!owner.ok) return owner;
  if (owner.value !== null) {
    const stopped = deps.children.stopOwned(owner.value, () => liveOwner(store, deps.now(), callDeadline(deps)));
    if (!stopped.ok) return stopped;
  }
  return purgeWrite(store, deadline, (tx, identity) => {
    const claim = readClaim(tx);
    if (!claim.ok) return claim;
    const live = claim.value !== null && claimIsLive(claim.value, identity.generation, deps.now()) ? claim.value : null;
    if (live !== null && (owner.value === null || !sameOwner(live, owner.value))) return curationErr('CURATION_CLAIM_HELD');
    revoke(tx, identity, deps.now());
    return ok(undefined);
  });
}

/** The names in the curation folder, or undefined when it is absent. The folder passes the archive guard first. */
function listFolder(
  p: ProjectRef, archive: Pick<ArchivePort, 'guardPath'>, mode: 'read' | 'write',
): ShellResult<readonly string[] | undefined> {
  const guarded = archive.guardPath(p, STORE_DIR, mode);
  return guarded.ok ? listPrivateDirectory(storePath(p, STORE_DIR), MAX_FOLDER_ENTRIES) : guarded;
}

/** How many entries of the curation folder are not files that curation wrote. A purge keeps them and fails. */
export function strayEntries(p: ProjectRef, archive: Pick<ArchivePort, 'guardPath'>): ShellResult<number> {
  const listed = listFolder(p, archive, 'read');
  if (!listed.ok) return listed;
  return ok(listed.value === undefined ? 0 : listed.value.filter(name => !isKnownFile(name)).length);
}

/**
 * Remove the files that curation wrote in its folder. Each path passes the archive guard, and each leaf must be a
 * private regular file with one link: nothing is followed. A file that is unknown, or that a guard refuses, stays,
 * and the purge fails after the other files are gone.
 */
function removeFiles(p: ProjectRef, deps: PurgeFilesDeps): ShellResult<void> {
  const listed = listFolder(p, deps.archive, 'write');
  if (!listed.ok) return listed;
  if (listed.value === undefined) return ok(undefined);
  let failure: Result<never> | undefined = listed.value.some(name => !isKnownFile(name)) ? err('UNTRUSTED_FILE') : undefined;
  for (const name of removalOrder(listed.value)) {
    const rel = join(STORE_DIR, name);
    const allowed = deps.archive.guardPath(p, rel, 'write');
    const removed = allowed.ok ? removePrivateFile(storePath(p, rel)) : allowed;
    if (!removed.ok) failure ??= removed;
  }
  return failure ?? ok(undefined);
}

/**
 * The purge participant of the contract, before the archive removes `.archive/`. In order:
 * 1. The project of the call must be the project of `project.json`, and the store must be the store of that
 *    project; otherwise nothing is deleted and the call fails.
 * 2. The users of the store are stopped and kept out; the guarded devflow restore runs while its undo rows exist.
 * 3. The index file is removed first, then the database, the journal, the logs and the other files of the hook path,
 *    then the stage files, then the empty folder. A file that is unknown or refused stays, and the call fails.
 * 4. Both runner records are removed. A project with no store data passes the steps that have nothing to do.
 */
export function purgeCuration(p: ProjectRef, deps: PurgeFilesDeps): ShellResult<void> {
  const project = checkProject(p, deps);
  if (!project.ok) return project;
  const quiet = withStore(p, deps, (store, deadline) => quiesce(store, deps, deadline));
  if (!quiet.ok && quiet.error.code !== 'NOT_FOUND') return quiet;
  if (quiet.ok) {
    const restored = restoreDevflow(p, deps);
    if (!restored.ok) return restored;
  }
  const removed = removeFiles(p, deps);
  if (!removed.ok) return removed;
  const stages = deps.stages.cleanup(p);
  if (!stages.ok) return stages;
  const folder = removeEmptyPrivateDirectory(storePath(p, STORE_DIR));
  if (!folder.ok) return folder;
  for (const name of [INSTALL_RECORD_NAME, RUNNER_RECORD_NAME]) {
    const record = deps.archive.removeAnchorSibling(p, name);
    if (!record.ok && record.error.code !== 'NO_ANCHOR') return record;
  }
  return ok(undefined);
}
