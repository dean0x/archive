import { isAbsolute } from 'node:path';
import { err } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { readAnchorSibling as readSibling } from './anchor.js';
import { workFoldersOf } from './git.js';
import { checkClaudeDir as checkSettings, checkWriterFiles, guardPath as checkPath } from './guards.js';
import { recheckProject } from './project.js';

// The public guards (contract section 5). They live apart from the package index, so that a bundle keeps only the
// functions that it calls: a hook path that calls a guard does not take the secret scan with it.

const isRootPath = (root: unknown): boolean =>
  typeof root === 'string' && isAbsolute(root) && !/[\u0000-\u001f\u007f-\u009f]/u.test(root);

export function checkClaudeDir(root: string): Result<void> {
  return isRootPath(root) ? checkSettings(root) : err('BAD_INPUT');
}

/** The root and each linked worktree of the project at `root`. It can start Git. */
export function projectFolders(root: string): Result<readonly string[]> {
  return isRootPath(root) ? workFoldersOf(root) : err('BAD_INPUT');
}

export function guardPath(p: ProjectRef, relPath: string, mode: 'read' | 'write'): Result<void> {
  if (typeof relPath !== 'string' || (mode !== 'read' && mode !== 'write')) return err('BAD_INPUT');
  const project = recheckProject(p);
  if (!project.ok) return project;
  if (mode === 'write') {
    const files = checkWriterFiles(p);
    if (!files.ok) return files;
  }
  return checkPath(p, relPath, mode);
}

export function readAnchorSibling(p: ProjectRef, name: string): Result<Uint8Array> {
  return readSibling(p, name);
}
