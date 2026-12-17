import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { MAINTENANCE_HOLD_MS } from '../deadline.js';
import { removePrivate, renamePrivate } from '../fsx.js';
import { withLock, withMaintLock } from '../lock.js';
import { indexPath } from '../store/paths.js';
import { removeStaleIndexFiles } from '../store/repair.js';
import { readState, writeState } from '../store/state.js';
import { LOCK_WAIT_MS } from '../store/writer.js';
import { guardIndexFiles } from './db.js';
import { buildStagingIndex, discardStaging } from './rebuild.js';
import type { MaintenanceHold, StagedIndex } from './rebuild.js';

/** A build that the record outran is built again at most this many times (contract 2.5). */
export const MAX_ATTEMPTS = 3;

/** Points of a replacement where a test observes the disk or stops the run. */
export const GENERATION_STEPS = ['sampled', 'built', 'rename', 'state', 'unlink'] as const;
export type GenerationStep = (typeof GENERATION_STEPS)[number];

export interface PublishOptions {
  /** Called before each step. */
  readonly onStep?: (step: GenerationStep) => void;
}

export interface ReplaceOptions extends PublishOptions {
  /** Sessions left out of the new index, besides the tombstoned ones. */
  readonly exclude?: ReadonlySet<string>;
}

/** The generations that a build starts from. */
export interface Sample {
  readonly gen_record: number;
  readonly index_gen: number;
}

/**
 * Run a maintenance operation. It holds `maint.db` with zero wait, so a second run gives `LOCK_BUSY`. The hold is the
 * proof that a staging file may be made.
 */
export function withMaintenance<T>(p: ProjectRef, run: (hold: MaintenanceHold) => Result<T>): Result<T> {
  return withMaintLock(p, () => run({} as MaintenanceHold));
}

/** Read the generations in a short hold of the main lock, so they match the data on disk (contract 2.5). */
export function sampleGenerations(p: ProjectRef): Result<Sample> {
  return withLock(p, LOCK_WAIT_MS, MAINTENANCE_HOLD_MS, () => {
    const state = readState(p);
    return state.ok ? ok({ gen_record: state.value.gen_record, index_gen: state.value.index_gen }) : state;
  });
}

function removeOldGeneration(p: ProjectRef, generation: number): void {
  const old = indexPath(generation);
  if (!old.ok) return;
  // A file that fails its guard stays: the end-of-run cleanup counts it and the user removes it.
  if (!guardIndexFiles(p, old.value, 'write').ok) return;
  for (const name of [old.value, old.value + NAMES.journalSuffix]) removePrivate(join(p.root, name));
}

/**
 * Publish a staged index under the main lock, which the caller holds (contract 5.4): the staging file takes the name
 * `index-<gen+1>.db`, then `index_gen` is written in `state.json`, then the old file and its journal go. No other
 * order exists, so a crash leaves a file that the next cleanup removes and never an `index_gen` without its file.
 * It publishes only if the generations are the sampled ones.
 */
export function publishLocked(p: ProjectRef, staged: StagedIndex, sample: Sample, options: PublishOptions = {}): Result<number> {
  const state = readState(p);
  if (!state.ok) return state;
  const { gen_record, index_gen } = state.value;
  if (gen_record !== sample.gen_record || index_gen !== sample.index_gen) return err('CONCURRENT_CHANGE');
  if (staged.generation !== index_gen + 1 || !Number.isSafeInteger(staged.generation)) return err('BAD_INPUT');
  const target = indexPath(staged.generation);
  if (!target.ok) return target;
  const guard = guardIndexFiles(p, target.value, 'write');
  if (!guard.ok) return guard;
  const staging = guardIndexFiles(p, staged.relPath, 'write');
  if (!staging.ok) return staging;
  options.onStep?.('rename');
  const moved = renamePrivate(join(p.root, staged.relPath), join(p.root, target.value));
  if (!moved.ok) return moved;
  options.onStep?.('state');
  const written = writeState(p, { ...state.value, index_gen: staged.generation });
  if (!written.ok) return written;
  options.onStep?.('unlink');
  removeOldGeneration(p, index_gen);
  return ok(staged.generation);
}

/** Take the main lock, then `publishLocked`. */
export function publishStaged(p: ProjectRef, staged: StagedIndex, sample: Sample, options: PublishOptions = {}): Result<number> {
  return withLock(p, LOCK_WAIT_MS, MAINTENANCE_HOLD_MS, () => publishLocked(p, staged, sample, options));
}

function attempts(p: ProjectRef, hold: MaintenanceHold, options: ReplaceOptions): Result<{ readonly generation: number }> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const sample = sampleGenerations(p);
    if (!sample.ok) return sample;
    options.onStep?.('sampled');
    const staged = buildStagingIndex(p, hold, {
      generation: sample.value.index_gen + 1, ...(options.exclude === undefined ? {} : { exclude: options.exclude }),
    });
    if (!staged.ok) return staged;
    options.onStep?.('built');
    const published = publishStaged(p, staged.value, sample.value, options);
    if (published.ok) return ok({ generation: published.value });
    discardStaging(p, staged.value.relPath);
    if (published.error.code !== 'CONCURRENT_CHANGE') return published;
  }
  return err('LOCK_BUSY');
}

/**
 * Build a new index generation from the record and publish it (contract 5.4). A maintenance run: it takes `maint.db`
 * with zero wait (else `LOCK_BUSY`) and holds it to the end. It samples the generations, builds outside the main
 * lock, and publishes if they are unchanged; else it builds again, at most 3 times, then gives `LOCK_BUSY`. At the
 * end, while it still holds `maint.db`, it deletes the staging files, the other generations and their journals.
 * The result is ok only after that cleanup.
 */
export function replaceIndex(p: ProjectRef, options: ReplaceOptions = {}): Result<{ readonly generation: number }> {
  return withMaintenance(p, hold => {
    const replaced = attempts(p, hold, options);
    const cleaned = removeStaleIndexFiles(p);
    if (!replaced.ok) return replaced;
    return cleaned.ok ? replaced : cleaned;
  });
}

