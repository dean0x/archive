import { storePath } from '../guards.js';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { MAINTENANCE_HOLD_MS } from '../deadline.js';
import { removePrivate, renamePrivate } from '../fsx.js';
import { withLock, withMaintLock, withMaintLockAsync } from '../lock.js';
import { indexPath } from '../store/paths.js';
import { removeStaleIndexFiles } from '../store/repair.js';
import type { StagingCleanup } from '../store/repair.js';
import { readState, readStateOrNew, writeState } from '../store/state.js';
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
  readonly gen_feedback: number;
  readonly index_gen: number;
}

/**
 * Run a maintenance operation. It holds `maint.db` with zero wait, so a second run gives `LOCK_BUSY`. The hold is the
 * proof that a staging file may be made.
 */
export function withMaintenance<T>(p: ProjectRef, run: (hold: MaintenanceHold) => Result<T>): Result<T> {
  return withMaintLock(p, () => run({} as MaintenanceHold));
}

/**
 * The result of a run after its cleanup. The error of the run comes first, then an error of the cleanup. A stale index
 * file that fails its guard stays on disk and can still hold removed text, so the run gives `UNTRUSTED_FILE` for it,
 * as a forget does for a session file that stays.
 */
function afterCleanup<T>(result: Result<T>, cleaned: Result<StagingCleanup>): Result<T> {
  if (!result.ok) return result;
  if (!cleaned.ok) return cleaned;
  return cleaned.value.untrusted > 0 ? err('UNTRUSTED_FILE') : result;
}

/**
 * A maintenance run (contract 2.5): `withMaintenance`, and at the end, while it still holds `maint.db`, the cleanup
 * of staging files, old generations and their journals. The result is ok only after the cleanup, and only if no stale
 * index file stays.
 */
export function runMaintenance<T>(p: ProjectRef, run: (hold: MaintenanceHold) => Result<T>, isCurrent?: () => boolean): Result<T> {
  return withMaintenance(p, hold => {
    if (isCurrent?.() === false) return err('NOT_ACTIVE');
    const result = run(hold);
    if (isCurrent?.() === false) return err('NOT_ACTIVE');
    return afterCleanup(result, removeStaleIndexFiles(p));
  });
}

/**
 * `runMaintenance` for a run that waits on the redaction runner. `maint.db` stays held across the waits, and the main
 * lock is taken only in the short synchronous steps.
 */
export function runMaintenanceAsync<T>(p: ProjectRef, run: (hold: MaintenanceHold) => Promise<Result<T>>): Promise<Result<T>> {
  return withMaintLockAsync(p, async () => {
    const result = await run({} as MaintenanceHold);
    return afterCleanup(result, removeStaleIndexFiles(p));
  });
}

/**
 * Read the generations in a short hold of the main lock, so they match the data on disk (contract 2.5). A project
 * that has captured nothing has no `state.json` yet: the sample makes it, with its key, as the first writer does.
 */
export function sampleGenerations(p: ProjectRef): Result<Sample> {
  return withLock(p, LOCK_WAIT_MS, MAINTENANCE_HOLD_MS, () => {
    const loaded = readStateOrNew(p);
    if (!loaded.ok) return loaded;
    if (!loaded.value.stored) {
      const stored = writeState(p, loaded.value.state);
      if (!stored.ok) return stored;
    }
    const { gen_record, gen_feedback, index_gen } = loaded.value.state;
    return ok({ gen_record, gen_feedback, index_gen });
  });
}

export interface PreparedPublish<Prepared, Published> {
  /** Build the new data from what is on disk after the sample. It holds no lock. */
  readonly prepare: (sample: Sample) => Result<Prepared>;
  /**
   * Take the main lock, check that the generations are the sampled ones and publish. A sample that the record outran
   * gives `CONCURRENT_CHANGE`, with nothing written.
   */
  readonly publish: (prepared: Prepared, sample: Sample) => Result<Published>;
  /** Remove what `prepare` made, for a prepared value that was not published. */
  readonly discard: (prepared: Prepared) => void;
  readonly onStep?: (step: GenerationStep) => void;
}

