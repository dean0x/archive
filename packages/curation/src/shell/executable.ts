import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { CLAUDE_COMMAND, isInside, isPhysicalPath, pathDirectories } from '../core/install.js';
import type { InstallRecord } from '../core/install.js';
import { findOnPath, inspectExecutable } from './fsguard.js';

// This file looks at files outside the project, so the project path guards of the archive do not apply to them.
// The checks are the owner, the type, the mode and the identity of one file, never its content.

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
 * The `claude` file that a shell would run for this search path value: the first folder that holds an entry of that
 * name decides, and the entry must pass `executableIdentity`. No entry is `NOT_FOUND`.
 */
export function locateClaude(p: ProjectRef, searchPath: string | undefined): Result<InstallRecord> {
  const found = findOnPath(pathDirectories(searchPath), CLAUDE_COMMAND);
  return found.ok ? executableIdentity(p, found.value) : found;
}
