import { mkdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { realFolder } from '../agents/served.js';
import { listSourceDir, publishNewFile, repairPublishedFile, statPath } from '../fsx.js';
import { ownFolder, readGuarded } from './text-insert.js';

/**
 * A JSON file of our own, in a folder of our own below folders that a person and other tools share. Only the folders on
 * its way and the file are made, and only our folder and the file are removed. No other name in a shared folder is
 * read, written or removed. No text of the file goes out.
 */

const FOLDER_MODE = 0o700;

export interface OwnPlace {
  /** A folder that is there. It is never made or removed. */
  readonly base: string;
  /** The folders below it, in order. The last one is ours alone, the others are shared. */
  readonly folders: readonly string[];
  readonly file: string;
}

/**
 * `absent`: our folder is not there or is empty. `same`: it holds only our file, with these bytes. `other`: it holds
 * anything else. `unsafe`: a folder on the way can not be used, so nothing is made there.
 */
export type OwnLook = 'absent' | 'same' | 'other' | 'unsafe';

/** The path of our file: each shared folder that is there by its real path, and our own folder as it is named. */
export function ownPath({ base, folders, file }: OwnPlace): string {
  const shared = folders.slice(0, -1)
    .reduce((at, name) => realFolder(join(at, name)) ?? join(at, name), realFolder(base) ?? base);
  return join(shared, folders.at(-1) ?? '', file);
}

/** A real folder of this user that others can not write. A link is followed for a shared folder only. */
function usable(path: string, shared: boolean): string | undefined {
  const real = shared ? realFolder(path) : path;
  if (real === undefined) return undefined;
  const own = ownFolder(real);
  return own.ok && own.value !== undefined ? real : undefined;
}

export function lookOwn(place: OwnPlace, bytes: Buffer, mayRepair?: () => boolean): Result<OwnLook> {
  let at = realFolder(place.base);
  if (at === undefined) return ok('unsafe');
  for (const [index, name] of place.folders.entries()) {
    const next = join(at, name);
    const there = statPath(next);
    if (!there.ok) return ok('unsafe');
    if (there.value === undefined) return ok('absent');
    at = usable(next, index < place.folders.length - 1);
    if (at === undefined) return ok('unsafe');
  }
  // One name is all that a folder of ours holds.
  let names = listSourceDir(at, 1);
  if (!names.ok && names.error.code === 'INPUT_TOO_LARGE' && mayRepair !== undefined &&
      repairPublishedFile(join(at, place.file), bytes.length, found => found.equals(bytes) && mayRepair())) {
    names = listSourceDir(at, 1);
  }
  if (!names.ok) return ok(names.error.code === 'INPUT_TOO_LARGE' ? 'other' : 'unsafe');
  if (names.value.length === 0) return ok('absent');
  if (names.value[0] !== place.file) return ok('other');
  const read = readGuarded(join(at, place.file));
  if (!read.ok) return read;
  // A link, a second name or a file that is too large is not our file.
  return ok(read.value.state === 'read' && read.value.bytes.equals(bytes) ? 'same' : 'other');
}

export interface OwnWrite {
  /** A test seam, injected only. It runs between the look and the last checks. */
  readonly afterParse?: () => void;
  /** Asked before the first folder, and directly before the file appears. `false`: nothing stays. */
  readonly mayWrite?: () => boolean;
}

/** `made`, or why nothing is written: the look found something, `refused`, or `changed` by another writer. */
export type OwnMade = 'made' | Exclude<OwnLook, 'absent'> | 'refused' | 'changed';

/** Make each missing folder on the way, one at a time and private. `made` gets each one that this call made. */
function makeFolders(place: OwnPlace, made: string[]): Result<string | undefined> {
  let at = realFolder(place.base);
  for (const [index, name] of place.folders.entries()) {
    if (at === undefined) break;
    const next = join(at, name);
    try {
      mkdirSync(next, FOLDER_MODE);
      made.push(next);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') return err('IO_ERROR');
    }
    at = usable(next, index < place.folders.length - 1);
  }
  return ok(at);
}

/** It stays if it holds anything. */
function removeIfEmpty(folder: string): void {
  try {
    rmdirSync(folder);
  } catch { /* Not empty, or gone already. */ }
}

/** Make our file, private and complete or not at all. A failed step removes the folders that this call made. */
export function makeOwn(place: OwnPlace, bytes: Buffer, { afterParse, mayWrite = () => true }: OwnWrite = {}): Result<OwnMade> {
  const look = lookOwn(place, bytes, mayWrite);
  if (!look.ok) return look;
  if (look.value !== 'absent') return ok(look.value);
  if (!mayWrite()) return ok('refused');

  const made: string[] = [];
  let published = false;
  try {
    const folder = makeFolders(place, made);
    if (!folder.ok) return folder;
    if (folder.value === undefined) return ok('unsafe');
    afterParse?.();
    const again = lookOwn(place, bytes);
    if (!again.ok) return again;
    if (again.value !== 'absent') return ok('changed');
    const done = publishNewFile(join(folder.value, place.file), bytes, mayWrite);
    if (!done.ok) return done;
    published = done.value === 'made';
    return ok(done.value === 'taken' ? 'changed' : done.value);
  } finally {
    if (!published) for (const folder of made.toReversed()) removeIfEmpty(folder);
  }
}

/**
 * Remove our file if it holds exactly these bytes, and then its folder if that is empty. `differs`: it holds other
 * bytes, so it stays. `changed`: another writer changed it during the call.
 */
export function removeOwn(path: string, bytes: Buffer): Result<'removed' | 'absent' | 'differs' | 'unsafe' | 'changed'> {
  const first = readGuarded(path);
  if (!first.ok) return first;
  if (first.value.state !== 'read') return ok(first.value.state === 'absent' ? 'absent' : 'unsafe');
  if (!first.value.bytes.equals(bytes)) return ok('differs');
  // The last check before the removal, so that the time in which a change of another writer is lost stays short.
  const last = readGuarded(path);
  if (!last.ok) return last;
  if (last.value.state !== 'read' || !last.value.bytes.equals(bytes)) return ok('changed');
  try {
    unlinkSync(path);
  } catch {
    return err('IO_ERROR');
  }
  removeIfEmpty(dirname(path));
  return ok('removed');
}