/**
 * The sample, prepare, publish cycle of contract 2.5 for a caller that holds `maint.db`. A publish that finds a changed
 * generation prepares again, at most 3 times, then gives `LOCK_BUSY`.
 */
export function prepareAndPublish<Prepared, Published>(p: ProjectRef, steps: PreparedPublish<Prepared, Published>): Result<Published> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const sample = sampleGenerations(p);
    if (!sample.ok) return sample;
    steps.onStep?.('sampled');
    const prepared = steps.prepare(sample.value);
    if (!prepared.ok) return prepared;
    steps.onStep?.('built');
    const published = steps.publish(prepared.value, sample.value);
    if (published.ok) return published;
    steps.discard(prepared.value);
    if (published.error.code !== 'CONCURRENT_CHANGE') return published;
  }
  return err('LOCK_BUSY');
}

/** `prepareAndPublish` for a `prepare` that waits on the redaction runner. */
export async function prepareAndPublishAsync<Prepared, Published>(
  p: ProjectRef, steps: Omit<PreparedPublish<Prepared, Published>, 'prepare'> & {
    readonly prepare: (sample: Sample) => Promise<Result<Prepared>>;
  },
): Promise<Result<Published>> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const sample = sampleGenerations(p);
    if (!sample.ok) return sample;
    steps.onStep?.('sampled');
    const prepared = await steps.prepare(sample.value);
    if (!prepared.ok) return prepared;
    steps.onStep?.('built');
    const published = steps.publish(prepared.value, sample.value);
    if (published.ok) return published;
    steps.discard(prepared.value);
    if (published.error.code !== 'CONCURRENT_CHANGE') return published;
  }
  return err('LOCK_BUSY');
}

function removeOldGeneration(p: ProjectRef, generation: number): void {
  const old = indexPath(generation);
  if (!old.ok) return;
  // A file that fails its guard stays: the end-of-run cleanup counts it and the run gives `UNTRUSTED_FILE`, so the user removes it.
  if (!guardIndexFiles(p, old.value, 'write').ok) return;
  for (const name of [old.value, old.value + NAMES.journalSuffix]) removePrivate(storePath(p, name));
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
  const moved = renamePrivate(storePath(p, staged.relPath), storePath(p, target.value));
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

/**
 * Build a new index generation from the record and publish it, for a caller that holds `maint.db`: sample, build
 * outside the main lock, publish if the generations are unchanged, else build again (contract 5.4).
 */
export function rebuildIndex(p: ProjectRef, hold: MaintenanceHold, options: ReplaceOptions = {}): Result<{ readonly generation: number }> {
  const published = prepareAndPublish(p, {
    prepare: sample => buildStagingIndex(p, hold, {
      generation: sample.index_gen + 1, ...(options.exclude === undefined ? {} : { exclude: options.exclude }),
    }),
    publish: (staged, sample) => publishStaged(p, staged, sample, options),
    discard: staged => discardStaging(p, staged.relPath),
    ...(options.onStep === undefined ? {} : { onStep: options.onStep }),
  });
  return published.ok ? ok({ generation: published.value }) : published;
}

/**
 * A maintenance run that builds a new index generation from the record and publishes it (contract 5.4). It takes
 * `maint.db` with zero wait (else `LOCK_BUSY`) and holds it to the end. At the end, while it still holds `maint.db`,
 * it deletes the staging files, the other generations and their journals. The result is ok only after that cleanup,
 * and `UNTRUSTED_FILE` if a file that fails its guard stays.
 */
export function replaceIndex(p: ProjectRef, options: ReplaceOptions = {}): Result<{ readonly generation: number }> {
  return runMaintenance(p, hold => rebuildIndex(p, hold, options));
}

