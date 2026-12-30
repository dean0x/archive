import { isDeepStrictEqual } from 'node:util';
import { HELD_DIGESTS_MAX, err, ok, parseSessionId } from '@internal/contract';
import type { HeldLine, ProjectRef, Result, SessionId } from '@internal/contract';
import { firstDigests, selectForget } from './agents/copies.js';
import type { ForgetSelection } from './agents/copies.js';
import { MAINTENANCE_HOLD_MS } from './deadline.js';
import type { Deadline } from './deadline.js';
import { discardStaging, buildStagingIndex } from './index/rebuild.js';
import type { StagedIndex } from './index/rebuild.js';
import { prepareAndPublish, publishLocked, runMaintenance } from './index/generation.js';
import type { GenerationStep, Sample } from './index/generation.js';
import { withLock } from './lock.js';
import { appendHeld } from './store/held.js';
import { removeSessionFiles } from './store/repair.js';
import { raiseRecordGeneration, readState } from './store/state.js';
import { appendTombstone, readTombstones } from './store/tombstones.js';
import { LOCK_WAIT_MS, timeLeft } from './store/writer.js';

/** One call forgets at most this many sessions, so the hold deadline can cover the tombstone appends. */
export const MAX_FORGET_SESSIONS = 1_000;

/** The points of a forget where a test observes the disk or stops the run, besides the index generation steps. */
export type ForgetStep = GenerationStep | 'tombstone' | 'delete';

/** A plan and the names that gave it. */
export interface ForgetPlanned {
  readonly names: readonly string[];
  readonly plan: ForgetSelection;
}

export interface ForgetOptions {
  /**
   * The plan that gave the sessions of this call. The store must still give this plan at the first tombstone. A plan
   * that changed gives `CONCURRENT_CHANGE`, with nothing deleted.
   */
  readonly planned?: ForgetPlanned;
  /** The wall clock, in milliseconds since the epoch, for the `deleted_at` of a tombstone. */
  readonly now?: () => number;
  /** The clock of the hold deadline. */
  readonly clock?: () => number;
  /** Called before each step. `tombstone` comes before each tombstone, and `delete` before the files of each session. */
  readonly onStep?: (step: ForgetStep) => void;
}

export interface ForgetReport {
  /** The sessions of the call, without repeats. */
  readonly sessions: number;
  /** The tombstones that this call appended. A session that already had one adds nothing. */
  readonly tombstoned: number;
  /** The index generation that no longer holds the sessions. */
  readonly generation: number;
  /**
   * The sessions of other agents that left no digest, because their side file could not be read. A later copy of one is
   * not recognized. Absent if there is none.
   */
  readonly unrecognized?: readonly SessionId[];
}

/** A list of session ids, parsed at the boundary: at least one, at most `MAX_FORGET_SESSIONS`, lower case UUIDs. */
function parseIds(input: unknown): Result<readonly SessionId[]> {
  try {
    if (!Array.isArray(input) || input.length === 0) return err('BAD_INPUT');
    if (input.length > MAX_FORGET_SESSIONS) return err('INPUT_TOO_LARGE');
    const ids = new Set<SessionId>();
    for (const value of input as readonly unknown[]) {
      const id = parseSessionId(value);
      if (!id.ok) return err('BAD_INPUT');
      ids.add(id.value);
    }
    return ok([...ids]);
  } catch {
    return err('BAD_INPUT');
  }
}

/** A name of a session: a session id, or a native id. It holds no control character. */
const SESSION_NAME = /^[^\u0000-\u001f\u007f-\u009f]{1,512}$/u;

/** A list of names, parsed at the boundary: at least one, at most `MAX_FORGET_SESSIONS`. */
function parseNames(input: unknown): Result<readonly string[]> {
  try {
    if (!Array.isArray(input) || input.length === 0) return err('BAD_INPUT');
    if (input.length > MAX_FORGET_SESSIONS) return err('INPUT_TOO_LARGE');
    const names = Array.from(input as readonly unknown[])
      .filter((name): name is string => typeof name === 'string' && SESSION_NAME.test(name));
    return names.length === input.length ? ok(names) : err('BAD_INPUT');
  } catch {
    return err('BAD_INPUT');
  }
}

/**
 * The sessions that a forget of these names has to delete, and those that it only names. A caller gives the
 * `sessions` of the plan to `forgetSessions`, in their order. It reads the store and changes nothing.
 */
export function planForget(p: ProjectRef, input: unknown): Result<ForgetSelection> {
  const names = parseNames(input);
  return names.ok ? selectForget(p, names.value, MAX_FORGET_SESSIONS) : names;
}

/**
 * The plan of now must be the plan that the caller made, and `ids` must be its sessions. It runs after the sample and
 * outside the main lock. The lock then finds a record that moved since the sample, and the run comes here again.
 */
function checkPlan(p: ProjectRef, ids: readonly SessionId[], { names, plan }: ForgetPlanned): Result<void> {
  const now = planForget(p, names);
  if (!now.ok) return now;
  return isDeepStrictEqual(now.value, { ...plan, sessions: ids }) ? ok(undefined) : err('CONCURRENT_CHANGE');
}

function deletedAt(now: () => number): Result<string> {
  const date = new Date(now());
  return Number.isFinite(date.getTime()) ? ok(date.toISOString()) : err('BAD_INPUT');
}

