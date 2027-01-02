import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { isPhysicalPath, pathDirectories, sameExecutable } from '../core/install.js';
import type { InstallRecord } from '../core/install.js';
import { SYSTEMS, systemOf } from '../core/system.js';
import type { SystemName } from '../core/system.js';
import { diskIdentity, findOnPath, inspectExecutable, launcherTarget, physicalPath } from './fsguard.js';
import type { EnvMap } from './install.js';
import type { ArchivePort } from './ports.js';

/** The search for a program needs only the root of the project, so it can run before the project has a record. */
type Root = Pick<ProjectRef, 'root'>;

/** The archive call that names the folders of a project: its root and each linked worktree. */
export type FolderArchive = Pick<ArchivePort, 'projectFolders'>;

export const SYSTEM = systemOf(process.platform);

/** The most paths, the given one and those above it, that one check looks at. */
const MAX_DEPTH = 256;

/** The same port, with one answer for each root. */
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

/** Compare the path and its parents by file identity, not by name or case. */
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
  const folders = archive.projectFolders(p.root);
  if (!folders.ok) return folders;
  const ids = folderIds(folders.value);
  if (!ids.ok) return ids;
  const inside = inFolders(path, ids.value, system);
  if (!inside.ok && inside.error.code === 'NOT_FOUND') return inside;
  return inside.ok && !inside.value ? ok(undefined) : err('UNTRUSTED_FILE');
}

export const programMissing = (code: string): boolean => code === 'NOT_FOUND' || code === 'CURATION_LAUNCHER';

/** The search path of the parent. A Windows environment can spell the name `Path`. */
export const programSearchPath = (source: EnvMap, system = SYSTEM): string | undefined =>
  source.PATH ?? (system === 'windows' ? source.Path : undefined);

/** The absolute search folders that resolve and are outside the project. */
export function safeSearchDirectories(p: Root, archive: FolderArchive, value: string | undefined, system = SYSTEM): Result<readonly string[]> {
  const kept: string[] = [];
  for (const dir of pathDirectories(value, system)) {
    const physical = physicalPath(dir, system === 'windows');
    if (!physical.ok || (system === 'windows' && (!isPhysicalPath(physical.value, system) || physical.value.includes(';')))) continue;
    const folders = archive.projectFolders(p.root);
    if (!folders.ok) return folders;
    const ids = folderIds(folders.value);
    if (!ids.ok) return ids;
    const inside = inFolders(physical.value, ids.value, system);
    if (inside.ok && !inside.value) kept.push(system === 'windows' ? physical.value : dir);
  }
  return ok(kept);
}

/** No safe search folder refuses the call, so a child does not search its working folder. */
export function safeSearchPath(p: Root, archive: FolderArchive, value: string | undefined, system = SYSTEM): Result<string> {
  const dirs = safeSearchDirectories(p, archive, value, system);
  if (!dirs.ok) return dirs;
  return dirs.value.length === 0 ? err('UNTRUSTED_FILE') : ok(dirs.value.join(SYSTEMS[system].separator));
}

/** The physical path of the configured folder, or `undefined` when it must stay out. */
export function safeConfigDirectory(p: Root, archive: FolderArchive, value: string | undefined, system = SYSTEM): string | undefined {
  if (!isPhysicalPath(value, system)) return undefined;
  const physical = physicalPath(value, system === 'windows');
  if (!physical.ok || (system === 'windows' && !isPhysicalPath(physical.value, system))) return undefined;
  return checkOutside(p, archive, physical.value, system).ok ? physical.value : undefined;
}

/** The configured places that can hold a Windows program. */
export function windowsProgramFolders(source: EnvMap, home = homedir()): readonly string[] {
  return [home, source.ProgramFiles, source['ProgramFiles(x86)'], source.ProgramW6432]
    .filter(path => isPhysicalPath(path, 'windows'));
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

/** Check the file that a path names before it can become a record. */
export function executableIdentity(p: Root, archive: FolderArchive, path: string, system = SYSTEM): Result<InstallRecord> {
  return recordedPlace(programIdentity(p, archive, path, system), system, process.env);
}

function resolveLauncher(p: Root, archive: FolderArchive, launcher: string, system: SystemName): Result<InstallRecord> {
  if (!isPhysicalPath(launcher, system)) return err('UNTRUSTED_FILE');
  const outside = checkOutside(p, archive, launcher, system);
  if (!outside.ok) return outside;
  const target = launcherTarget(launcher, system === 'windows');
  if (!target.ok) return target;
  const current = programIdentity(p, archive, target.value, system);
  return current.ok ? ok({ ...current.value, launcher }) : current;
}

/** Recheck the launcher, or the physical file and its stored identity when a record has no launcher. */
export function checkRecorded(p: Root, archive: FolderArchive, record: InstallRecord, system = SYSTEM, source: EnvMap = process.env): Result<InstallRecord> {
  const { launcher, path } = record;
  if (!isPhysicalPath(path, system)) return err('UNTRUSTED_FILE');
  if (launcher !== undefined) return recordedPlace(resolveLauncher(p, archive, launcher, system), system, source);
  const current = recordedPlace(programIdentity(p, archive, path, system), system, source);
  if (!current.ok) return current;
  return sameExecutable(record, current.value) ? ok(record) : err('UNTRUSTED_FILE');
}

/** Find the first program. On Windows, keep its launcher so an update can replace the file. */
export function locateProgram(p: Root, archive: FolderArchive, name: string, source: EnvMap, system = SYSTEM): ShellResult<InstallRecord> {
  const dirs = safeSearchDirectories(p, archive, programSearchPath(source, system), system);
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
