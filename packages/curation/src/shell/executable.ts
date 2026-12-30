import { dirname } from 'node:path';
import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { isPhysicalPath, pathDirectories, sameExecutable } from '../core/install.js';
import type { InstallRecord } from '../core/install.js';
import { diskIdentity, findOnPath, inspectExecutable, launcherTarget, physicalPath } from './fsguard.js';
import type { ArchivePort } from './ports.js';

/** The search for a program needs only the root of the project, so it can run before the project has a record. */
type Root = Pick<ProjectRef, 'root'>;

/** The archive call that names the folders of a project: its root and each linked worktree. */
export type FolderArchive = Pick<ArchivePort, 'projectFolders'>;

// This file looks at files outside the project, so the project path guards of the archive do not apply to them.
// The checks are the owner, the type, the mode and the identity of one file, never its content.

/** The separator of the folders in a search path value. */
const PATH_SEPARATOR = ':';

/** The most paths, the given one and those above it, that one check looks at. A deeper path is not safe. */
const MAX_DEPTH = 256;

/**
 * The same port, which asks for the folders of each root one time and keeps the answer, a failure too. A command and
 * a worker run are one process each, so Git runs one time in each.
 */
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

/**
 * Is the physical path `path` outside every folder of the project? A folder counts by its device and inode, so the
 * path and each folder above it are compared: another case of letters or another name of a folder does not pass. A
 * path that can not be checked is not outside. A failure means that the folders of the project are not known.
 */
function outsideProject(p: Root, archive: FolderArchive, path: string): Result<boolean> {
  const folders = archive.projectFolders(p.root);
  if (!folders.ok) return folders;
  const project = new Set<string>();
  for (const folder of folders.value) {
    const identity = diskIdentity(folder);
    if (!identity.ok) return identity;
    // A worktree whose folder is gone holds nothing.
    if (identity.value !== undefined) project.add(identity.value);
  }
  let current = path;
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    const identity = diskIdentity(current);
    if (!identity.ok || (identity.value !== undefined && project.has(identity.value))) return ok(false);
    const parent = dirname(current);
    if (parent === current) return ok(true);
    current = parent;
  }
  return ok(false);
}

/** `UNTRUSTED_FILE` for a path that is not outside the project. */
export function checkOutside(p: Root, archive: FolderArchive, path: string): Result<void> {
  const outside = outsideProject(p, archive, path);
  if (!outside.ok) return outside;
  return outside.value ? ok(undefined) : err('UNTRUSTED_FILE');
}

/**
 * The folders of a search path value that curation may search or hand to a child, in order. The project is under the
 * control of the repo, so a folder is kept only when it is absolute, resolves, and its physical path lies outside each
 * folder of the project. A relative, empty, missing or project folder is dropped, and so is a link that leads into the
 * project. The entry text stays as it was given. At most `MAX_PATH_DIRECTORIES` entries are read.
 */
export function safeSearchDirectories(p: Root, archive: FolderArchive, value: string | undefined): Result<readonly string[]> {
  const kept: string[] = [];
  for (const dir of pathDirectories(value)) {
    const physical = physicalPath(dir);
    if (!physical.ok) continue;
    const outside = outsideProject(p, archive, physical.value);
    if (!outside.ok) return outside;
    if (outside.value) kept.push(dir);
  }
  return ok(kept);
}

/**
 * The search path value that a `claude` child gets: the safe folders of `value`, joined. No safe folder is
 * `UNTRUSTED_FILE`, because an empty value would make the child search its working folder.
 */
export function safeSearchPath(p: ProjectRef, archive: FolderArchive, value: string | undefined): Result<string> {
  const dirs = safeSearchDirectories(p, archive, value);
  if (!dirs.ok) return dirs;
  return dirs.value.length === 0 ? err('UNTRUSTED_FILE') : ok(dirs.value.join(PATH_SEPARATOR));
}

/**
 * The config folder that a `claude` child gets, as its physical path, or `undefined` when it must stay out. The value
 * must be an absolute path in normal form (no empty, `.` or `..` part) that resolves to a folder outside the project.
 * A value that fails is left out and never refuses the call.
 */
export function safeConfigDirectory(p: ProjectRef, archive: FolderArchive, value: string | undefined): string | undefined {
  if (!isPhysicalPath(value)) return undefined;
  const physical = physicalPath(value);
  return physical.ok && checkOutside(p, archive, physical.value).ok ? physical.value : undefined;
}

/**
 * The identity of the executable at a physical path: a regular file that lies outside the project, that this user
 * or root owns, and that the group and other accounts cannot write. The file is never opened or read.
 */
export function executableIdentity(p: Root, archive: FolderArchive, path: string): Result<InstallRecord> {
  if (!isPhysicalPath(path)) return err('UNTRUSTED_FILE');
  const outside = checkOutside(p, archive, path);
  if (!outside.ok) return outside;
  const stat = inspectExecutable(path);
  return stat.ok ? ok({ path, dev: stat.value.dev.toString(), ino: stat.value.ino.toString() }) : stat;
}

/** Check an absolute launcher outside the project. Apply the executable mode and type checks to its target. */
export function resolveLauncher(p: Root, archive: FolderArchive, launcher: string): Result<InstallRecord> {
  if (!isPhysicalPath(launcher)) return err('UNTRUSTED_FILE');
  const outside = checkOutside(p, archive, launcher);
  if (!outside.ok) return outside;
  const target = launcherTarget(launcher);
  if (!target.ok) return target;
  const current = executableIdentity(p, archive, target.value);
  return current.ok ? ok({ ...current.value, launcher }) : current;
}

/**
 * Check the executable of a record. If it names a launcher, check the current target of that. Otherwise, the file must
 * match the stored path, device and inode. A file system can reuse a deleted inode. The type, owner and mode checks
 * apply in both cases.
 */
export function checkRecorded(p: ProjectRef, archive: FolderArchive, record: InstallRecord): Result<InstallRecord> {
  const { launcher, path } = record;
  if (launcher !== undefined) return resolveLauncher(p, archive, launcher);
  const current = executableIdentity(p, archive, path);
  if (!current.ok) return current;
  return sameExecutable(record, current.value) ? ok(record) : err('UNTRUSTED_FILE');
}

/** Find the first entry of a program on the safe search path. Keep a symbolic link next to its checked target. */
export function locateProgram(
  p: Root, archive: FolderArchive, name: string, searchPath: string | undefined,
): Result<InstallRecord> {
  const dirs = safeSearchDirectories(p, archive, searchPath);
  if (!dirs.ok) return dirs;
  const found = findOnPath(dirs.value, name);
  if (!found.ok) return found;
  const { path, link } = found.value;
  return link ? resolveLauncher(p, archive, path) : executableIdentity(p, archive, path);
}
