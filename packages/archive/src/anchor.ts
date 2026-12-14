import { join } from 'node:path';
import { err, ok, parseAnchorSiblingName } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { atomicWrite, readPrivate, removePrivate } from './fsx.js';
import { checkCommonDirFile, checkWriterFiles } from './guards.js';
import { recheckProject } from './project.js';

const MAX_BYTES = 4 * 1024;

function siblingPath(p: ProjectRef, name: unknown): Result<string> {
  const parsed = parseAnchorSiblingName(name);
  if (!parsed.ok) return parsed;
  const location = recheckProject(p);
  if (!location.ok) return location;
  if (location.value.commonDir === null) return err('NO_ANCHOR');
  const guard = checkCommonDirFile(location.value, parsed.value);
  return guard.ok ? ok(join(location.value.commonDir, parsed.value)) : guard;
}

export function writeAnchorSibling(p: ProjectRef, name: unknown, bytes: Uint8Array): Result<void> {
  if (!(bytes instanceof Uint8Array)) return err('BAD_INPUT');
  if (bytes.byteLength > MAX_BYTES) return err('INPUT_TOO_LARGE');
  const path = siblingPath(p, name);
  if (!path.ok) return path;
  const guard = checkWriterFiles(p);
  return guard.ok ? atomicWrite(path.value, bytes) : guard;
}

export function readAnchorSibling(p: ProjectRef, name: unknown): Result<Buffer> {
  const path = siblingPath(p, name);
  return path.ok ? readPrivate(path.value, MAX_BYTES) : path;
}

export function removeAnchorSibling(p: ProjectRef, name: unknown): Result<void> {
  const path = siblingPath(p, name);
  if (!path.ok) return path;
  const guard = checkWriterFiles(p);
  return guard.ok ? removePrivate(path.value) : guard;
}
