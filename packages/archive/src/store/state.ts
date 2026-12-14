import { ok, parseState } from '@internal/contract';
import type { ArchiveState, ProjectRef, Result } from '@internal/contract';
import { readJsonRecord } from './jsonl.js';
import { STATE_PATH } from './paths.js';

const MAX_STATE_BYTES = 4 * 1024 * 1024;

export function readState(p: ProjectRef): Result<ArchiveState> {
  return readJsonRecord(p, STATE_PATH, MAX_STATE_BYTES, parseState);
}

export function readPublished(p: ProjectRef): Result<number> {
  const state = readState(p);
  return state.ok ? ok(state.value.published) : state;
}
