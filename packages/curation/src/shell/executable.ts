import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { isInside, isPhysicalPath, pathDirectories, sameExecutable } from '../core/install.js';
import type { InstallRecord } from '../core/install.js';
import { findOnPath, inspectExecutable, launcherTarget, physicalPath } from './fsguard.js';

/** The search for a program needs only the root of the project, so it can run before the project has a record. */
type Root = Pick<ProjectRef, 'root'>;

// This file looks at files outside the project, so the project path guards of the archive do not apply to them.
// The checks are the owner, the type, the mode and the identity of one file, never its content.

/** The separator of the folders in a search path value. */
const PATH_SEPARATOR = ':';

/** True when `path` resolves to a physical path outside the project. A path that does not resolve is not safe. */
function resolvesOutside(p: Root, path: string): boolean {
  const physical = physicalPath(path);
  return physical.ok && !isInside(p.root, physical.value);
}

/**
 * The folders of a search path value that curation may search or hand to a child, in order. The project is under the
 * control of the repo, so a folder is kept only when it is absolute, resolves, and its physical path lies outside the
 * project. A relative, empty, missing or project folder is dropped, and so is a link that leads into the project. The
 * entry text stays as it was given. At most `MAX_PATH_DIRECTORIES` entries are read.
 */
export function safeSearchDirectories(p: Root, value: string | undefined): readonly string[] {
  return pathDirectories(value).filter(dir => resolvesOutside(p, dir));
}

/**
 * The search path value that a `claude` child gets: the safe folders of `value`, joined. No safe folder is
 * `UNTRUSTED_FILE`, because an empty value would make the child search its working folder.
 */
export function safeSearchPath(p: ProjectRef, value: string | undefined): Result<string> {
  const dirs = safeSearchDirectories(p, value);
  return dirs.length === 0 ? err('UNTRUSTED_FILE') : ok(dirs.join(PATH_SEPARATOR));
}

/**
 * The config folder that a `claude` child gets, as its physical path, or `undefined` when it must stay out. The value
 * must be an absolute path in normal form (no empty, `.` or `..` part) that resolves to a folder outside the project.
 * A value that fails is left out and never refuses the call.
 */
export function safeConfigDirectory(p: ProjectRef, value: string | undefined): string | undefined {
  if (!isPhysicalPath(value)) return undefined;
  const physical = physicalPath(value);
  return physical.ok && !isInside(p.root, physical.value) ? physical.value : undefined;
}

/**
 * The identity of the executable at a physical path: a regular file that lies outside the project, that this user
 * or root owns, and that the group and other accounts cannot write. The file is never opened or read.
 */
export function executableIdentity(p: Root, path: string): Result<InstallRecord> {
  if (!isPhysicalPath(path) || isInside(p.root, path)) return err('UNTRUSTED_FILE');
  const stat = inspectExecutable(path);
  return stat.ok ? ok({ path, dev: stat.value.dev.toString(), ino: stat.value.ino.toString() }) : stat;
}

/** Check an absolute launcher outside the project. Apply the executable mode and type checks to its target. */
export function resolveLauncher(p: Root, launcher: string): Result<InstallRecord> {
  if (!isPhysicalPath(launcher) || isInside(p.root, launcher)) return err('UNTRUSTED_FILE');
  const target = launcherTarget(launcher);
  if (!target.ok) return target;
  const current = executableIdentity(p, target.value);
  return current.ok ? ok({ ...current.value, launcher }) : current;
}

/**
 * Check the executable of a record. If it names a launcher, check the current target of that. Otherwise, the file must
 * match the stored path, device and inode. A file system can reuse a deleted inode. The type, owner and mode checks
 * apply in both cases.
 */
export function checkRecorded(p: ProjectRef, record: InstallRecord): Result<InstallRecord> {
  const { launcher, path } = record;
  if (launcher !== undefined) return resolveLauncher(p, launcher);
  const current = executableIdentity(p, path);
  if (!current.ok) return current;
  return sameExecutable(record, current.value) ? ok(record) : err('UNTRUSTED_FILE');
}

/** Find the first entry of a program on the safe search path. Keep a symbolic link next to its checked target. */
export function locateProgram(p: Root, name: string, searchPath: string | undefined): Result<InstallRecord> {
  const found = findOnPath(safeSearchDirectories(p, searchPath), name);
  if (!found.ok) return found;
  const { path, link } = found.value;
  return link ? resolveLauncher(p, path) : executableIdentity(p, path);
}
