import { randomBytes } from 'node:crypto';
import { err, ok, parseState } from '@internal/contract';
import type { ArchiveState, ProjectRef, Result } from '@internal/contract';
import { atomicWrite } from '../fsx.js';
import { guardPath, storePath } from '../guards.js';
import { scanAllHeaders } from './headers.js';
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
  return atomicWrite(storePath(p, STATE_PATH), bytes);
}

export function readPublished(p: ProjectRef): Result<number> {
  const state = readState(p);
  return state.ok ? ok(state.value.published) : state;
}

/** The state of a project that has captured nothing. It holds the HMAC key that the archive writes once. */
export function newState(): Result<ArchiveState> {
  try {
    return ok({
      published: 0, index_gen: 0, gen_record: 0, gen_feedback: 0, strings_redaction_floor: 0,
      hmac_key: randomBytes(32).toString('hex'), last_expiry_at: null, backfill: {}, overflow: null,
    });
  } catch {
    return err('IO_ERROR');
  }
}

/**
 * Call under the main lock. Read the stored state, or make a new one that the caller has not stored yet.
 *
 * Sessions can be stored while `state.json` is gone. So the new `gen_record` is the highest `capture_seq` of a header,
 * and no later raise gives that number or a lower one again. `published` stays 0: readers take each header up to it, and
 * only a publish or the repair at the start says that. A scan that fails gives its error, never a state with a lower
 * number.
 */
export function readStateOrNew(p: ProjectRef): Result<{ readonly state: ArchiveState; readonly stored: boolean }> {
  const state = readState(p);
  if (state.ok) return ok({ state: state.value, stored: true });
  if (state.error.code !== 'NOT_FOUND') return state;
  const headers = scanAllHeaders(p);
  if (!headers.ok) return headers;
  const fresh = newState();
  if (!fresh.ok) return fresh;
  const gen_record = headers.value.reduce((most, header) => Math.max(most, header.capture_seq), 0);
  return ok({ state: { ...fresh.value, gen_record }, stored: false });
}

/**
 * Call under the main lock, before the data of the same hold changes. A new state is stored with its key. It gives the
 * new value, which is above `published` and above each value that an earlier raise gave. So the last `count` values up
 * to it are reserved as `capture_seq` of the headers of this hold: a process that stops before `published` leaves
 * numbers that no later write takes.
 */
export function raiseRecordGeneration(p: ProjectRef, count = 1): Result<number> {
  if (!Number.isSafeInteger(count) || count < 1) return err('BAD_INPUT');
  const current = readStateOrNew(p);
  if (!current.ok) return current;
  const { state } = current.value;
  const gen_record = Math.max(state.published, state.gen_record) + count;
  if (!Number.isSafeInteger(gen_record)) return err('IO_ERROR');
  const written = writeState(p, { ...state, gen_record });
  return written.ok ? ok(gen_record) : written;
}

/**
 * The projects where a write of this process left a header above `published`: a flush or the publish failed. A later
 * publish would pass its number, and readers would then take a session whose files may not be on the disk. So no
 * capture of this process writes there until `repairAtStart` raised `published`. A new process starts with that repair.
 */
const unpublished = new Set<string>();

export function hasUnpublished(p: ProjectRef): boolean {
  return unpublished.has(p.root);
}

/**
 * Call under the main lock, directly after a header got a new `capture_seq`. The mark protects only its own process:
 * another process can publish above the header that is left.
 */
export function markUnpublished(p: ProjectRef): void {
  unpublished.add(p.root);
}

/** Call under the main lock, once no header is above `published`. */
export function clearUnpublished(p: ProjectRef): void {
  unpublished.delete(p.root);
}

/** Call under the main lock. The value of `published` never goes down. */
export function publishCapture(p: ProjectRef, captureSeq: number): Result<void> {
  if (!Number.isSafeInteger(captureSeq) || captureSeq < 1) return err('BAD_INPUT');
  const state = readState(p);
  if (!state.ok) return state;
  return captureSeq > state.value.published ? writeState(p, { ...state.value, published: captureSeq }) : ok(undefined);
}
