import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { isPhysicalPath, pathDirectories, sameExecutable, windowsSearchDirectory } from '../core/install.js';
import type { InstallRecord, SearchUse } from '../core/install.js';
import { SYSTEMS, systemOf } from '../core/system.js';
import type { SystemName } from '../core/system.js';
import { diskIdentity, findOnPath, inspectExecutable, launcherTarget, physicalPath } from './fsguard.js';
import type { EnvMap } from './install.js';
import type { ArchivePort } from './ports.js';

/** The search for a program needs only the root of the project, so it can run before the project has a record. */
type Root = Pick<ProjectRef, 'root'>;

/** The archive call that names the folders of a project: its root and each linked worktree. */
export type FolderArchive = Pick<ArchivePort, 'projectFolders'>;

// The archive guards cover project files, not the programs outside the project.
// Check the file type, identity and place or permissions here. Never read the file contents.

/** Use the same system rules for the search and each start. */
export const SYSTEM = systemOf(process.platform);

/** Check at most this many paths, from the file to the root. Refuse a deeper path. */
const MAX_DEPTH = 256;

/** Keep the first answer for each root, even a failure. Git runs once per command or worker run. */
export function askingFoldersOnce<A extends FolderArchive>(archive: A): A {
  const answers = new Map<string, ReturnType<FolderArchive['projectFolders']>>();
  return {
    ...archive,
    projectFolders: (root: string) => {
      const answer = answers.get(root) ?? archive.projectFolders(root);
      answers.set(root, answer);
      return answer;
    },
  };
}

function folderIds(folders: readonly string[]): Result<ReadonlySet<string>> {
  const ids = new Set<string>();
  for (const folder of folders) {
    const identity = diskIdentity(folder);
    if (!identity.ok) return identity;
    if (identity.value !== undefined) ids.add(identity.value);
  }
  return ok(ids);
}

/** One set of project folders per check or search. A worktree whose folder is gone holds nothing. */
function projectIds(p: Root, archive: FolderArchive): Result<ReadonlySet<string>> {
  const folders = archive.projectFolders(p.root);
  return folders.ok ? folderIds(folders.value) : folders;
}

/**
 * Compare the physical path and each parent by device and file ID. Another name or letter case can mean the same folder.
 * If a check fails, the caller cannot assume that the path lies outside the project.
 */
function inFolders(path: string, ids: ReadonlySet<string>, system: SystemName): Result<boolean> {
  let current = path;
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    const identity = diskIdentity(current);
    if (!identity.ok) return identity;
    if (identity.value !== undefined && ids.has(identity.value)) return ok(true);
    if (identity.value === undefined && system === 'windows') return err('NOT_FOUND');
    const parent = dirname(current);
    if (parent === current) return ok(false);
    current = parent;
  }
  return err('UNTRUSTED_FILE');
}

/** `UNTRUSTED_FILE` for a path that is not outside every folder of the project. */
export function checkOutside(p: Root, archive: FolderArchive, path: string, system = SYSTEM): Result<void> {
  const ids = projectIds(p, archive);
  if (!ids.ok) return ids;
  const inside = inFolders(path, ids.value, system);
  if (!inside.ok && inside.error.code === 'NOT_FOUND') return inside;
  return inside.ok && !inside.value ? ok(undefined) : err('UNTRUSTED_FILE');
}

/** An absent program and an unsupported install both let the lessons wait. */
export const programMissing = (code: string): boolean => code === 'NOT_FOUND' || code === 'CURATION_LAUNCHER';

/** On Windows, use another spelling only if the exact name is absent. */
export function envValue(source: EnvMap, name: string, system: SystemName): string | undefined {
  if (system !== 'windows' || Object.hasOwn(source, name)) return source[name];
  const upper = name.toUpperCase();
  const key = Object.keys(source).find(key => key.toUpperCase() === upper);
  return key === undefined ? undefined : source[key];
}

/** The search path of the parent. */
export const programSearchPath = (source: EnvMap, system = SYSTEM): string | undefined => envValue(source, 'PATH', system);

/**
 * The repo controls its folders, so skip them and links into them. Keep the order of the first `MAX_PATH_DIRECTORIES`
 * entries. Only absolute paths that resolve outside all project folders qualify. Keep the original text on POSIX.
 * On Windows keep the physical path, but never let one folder add a second entry to the child path.
 */
export function safeSearchDirectories(
  p: Root, archive: FolderArchive, value: string | undefined, system = SYSTEM, use: SearchUse = 'child',
): Result<readonly string[]> {
  const kept: string[] = [];
  let ids: Result<ReadonlySet<string>> | undefined;
  for (const dir of pathDirectories(value, system, use)) {
    const physical = physicalPath(dir, system === 'windows');
    if (!physical.ok || (system === 'windows' && !windowsSearchDirectory(physical.value, use))) continue;
    ids ??= projectIds(p, archive);
    if (!ids.ok) return ids;
    const inside = inFolders(physical.value, ids.value, system);
    if (inside.ok && !inside.value) kept.push(system === 'windows' ? physical.value : dir);
  }
  return ok(kept);
}

/** Join the safe folders for the child. Refuse an empty path because the child could search its work folder. */
export function safeSearchPath(p: Root, archive: FolderArchive, value: string | undefined, system = SYSTEM): Result<string> {
  const dirs = safeSearchDirectories(p, archive, value, system);
  if (!dirs.ok) return dirs;
  return dirs.value.length === 0 ? err('UNTRUSTED_FILE') : ok(dirs.value.join(SYSTEMS[system].separator));
}