interface Locked {
  readonly p: ProjectRef;
  readonly ids: readonly SessionId[];
  readonly options: ForgetOptions;
  readonly stamp: string;
}

/** Step 1 of contract 7.5 for every session that has no tombstone yet. The count is what this call appended. */
function appendTombstones({ p, ids, options, stamp }: Locked, deadline: Deadline): Result<number> {
  const existing = readTombstones(p);
  if (!existing.ok) return existing;
  const known = new Set<string>(existing.value.map(tombstone => tombstone.session_id));
  let appended = 0;
  for (const sessionId of ids) {
    if (known.has(sessionId)) continue;
    const time = timeLeft(deadline);
    if (!time.ok) return time;
    if (appended > 0) options.onStep?.('tombstone');
    const added = appendTombstone(p, { sessionId, reason: 'forget', deletedAt: stamp });
    if (!added.ok) return added;
    appended += 1;
  }
  return ok(appended);
}

/** A prepared forget: the staging index and the lines for `held.jsonl`, both from the sampled record. */
interface Prepared {
  readonly staged: StagedIndex;
  readonly held: readonly HeldLine[];
  readonly unrecognized: readonly SessionId[];
}

/**
 * The locked part of a forget, in the order of contract 7.5: the tombstones and a flush, the session files, then the
 * new index generation. The sampled generations are checked first, so a record that moved since the sample changes
 * nothing. The record generation goes up before the first write. The digests of the prompts go to `held.jsonl` before
 * the first tombstone, so that no stop between the two lets a later copy in.
 */
function forgetLocked(
  context: Locked, { staged, held }: Prepared, sample: Sample, deadline: Deadline,
): Result<{ readonly tombstoned: number; readonly generation: number }> {
  const { p, ids, options } = context;
  const state = readState(p);
  if (!state.ok) return state;
  if (state.value.gen_record !== sample.gen_record || state.value.index_gen !== sample.index_gen) return err('CONCURRENT_CHANGE');
  const raised = raiseRecordGeneration(p);
  if (!raised.ok) return raised;
  const listed = appendHeld(p, held);
  if (!listed.ok) return listed;

  options.onStep?.('tombstone');
  const tombstoned = appendTombstones(context, deadline);
  if (!tombstoned.ok) return tombstoned;

  options.onStep?.('delete');
  const time = timeLeft(deadline);
  if (!time.ok) return time;
  const removed = removeSessionFiles(p, new Set<string>(ids), () => options.onStep?.('delete'));
  if (!removed.ok) return removed;
  // A file that fails its guard stays. The session is hidden, but a forget that left a file is not a success.
  if (removed.value.untrusted > 0) return err('UNTRUSTED_FILE');

  const publishing = timeLeft(deadline);
  if (!publishing.ok) return publishing;
  const published = publishLocked(p, staged, { ...sample, gen_record: sample.gen_record + 1 }, {
    ...(options.onStep === undefined ? {} : { onStep: options.onStep }),
  });
  return published.ok ? ok({ tombstoned: tombstoned.value, generation: published.value }) : published;
}

/**
 * Forget sessions (contract 7.5). A maintenance run. It prepares a staging index from the record without the sessions,
 * outside the main lock. Under the lock it appends the tombstones and flushes them, deletes the session files and
 * their temp files, and publishes the index generation. Then, while it holds `maint.db`, it cleans up the old
 * generations, their journals and the staging files. It never touches `published`, and it returns success only
 * after the cleanup.
 *
 * A session that already has a tombstone skips only the append: a retry after a crash at any step runs the rest.
 * A session with no record gets a tombstone too, so a source that is not captured yet is never captured.
 */
export function forgetSessions(p: ProjectRef, input: unknown, options: ForgetOptions = {}): Result<ForgetReport> {
  const parsed = parseIds(input);
  if (!parsed.ok) return parsed;
  const ids = parsed.value;
  const stamp = deletedAt(options.now ?? Date.now);
  if (!stamp.ok) return stamp;
  const context: Locked = { p, ids, options, stamp: stamp.value };
  const lockOptions = options.clock === undefined ? undefined : { clock: options.clock };

  const published = runMaintenance(p, hold => prepareAndPublish(p, {
    prepare: sample => {
      const current = options.planned === undefined ? ok(undefined) : checkPlan(p, ids, options.planned);
      if (!current.ok) return current;
      const staged = buildStagingIndex(p, hold, { generation: sample.index_gen + 1, exclude: new Set<string>(ids) });
      if (!staged.ok) return staged;
      const found = firstDigests(p, ids, HELD_DIGESTS_MAX);
      const held = found.held.map(({ sessionId, digests }): HeldLine => ({ v: 1, session_id: sessionId, digests }));
      return ok({ staged: staged.value, held, unrecognized: found.unrecognized });
    },
    publish: (prepared, sample) => {
      const done = withLock(
        p, LOCK_WAIT_MS, MAINTENANCE_HOLD_MS, deadline => forgetLocked(context, prepared, sample, deadline), lockOptions,
      );
      const { unrecognized } = prepared;
      return done.ok ? ok({ ...done.value, ...(unrecognized.length === 0 ? {} : { unrecognized }) }) : done;
    },
    discard: ({ staged }) => discardStaging(p, staged.relPath),
    ...(options.onStep === undefined ? {} : { onStep: options.onStep }),
  }));
  return published.ok ? ok({ sessions: ids.length, ...published.value }) : published;
}
