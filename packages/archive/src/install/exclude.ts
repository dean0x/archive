import { mkdirSync, rmdirSync, unlinkSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { readUserFile, replaceUserFile, statPath } from '../fsx.js';
import type { UserFile } from '../fsx.js';
import { gitIgnored } from '../git.js';
import { checkCommonDir } from '../guards.js';
import type { ProjectLocation } from '../guards.js';
import { system } from '../system.js';

const MAX_BYTES = 1024 * 1024;
const SETTINGS = `${NAMES.claudeDir}/${NAMES.settingsLocal}`;
const RULE = `/${SETTINGS}`;

function sameFile(a: BigIntStats | undefined, b: BigIntStats | undefined): boolean {
  return a?.dev === b?.dev && a?.ino === b?.ino;
}

function infoFolder(location: ProjectLocation, info: string): Result<BigIntStats | undefined> {
  if (!checkCommonDir(location).ok) return err('SETTINGS_UNTRUSTED');
  const dir = statPath(info);
  if (!dir.ok) return dir;
  if (dir.value !== undefined && (!dir.value.isDirectory() || !system.isOwn(dir.value))) {
    return err('SETTINGS_UNTRUSTED');
  }
  return dir;
}

function readExclude(path: string): Result<UserFile | undefined> {
  const file = readUserFile(path, MAX_BYTES);
  return !file.ok && file.error.code === 'UNTRUSTED_FILE' ? err('SETTINGS_UNTRUSTED') : file;
}

function recheck(location: ProjectLocation, info: string, dir: BigIntStats, path: string, file?: UserFile): Result<void> {
  const folder = infoFolder(location, info);
  if (!folder.ok || !sameFile(folder.value, dir)) return err('CONCURRENT_CHANGE');
  const current = readExclude(path);
  if (!current.ok || !sameFile(current.value?.stat, file?.stat) ||
      (file !== undefined && current.value?.bytes.equals(file.bytes) !== true)) return err('CONCURRENT_CHANGE');
  return ok(undefined);
}

function restoreExclude(
  location: ProjectLocation, info: string, dir: BigIntStats, path: string, old: UserFile | undefined,
  written: UserFile, mode: number,
): Result<void> {
  const check = () => recheck(location, info, dir, path, written);
  if (old !== undefined) return replaceUserFile(path, old.bytes, mode, check);
  const same = check();
  if (!same.ok) return same;
  try {
    unlinkSync(path);
    return ok(undefined);
  } catch {
    return err('IO_ERROR');
  }
}

function addRule(
  location: ProjectLocation, info: string, dir: BigIntStats, path: string, file: UserFile | undefined,
): Result<void> {
  const old = file?.bytes ?? Buffer.alloc(0);
  if (old.toString('latin1').split('\n').some(line => line === RULE || line === `${RULE}\r`)) {
    const ignored = gitIgnored(location.root, SETTINGS);
    if (!ignored.ok) return ignored;
    return ignored.value ? ok(undefined) : err('SETTINGS_UNTRUSTED');
  }
  const line = Buffer.from(`${old.length > 0 && old.at(-1) !== 0x0a ? '\n' : ''}${RULE}\n`);
  const bytes = Buffer.concat([old, line]);
  if (bytes.length > MAX_BYTES) return err('INPUT_TOO_LARGE');
  const mode = file === undefined ? 0o600 : Number(file.stat.mode & 0o777n);
  const saved = replaceUserFile(path, bytes, mode, () => recheck(location, info, dir, path, file));
  if (!saved.ok) {
    if (saved.error.code !== 'CONCURRENT_CHANGE') return saved;
    const ignored = gitIgnored(location.root, SETTINGS);
    return ignored.ok && ignored.value ? ok(undefined) : saved;
  }
  const written = readExclude(path);
  if (!written.ok || written.value?.bytes.equals(bytes) !== true) return err('CONCURRENT_CHANGE');
  const ignored = gitIgnored(location.root, SETTINGS);
  if (ignored.ok && ignored.value) return ok(undefined);
  const restored = restoreExclude(location, info, dir, path, file, written.value, mode);
  if (!restored.ok) return restored;
  return ignored.ok ? err('SETTINGS_UNTRUSTED') : ignored;
}

/** Exclude the local settings in the main checkout. If Git still sees them, restore the prior exclude. */
export function ensureSettingsIgnored(location: ProjectLocation): Result<void> {
  if (location.commonDir === null) return ok(undefined);
  const info = join(location.commonDir, NAMES.gitInfoDir);
  const path = join(info, NAMES.gitExclude);
  const folder = infoFolder(location, info);
  if (!folder.ok) return folder;
  const file = readExclude(path);
  if (!file.ok) return file;
  const ignored = gitIgnored(location.root, SETTINGS);
  if (!ignored.ok) return ignored;
  if (ignored.value) return ok(undefined);
  if (folder.value !== undefined) return addRule(location, info, folder.value, path, file.value);
  let made = false;
  try {
    mkdirSync(info, 0o700);
    made = true;
  } catch {
    // Another init can create the folder first. Check the new folder and file before use.
  }
  const current = infoFolder(location, info);
  if (!current.ok || current.value === undefined) return err('SETTINGS_UNTRUSTED');
  const latest = readExclude(path);
  const done = latest.ok ? addRule(location, info, current.value, path, latest.value) : latest;
  if (!done.ok && made && recheck(location, info, current.value, path).ok) {
    try { rmdirSync(info); } catch { return err('IO_ERROR'); }
  }
  return done;
}
