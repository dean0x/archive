import { join } from 'node:path';
import { err, ok, parseState } from '@internal/contract';
import type { ArchiveState, ProjectRef, Result } from '@internal/contract';
import { atomicWrite } from '../fsx.js';
import { guardPath } from '../guards.js';
import { readJsonRecord } from './jsonl.js';
import { STATE_PATH } from './paths.js';

const MAX_STATE_BYTES = 4 * 1024 * 1024;

export function readState(p: ProjectRef): Result<ArchiveState> {
  return readJsonRecord(p, STATE_PATH, MAX_STATE_BYTES, parseState);
}

/** Replace the state under the main lock. */
export function writeState(p: ProjectRef, state: ArchiveState): Result<void> {
  const guard = guardPath(p, STATE_PATH, 'write');
  if (!guard.ok) return guard;
  const parsed = parseState(state);
  if (!parsed.ok) return parsed;
  const bytes = `${JSON.stringify(parsed.value)}\n`;
  if (Buffer.byteLength(bytes) > MAX_STATE_BYTES) return err('INPUT_TOO_LARGE');
  return atomicWrite(join(p.root, STATE_PATH), bytes);
}

export function readPublished(p: ProjectRef): Result<number> {
  const state = readState(p);
  return state.ok ? ok(state.value.published) : state;
}