/**
 * Require an absolute path with no empty, `.` or `..` part. Pass only its physical path outside the project.
 * Omit an invalid config folder without a refusal. A caller that needs a temp folder must refuse instead.
 */
export function safeConfigDirectory(p: Root, archive: FolderArchive, value: string | undefined, system = SYSTEM): string | undefined {
  if (!isPhysicalPath(value, system)) return undefined;
  const physical = physicalPath(value, system === 'windows');
  if (!physical.ok || (system === 'windows' && !isPhysicalPath(physical.value, system))) return undefined;
  return checkOutside(p, archive, physical.value, system).ok ? physical.value : undefined;
}

/** The configured places that can hold a Windows program. */
export function windowsProgramFolders(source: EnvMap, home = homedir()): readonly string[] {
  const folders = ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432'].map(name => envValue(source, name, 'windows'));
  return [home, ...folders].filter(path => isPhysicalPath(path, 'windows'));
}

/** An executable and its launcher must each lie below an accepted folder. */
function windowsProgramPlace(record: InstallRecord, source: EnvMap): Result<boolean> {
  const folders: string[] = [];
  for (const path of windowsProgramFolders(source)) {
    const physical = physicalPath(path, true);
    if (physical.ok && isPhysicalPath(physical.value, 'windows')) folders.push(physical.value);
  }
  const ids = folderIds(folders);
  if (!ids.ok) return ids;
  const target = inFolders(dirname(record.path), ids.value, 'windows');
  if (!target.ok || !target.value || record.launcher === undefined) return target;
  return inFolders(dirname(record.launcher), ids.value, 'windows');
}

function programIdentity(p: Root, archive: FolderArchive, path: string, system: SystemName): Result<InstallRecord> {
  if (!isPhysicalPath(path, system)) return err('UNTRUSTED_FILE');
  const outside = checkOutside(p, archive, path, system);
  if (!outside.ok) return outside;
  const stat = inspectExecutable(path, system === 'windows');
  return stat.ok ? ok({ path, dev: stat.value.dev.toString(), ino: stat.value.ino.toString() }) : stat;
}

function recordedPlace(record: Result<InstallRecord>, system: SystemName, source: EnvMap): Result<InstallRecord> {
  if (!record.ok || system !== 'windows') return record;
  const place = windowsProgramPlace(record.value, source);
  return place.ok && place.value ? record : err('UNTRUSTED_FILE');
}

/**
 * Identify a regular file outside the project without a read. On POSIX only the user or root can own it.
 * The group and others cannot write it. Windows gives no owner, so require an `.exe` below home or Program Files.
 */
export function executableIdentity(p: Root, archive: FolderArchive, path: string, system = SYSTEM): Result<InstallRecord> {
  return recordedPlace(programIdentity(p, archive, path, system), system, process.env);
}

/** Check the launcher and its current target separately. Neither can lie in a project folder. */
function resolveLauncher(p: Root, archive: FolderArchive, launcher: string, system: SystemName): Result<InstallRecord> {
  if (!isPhysicalPath(launcher, system)) return err('UNTRUSTED_FILE');
  const outside = checkOutside(p, archive, launcher, system);
  if (!outside.ok) return outside;
  const target = launcherTarget(launcher, system === 'windows');
  if (!target.ok) return target;
  const current = programIdentity(p, archive, target.value, system);
  return current.ok ? ok({ ...current.value, launcher }) : current;
}

/**
 * Check the current target of a launcher. Without a launcher require the stored path, device and file ID.
 * A disk can reuse a file ID, so repeat the type and system checks in both cases.
 */
export function checkRecorded(p: Root, archive: FolderArchive, record: InstallRecord, system = SYSTEM, source: EnvMap = process.env): Result<InstallRecord> {
  const { launcher, path } = record;
  if (!isPhysicalPath(path, system)) return err('UNTRUSTED_FILE');
  if (launcher !== undefined) return recordedPlace(resolveLauncher(p, archive, launcher, system), system, source);
  const current = recordedPlace(programIdentity(p, archive, path, system), system, source);
  if (!current.ok) return current;
  return sameExecutable(record, current.value) ? ok(record) : err('UNTRUSTED_FILE');
}

/**
 * Find the first supported program on the safe path. Keep a link next to its checked target.
 * On Windows keep even a direct launcher, so an update can replace the file at the same path.
 */
export function locateProgram(p: Root, archive: FolderArchive, name: string, source: EnvMap, system = SYSTEM): ShellResult<InstallRecord> {
  const dirs = safeSearchDirectories(p, archive, programSearchPath(source, system), system, 'program');
  if (!dirs.ok) return dirs;
  if (system === 'windows') {
    if (name !== 'claude') return err('NOT_FOUND');
    let unsupported = false;
    for (const dir of dirs.value) {
      const found = findOnPath([dir], name, true);
      if (!found.ok) {
        if (found.error.code === 'NOT_FOUND') continue;
        return found;
      }
      if (found.value !== null) {
        const record = resolveLauncher(p, archive, found.value.path, system);
        if (!record.ok) return record;
        const place = windowsProgramPlace(record.value, source);
        if (!place.ok) return place;
        if (place.value) return record;
      }
      unsupported = true;
    }
    return unsupported ? curationErr('CURATION_LAUNCHER') : err('NOT_FOUND');
  }
  const found = findOnPath(dirs.value, name);
  if (!found.ok) return found;
  if (found.value === null) return err('NOT_FOUND');
  const { path, link } = found.value;
  return link ? resolveLauncher(p, archive, path, system) : programIdentity(p, archive, path, system);
}
