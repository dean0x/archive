import { storePath } from '@internal/archive';
import type { BigIntStats } from 'node:fs';
import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import {
  HINT_FILE, HINT_MAX_BYTES, MARKER_FILE, MARKER_MAX_BYTES, encodeHint, encodeMarker, parseHint, parseMarker,
} from '../core/hook-files.js';
import type { SpawnHint } from '../core/hook-files.js';
import {
  createUserFile, inspectLeaf, isPrivateStat, removeUserFile, renameLeaf, replaceUserFile, sameFile, withUmask,
} from './fsguard.js';
import { randomSuffix, readGuarded, relativePath, removeGuarded, writeGuarded } from './guarded-file.js';
import type { FileDeps, FileGuard } from './guarded-file.js';

// The spawn hint and the forget marker (amendment R-3). A hook reads them to decide whether to start the worker,
// without the store. Neither file is authority: the worker applies every rule of AC-8 in its claim transaction, so a
// wrong hint costs one extra worker that finds nothing to do, or a delay until the next hook.

const PRIVATE_UMASK = 0o077;
const FILE_MODE = 0o600;

/** The hint file as a hook saw it. A file that does not parse is kept as `stat` with no hint, so that a start replaces it. */
export interface SeenHint {
  readonly hint: SpawnHint | undefined;
  readonly stat: BigIntStats | undefined;
}

export function readHint(p: ProjectRef, guard: FileGuard): Result<SeenHint> {
  const read = readGuarded(p, HINT_FILE, HINT_MAX_BYTES, guard, bytes => {
    const hint = parseHint(bytes);
    if (!hint.ok) return false;
    const exact = encodeHint(hint.value);
    return exact.ok && bytes.equals(exact.value);
  });
  if (!read.ok) return read;
  if (read.value === undefined) return ok({ hint: undefined, stat: undefined });
  const parsed = parseHint(read.value.bytes);
  return ok({ hint: parsed.ok ? parsed.value : undefined, stat: read.value.stat });
}

/** True when the forget marker is present and well formed. */
export function forgetPending(p: ProjectRef, guard: FileGuard): Result<boolean> {
  const read = readGuarded(p, MARKER_FILE, MARKER_MAX_BYTES, guard, bytes => bytes.equals(encodeMarker()));
  if (!read.ok) return read;
  return ok(read.value !== undefined && parseMarker(read.value.bytes).ok);
}

export function writeMarker(p: ProjectRef, deps: FileDeps): Result<void> {
  return writeGuarded(p, MARKER_FILE, encodeMarker(), deps);
}

export function removeMarker(p: ProjectRef, guard: FileGuard): Result<boolean> {
  return removeGuarded(p, MARKER_FILE, guard);
}

/** Move the hint file that the caller saw to a temporary name. Only one caller can: the others find no such file. */
function takeAway(path: string, seen: BigIntStats, target: string): Result<'taken' | 'lost'> {
  const before = inspectLeaf(path, 'file');
  if (!before.ok) return before;
  if (!sameFile(before.value, seen)) return ok('lost');
  const moved = renameLeaf(path, seen, target);
  if (moved.ok) return ok('taken');
  const after = inspectLeaf(path, 'file');
  return after.ok && !sameFile(after.value, seen) ? ok('lost') : moved;
}

/**
 * Take the start. Two hooks that run together both read the same hint, and exactly one of them gets `claimed`:
 * the old hint file moves away in one rename that only one caller wins, and the new file appears through a
 * link that only one caller can make. The loser gets `lost` and must not start a worker. A crash between the two
 * steps leaves no hint, which allows one more start at worst. Every path passes the archive guard first.
 */
export function claimStart(p: ProjectRef, seen: SeenHint, next: SpawnHint, deps: FileDeps): Result<'claimed' | 'lost'> {
  const encoded = encodeHint(next);
  if (!encoded.ok) return encoded;
  return withUmask(PRIVATE_UMASK, () => {
    const suffix = deps.nameSuffix ?? randomSuffix;
    const hintRel = relativePath(HINT_FILE);
    const hintGuard = deps.archive.guardPath(p, hintRel, 'write');
    if (!hintGuard.ok) return hintGuard;
    const hintPath = storePath(p, hintRel);

    let away: { readonly path: string; readonly stat: BigIntStats } | undefined;
    if (seen.stat !== undefined) {
      const awayRel = relativePath(`${HINT_FILE}.${suffix()}.tmp`);
      const awayGuard = deps.archive.guardPath(p, awayRel, 'write');
      if (!awayGuard.ok) return awayGuard;
      const awayPath = storePath(p, awayRel);
      const taken = takeAway(hintPath, seen.stat, awayPath);
      if (!taken.ok) return taken;
      if (taken.value === 'lost') return ok('lost');
      away = { path: awayPath, stat: seen.stat };
    }

    const result = publish(p, hintPath, encoded.value, deps, suffix);
    // The old file is no longer needed. A leftover temporary name is harmless and the purge removes it.
    if (away !== undefined) removeUserFile(away.path, away.stat);
    return result;
  });
}

function publish(
  p: ProjectRef, hintPath: string, bytes: Uint8Array, deps: FileDeps, suffix: () => string,
): Result<'claimed' | 'lost'> {
  const tempRel = relativePath(`${HINT_FILE}.${suffix()}.tmp`);
  const tempGuard = deps.archive.guardPath(p, tempRel, 'write');
  if (!tempGuard.ok) return tempGuard;
  const temp = storePath(p, tempRel);
  // A lost hint can allow one more start. The hook does not wait for a disk sync.
  const made = createUserFile(temp, bytes, FILE_MODE, 'discard', 'no-sync');
  if (!made.ok) return made;
  if (!isPrivateStat(made.value, process.getuid?.() ?? -1, 'file')) {
    removeUserFile(temp, made.value);
    return err('UNTRUSTED_FILE');
  }
  const placed = replaceUserFile(temp, made.value, hintPath, undefined, bytes);
  if (placed.ok) return ok('claimed');
  removeUserFile(temp, made.value);
  return placed.error.code === 'CONCURRENT_CHANGE' ? ok('lost') : placed;
}
