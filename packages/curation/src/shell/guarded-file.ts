import { storePath } from '@internal/archive';
import { randomBytes } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import {
  createUserFile, inspectLeaf, isPrivateStat, readLeadingBytes, removePrivateFile, removeUserFile, repairUserPublish,
  replaceUserFile, syncDirectory, withUmask,
} from './fsguard.js';
import type { ArchivePort } from './ports.js';

// Small private files in the curation folder that the hook path reads and writes without the store. This module
// loads no SQLite and no worker thread. It is the same folder as the store (`STORE_DIR` of db.ts, which a hook must not import).
export const CURATION_DIR = join(NAMES.dataDir, NAMES.curationDir);

const PRIVATE_UMASK = 0o077;
const FILE_MODE = 0o600;
const MAX_REPLACE_ATTEMPTS = 3;

/** The archive guard that every path passes first. */
export type FileGuard = Pick<ArchivePort, 'guardPath'>;

export interface FileDeps {
  readonly archive: FileGuard;
  /** The hex text in the name of a temporary file. The default is 8 random bytes. */
  readonly nameSuffix?: () => string;
}

export const randomSuffix = (): string => randomBytes(8).toString('hex');

export const relativePath = (name: string): string => join(CURATION_DIR, name);

/**
 * True when the curation folder exists as a private folder, and false when it is absent: no store was made. The path
 * passes the archive guard first. A folder that is not private is an error.
 */
export function curationFolderExists(p: ProjectRef, guard: FileGuard): Result<boolean> {
  const guarded = guard.guardPath(p, CURATION_DIR, 'read');
  if (!guarded.ok) return guarded;
  const folder = inspectLeaf(storePath(p, CURATION_DIR), 'directory');
  return folder.ok ? ok(folder.value !== undefined) : folder;
}

export interface GuardedFile {
  readonly bytes: Buffer;
  readonly stat: BigIntStats;
}

/**
 * The bytes of a file in the curation folder, or undefined when it is absent. The path passes the archive guard,
 * the leaf must be a private regular file with one link, and the read uses a no-follow descriptor and the
 * identity that the check saw. A file over `maxBytes` is refused before it is parsed.
 */
export function readGuarded(
  p: ProjectRef, name: string, maxBytes: number, guard: FileGuard, recover?: (bytes: Buffer) => boolean,
): Result<GuardedFile | undefined> {
  const rel = relativePath(name);
  const path = storePath(p, rel);
  const inspect = () => {
    const guarded = guard.guardPath(p, rel, 'read');
    return guarded.ok ? inspectLeaf(path, 'file') : guarded;
  };
  let leaf = inspect();
  if (!leaf.ok && leaf.error.code === 'UNTRUSTED_FILE' && recover !== undefined && curationFolderExists(p, guard).ok) {
    repairUserPublish(path, maxBytes, recover);
    leaf = inspect();
  }
  if (!leaf.ok) return leaf;
  if (leaf.value === undefined) return ok(undefined);
  if (leaf.value.size > BigInt(maxBytes)) return err('INPUT_TOO_LARGE');
  const bytes = readLeadingBytes(path, leaf.value, maxBytes + 1);
  if (!bytes.ok) return bytes;
  return bytes.value.length > maxBytes ? err('INPUT_TOO_LARGE') : ok({ bytes: bytes.value, stat: leaf.value });
}

/** One attempt: a new private temporary file, then a rename over the file that was seen, or a link when it was absent. */
function replaceOnce(p: ProjectRef, name: string, bytes: Uint8Array, deps: FileDeps): Result<void> {
  const rel = relativePath(name);
  const target = storePath(p, rel);
  const inspect = () => {
    const guarded = deps.archive.guardPath(p, rel, 'write');
    return guarded.ok ? inspectLeaf(target, 'file') : guarded;
  };
  let current = inspect();
  if (!current.ok && current.error.code === 'UNTRUSTED_FILE' && curationFolderExists(p, deps.archive).ok) {
    repairUserPublish(target, bytes.length, found => found.equals(bytes));
    current = inspect();
  }
  if (!current.ok) return current;
  const tempRel = relativePath(`${name}.${(deps.nameSuffix ?? randomSuffix)()}.tmp`);
  const tempGuard = deps.archive.guardPath(p, tempRel, 'write');
  if (!tempGuard.ok) return tempGuard;
  const temp = storePath(p, tempRel);
  const made = createUserFile(temp, bytes, FILE_MODE, 'discard', 'sync');
  if (!made.ok) return made;
  if (!isPrivateStat(made.value, process.getuid?.() ?? -1, 'file')) {
    removeUserFile(temp, made.value);
    return err('UNTRUSTED_FILE');
  }
  const placed = replaceUserFile(temp, made.value, target, current.value, bytes);
  if (!placed.ok) removeUserFile(temp, made.value);
  return placed;
}

/**
 * Replace a file in the curation folder with new bytes, so that a reader sees the old file or the new one and never
 * a part. Every path passes the archive guard. The temporary file is created exclusive and private, written and
 * synced; the rename or link then checks the identity that the call saw, and the folder is synced. A file that
 * another writer replaced in between makes a new attempt, at most three. The temporary file is removed after a failure.
 */
export function writeGuarded(p: ProjectRef, name: string, bytes: Uint8Array, deps: FileDeps): Result<void> {
  return withUmask(PRIVATE_UMASK, () => {
    let outcome: Result<void> = err('CONCURRENT_CHANGE');
    for (let attempt = 0; attempt < MAX_REPLACE_ATTEMPTS; attempt += 1) {
      outcome = replaceOnce(p, name, bytes, deps);
      if (outcome.ok || outcome.error.code !== 'CONCURRENT_CHANGE') break;
    }
    if (!outcome.ok) return outcome;
    // The new name is in place. A failed folder sync cannot undo it.
    syncDirectory(storePath(p, CURATION_DIR));
    return outcome;
  });
}

/**
 * Remove a file of the curation folder. An absent file is `false`. The path passes the archive guard, and a link, a
 * file of another owner or any other leaf is refused and stays. A failed remove is an error: the caller must not
 * report success while a file that it meant to remove is still there.
 */
export function removeGuarded(p: ProjectRef, name: string, guard: FileGuard): Result<boolean> {
  const rel = relativePath(name);
  const guarded = guard.guardPath(p, rel, 'write');
  return guarded.ok ? removePrivateFile(storePath(p, rel)) : guarded;
}
