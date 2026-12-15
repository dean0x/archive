import { join } from 'node:path';
import { types } from 'node:util';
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

export function writeAnchorSibling(p: ProjectRef, name: string, bytes: Uint8Array): Result<void> {
  if (!types.isUint8Array(bytes)) return err('BAD_INPUT');
  // Use the built-in getter, not a property that a caller can override.
  const length: unknown = Reflect.get(Uint8Array.prototype, 'byteLength', bytes);
  if (typeof length !== 'number') return err('BAD_INPUT');
  if (length > MAX_BYTES) return err('INPUT_TOO_LARGE');
  const copy = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) copy[i] = bytes[i] ?? 0;
  const path = siblingPath(p, name);
  if (!path.ok) return path;
  const guard = checkWriterFiles(p);
  return guard.ok ? atomicWrite(path.value, copy) : guard;
}

export function readAnchorSibling(p: ProjectRef, name: unknown): Result<Buffer> {
  const path = siblingPath(p, name);
  return path.ok ? readPrivate(path.value, MAX_BYTES) : path;
}

export function removeAnchorSibling(p: ProjectRef, name: string): Result<void> {
  const path = siblingPath(p, name);
  if (!path.ok) return path;
  const guard = checkWriterFiles(p);
  return guard.ok ? removePrivate(path.value) : guard;
}
