import { realpathSync } from 'node:fs';
import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { CLAUDE_COMMAND, isInside, isPhysicalPath, pathDirectories } from '../core/install.js';
import type { InstallRecord } from '../core/install.js';
import { findOnPath, inspectExecutable } from './fsguard.js';

// This file looks at files outside the project, so the project path guards of the archive do not apply to them.
// The checks are the owner, the type, the mode and the identity of one file, never its content.

/** The separator of the folders in a search path value. */
const PATH_SEPARATOR = ':';

/** True when `path` resolves to a physical path outside the project. A path that does not resolve is not safe. */
function resolvesOutside(p: ProjectRef, path: string): boolean {
  try {
    return !isInside(p.root, realpathSync(path));
  } catch {
    return false;
  }
}

/**
 * The folders of a search path value that curation may search or hand to a child, in order. The project is under the
 * control of the repo, so a folder is kept only when it is absolute, resolves, and its physical path lies outside the
 * project. A relative, empty, missing or project folder is dropped, and so is a link that leads into the project. The
 * entry text stays as it was given. At most `MAX_PATH_DIRECTORIES` entries are read.
 */
export function safeSearchDirectories(p: ProjectRef, value: string | undefined): readonly string[] {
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
  try {
    const physical = realpathSync(value);
    return isInside(p.root, physical) ? undefined : physical;
  } catch {
    return undefined;
  }
}

/**
 * The identity of the executable at a physical path: a regular file that lies outside the project, that this user
 * or root owns, and that the group and other accounts cannot write. The file is never opened or read.
 */
export function executableIdentity(p: ProjectRef, path: string): Result<InstallRecord> {
  if (!isPhysicalPath(path) || isInside(p.root, path)) return err('UNTRUSTED_FILE');
  const stat = inspectExecutable(path);
  return stat.ok ? ok({ path, dev: stat.value.dev.toString(), ino: stat.value.ino.toString() }) : stat;
}

/**
 * The `claude` file that a shell would run for this search path value, read through `safeSearchDirectories`: the
 * first safe folder that holds an entry of that name decides, and the entry must pass `executableIdentity`. No entry
 * is `NOT_FOUND`.
 */
export function locateClaude(p: ProjectRef, searchPath: string | undefined): Result<InstallRecord> {
  const found = findOnPath(safeSearchDirectories(p, searchPath), CLAUDE_COMMAND);
  return found.ok ? executableIdentity(p, found.value) : found;
}
