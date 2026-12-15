import { join } from 'node:path';
import { err, ok, parseSrc } from '@internal/contract';
import type { ProjectRef, Result, SourceOffsets } from '@internal/contract';
import { atomicWrite } from '../fsx.js';
import { guardPath } from '../guards.js';
import { readJsonRecord } from './jsonl.js';
import type { SessionPaths } from './paths.js';

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;

/** An absent file gives `undefined`: the session has no offsets yet. */
export function readSource(p: ProjectRef, paths: SessionPaths): Result<SourceOffsets | undefined> {
  const source = readJsonRecord(p, paths.source, MAX_SOURCE_BYTES, parseSrc);
  if (source.ok) return source;
  return source.error.code === 'NOT_FOUND' ? ok(undefined) : source;
}

/** Replace the offsets under the main lock. The month folder exists once the header exists. */
export function writeSource(p: ProjectRef, paths: SessionPaths, input: SourceOffsets): Result<void> {
  const source = parseSrc(input);
  if (!source.ok) return source;
  const guard = guardPath(p, paths.source, 'write');
  if (!guard.ok) return guard;
  const bytes = `${JSON.stringify(source.value)}\n`;
  if (Buffer.byteLength(bytes) > MAX_SOURCE_BYTES) return err('INPUT_TOO_LARGE');
  return atomicWrite(join(p.root, paths.source), bytes);
}
