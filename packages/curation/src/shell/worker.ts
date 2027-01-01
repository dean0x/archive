import { randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { readConsent, recheckProject, standaloneWorkerProject } from '@internal/archive';
import { NAMES, err, isOtherAgent, ok } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, SessionId } from '@internal/contract';
import { packBatch } from '../core/curator-io.js';
import type { CheckReply, ContextItem, PackEntry, PackedBatch, RunMode } from '../core/curator-io.js';
import { isEligible } from '../core/rules.js';
import type { SourceGroup } from '../core/rules.js';
import { hasSecretText } from '../core/text.js';
import type { SecretScan } from '../core/text.js';
import { curationErr, refusalsIn } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import type { Refusals } from '../core/refusal.js';
import type { Runner } from '../core/runners.js';
import { parseItemId } from '../core/schema.js';
import type { CuratorDelta, ItemId } from '../core/schema.js';
import {
  MAX_CHECK_ITEMS, MAX_REVIEW_RESOLVES, REVIEW_SOURCES_PER_ITEM, advanceDelivery, decideTrigger, failureKindOf, isWeak, maintenanceDue,
  modelGate, recordFailure, recordPaidFailure, reviewDue,
} from '../core/schedule.js';
import type { FailureKind, FailureState } from '../core/schedule.js';
import type { CallCode } from './call-history.js';
import { advanceSpawnStamp, claimStore, freeSlot, markSlotUsed, randomToken, refundTry, releaseClaim, triesSpent } from './claims.js';
import type { AttemptWork, ClaimHandle, TryCharge } from './claims.js';
import { closeStore, deadlineIn, openStore, withTx } from './db.js';
import type { Store, StoreDeadline } from './db.js';
import { disableDevflow } from './devflow-switch.js';
import { logCurationError, logCuratorCommit } from './errlog.js';
import { askingFoldersOnce } from './executable.js';
import { GIT_TIMEOUT_MS, git as realGit } from './git.js';
import type { GitPort } from './git.js';
import { refreshIndexFile } from './index-file.js';
import { readLegacyLedger } from './legacy-ledger.js';
import { needsIndexRefresh } from './loader.js';
import type { EnvMap } from './install.js';
import { archive as realArchive, noStages } from './ports.js';
import type { ArchivePort, StagePort } from './ports.js';
import { DEFAULT_BUSY_MS, drainDeletions, failClosedChildren } from './purge.js';
import type { PurgeDeps } from './purge.js';
import { REVIEW_PART_CURSOR, finishReviewPart, queuedReviewIds, reserveReviewPart, reviewAttemptKey } from './review-store.js';
import { readRunnerState } from './runner-choice.js';
import { realTimers, runCurator } from './spawn.js';
import type { CuratorRequest, CuratorRun, Timers } from './spawn.js';
import {
  commitBuiltPlan, commitLook, commitPlan, deleteAttempt, readReviewSources, readSnapshot, readSourceLinks, replacementSourcesIn, syncFeedbackConsent,
} from './store.js';
import type {
  BudgetPatch, ChargedRange, CommitPlan, CommitReceipt, CursorMoves, ItemWrite, LookChange, ParkedBatch, SessionMove, SessionPosition,
  StoreSnapshot, StoredItem, WriteGuard,
} from './store.js';
import { prepareCheck } from './worker-check.js';
import { planDeltas, planMaintenance } from './worker-commit.js';
import type { TrustClass } from '../core/session-entries.js';
import { maintenanceSources, readMaintenanceGroups, readReplacementAge, readReplyFacts, readWaitingTrust, storedEntry } from './worker-facts.js';
import type { ReplyFacts } from './worker-facts.js';
import { deliverFeedback } from './worker-feedback.js';
import { boundRunner, chooseProgram, writeChoice } from './worker-runner.js';
import type { BoundRunner } from './worker-runner.js';
import { DEFAULT_SCAN_LIMITS, DELIVERY_CURSOR, deliverArchive, scanArchive } from './worker-scan.js';
import type { ScanLimits, ScanOutcome } from './worker-scan.js';

// The detached curation worker (plan step 14). One run: check the project, switch devflow off for the checkout, drain
// the deletions, claim the store and reserve a model slot, then scan, pack, call the model child, commit its reply
// and send feedback. Every step is bounded, every refusal ends the run with no model call, and no step throws.

const PRIVATE_UMASK = 0o077;
/** The watchdog ends the run after this time and leaves the claim to the takeover after 900 seconds. */
export const WATCHDOG_MS = 300_000;
/** While the model child runs, the worker looks for a pending purge this often. */
export const PURGE_POLL_MS = 1_000;
/** The looks of one child run: the watchdog ends the run first, so the count is a fixed bound and not a limit that bites. */
export const MAX_PURGE_POLLS = Math.ceil(WATCHDOG_MS / PURGE_POLL_MS) + 1;

/** The archive calls of a worker run. */
export type WorkerArchive = Pick<ArchivePort,
  | 'appendFeedback' | 'checkActiveProject' | 'checkClaudeDir' | 'copyGroups' | 'currentCursor' | 'guardPath' | 'listDeletions'
  | 'listRecentSessions' | 'listSessions' | 'projectFolders' | 'readAnchorSibling' | 'readEvents' | 'removeAnchorSibling'
  | 'resolveCitation' | 'scanSecrets' | 'sessionOrigins' | 'writeAnchorSibling'>;

export interface WorkerDeps {
  readonly archive: WorkerArchive;
  /**
   * The environment of the worker. `CLAUDE_PROJECT_DIR` names the checkout. `ARCHIVE_INTERNAL` must be `1`, and
   * `ARCHIVE_PROJECT_ROOT` must name the root that the project check finds.
   */
  readonly env: () => EnvMap;
  /** The wall clock in milliseconds. */
  readonly now: () => number;
  /** The monotonic clock of the store deadlines. The default is `performance.now`. */
  readonly clock?: () => number;
  /** The time budget of one store step. */
  readonly busyMs?: number;
  readonly timers: Timers;
  /**
   * Starts the model child of the fixed runner. The default is `runCurator` with the archive and the environment of
   * the worker.
   */
  readonly curator: (request: CuratorRequest, runner: BoundRunner) => CuratorRun;
  /** The programs that can write lessons. The default is the table of the supported ones. */
  readonly runners?: readonly Runner[];
  readonly git: GitPort;
  readonly stages: StagePort;
  readonly newToken: () => string;
  /** Six lowercase letters or digits for the end of a new item id. */
  readonly itemSuffix: () => string;
  readonly nameSuffix?: () => string;
  readonly pid: number;
  /** Sets the umask and returns the previous one. */
  readonly setUmask: (mask: number) => number;
  /**
   * A stop request, such as a forget that needs the child to end. The listener stops the model child, confirms its
   * exit and ends the run with no failure. The caller gets the function that removes the listener.
   */
  readonly onStop?: (listener: () => void) => () => void;
  readonly limits?: Partial<ScanLimits>;
  readonly watchdogMs?: number;
}

const randomItemSuffix = (): string => randomBytes(6).toString('hex');

/** The deps of a production run, with the named parts replaced. */
export function createWorkerDeps(overrides: Partial<WorkerDeps> = {}): WorkerDeps {
  // One run takes one of these, so each of its checks of a program shares one answer about the project folders.
  const archive = askingFoldersOnce(overrides.archive ?? realArchive);
  const env = overrides.env ?? (() => process.env);
  return {
    env, now: Date.now, timers: realTimers, git: realGit, stages: noStages, newToken: randomToken,
    itemSuffix: randomItemSuffix, pid: process.pid, setUmask: mask => process.umask(mask),
    curator: (request, runner) => runCurator(request, { archive, env, ...runner }),
    ...overrides,
    archive,
  };
}

export interface WorkerOutcome {
  /**
   * - `idle`: no model work, for the `reason`.
   * - `committed`: a model run changed the store (an empty reply counts).
   * - `failed`: the run recorded or skipped a failure of the `reason` code.
   * - `stale`: the work went stale or a stop request ended it. Nothing failed.
   * - `watchdog`: the watchdog ended the run. The claim stays for the takeover.
   */
  readonly status: 'idle' | 'committed' | 'failed' | 'stale' | 'watchdog';
  readonly reason: string;
  readonly mode?: RunMode;
  readonly deltas: number;
  readonly parked: boolean;
  /** The outbox rows that the archive acknowledged in this run. */
  readonly feedbackSent: number;
}

function outcome(status: WorkerOutcome['status'], reason: string, extra: Partial<WorkerOutcome> = {}): WorkerOutcome {
  return { status, reason, deltas: 0, parked: false, feedbackSent: 0, ...extra };
}

const idle = (reason: string): WorkerOutcome => outcome('idle', reason);

// ---- the end of a run: watchdog and stop request ----

const ENDED = Symbol('ended');

/** The outcome of a run that ended while it waited. */
const endedOutcome = (reason: 'watchdog' | 'stop' | undefined): WorkerOutcome =>
  (reason === 'watchdog' ? outcome('watchdog', 'watchdog') : outcome('stale', 'stopped'));

interface Control {
  readonly reason: () => 'watchdog' | 'stop' | undefined;
  /** Waits for a promise unless the run ended first, and gives `undefined` then. */
  readonly until: <T>(work: Promise<T>) => Promise<T | undefined>;
  /** The child that a stop or the watchdog must end. */
  readonly track: (child: CuratorRun | undefined) => void;
  /**
   * Ask `pending` every `PURGE_POLL_MS`, at most `MAX_PURGE_POLLS` times. A `true` ends the run as a stop request
   * does. It gives the function that ends the looks.
   */
  readonly watch: (pending: () => boolean) => () => void;
  readonly dispose: () => void;
}

function createControl(deps: WorkerDeps): Control {
  let why: 'watchdog' | 'stop' | undefined;
  let child: CuratorRun | undefined;
  let settle: (value: typeof ENDED) => void = () => undefined;
  const ended = new Promise<typeof ENDED>(resolve => { settle = resolve; });
  const end = (reason: 'watchdog' | 'stop'): void => {
    if (why !== undefined) return;
    why = reason;
    void child?.stop();
    settle(ENDED);
  };
  const cancel = deps.timers.set(() => end('watchdog'), deps.watchdogMs ?? WATCHDOG_MS);
  const unsubscribe = deps.onStop?.(() => end('stop'));
  return {
    reason: () => why,
    until: async work => {
      const first = await Promise.race([work, ended]);
      return first === ENDED ? undefined : first;
    },
    track: next => {
      child = next;
      if (why !== undefined) void next?.stop();
    },
    watch: pending => {
      let active = true;
      let looks = 0;
      let cancel: () => void = () => undefined;
      const look = (): void => {
        if (!active || why !== undefined) return;
        if (pending()) {
          end('stop');
          return;
        }
        looks += 1;
        if (looks < MAX_PURGE_POLLS) cancel = deps.timers.set(look, PURGE_POLL_MS);
      };
      cancel = deps.timers.set(look, PURGE_POLL_MS);
      return () => {
        active = false;
        cancel();
      };
    },
    dispose: () => {
      cancel();
      unsubscribe?.();
    },
  };
}

// ---- the run ----

interface Run {
  readonly deps: WorkerDeps;
  readonly control: Control;
  readonly consentId: string | undefined;
  readonly isCurrent: () => boolean;
  readonly p: ProjectRef;
  readonly store: Store;
  readonly limits: ScanLimits;
  readonly deadline: () => StoreDeadline;
}

/** The code goes to the error log with no text. A log that fails changes nothing. */
function logCode(run: Run, code: string): void {
  if (run.isCurrent()) logCurationError(run.p, { code }, { archive: run.deps.archive });
}

/**
 * A second line of the call log names the notes that the commit step left out, with the failure code when it saved
 * none. A failed write logs a code and undoes nothing.
 */
function logCommit(run: Run, code: CallCode, { leftOut, reasons }: Refusals, nowMs: number): void {
  if (leftOut === 0 || !run.isCurrent()) return;
  const done = logCuratorCommit(run.p, { at: new Date(nowMs).toISOString(), code, leftOut, reasons }, run.deps.archive);
  if (!done.ok) logCode(run, done.error.code);
}

function purgeDepsOf(run: Run): PurgeDeps {
  const { deps } = run;
  return {
    archive: deps.archive, children: failClosedChildren, newToken: deps.newToken, stages: deps.stages, now: deps.now,
    busyMs: deps.busyMs ?? DEFAULT_BUSY_MS, ...(deps.clock === undefined ? {} : { clock: deps.clock }),
  };
}

/** The index file follows the store after a commit that changed items. A failed write logs a code and undoes nothing. */
function refreshIndex(run: Run): void {
  const { deps } = run;
  const done = refreshIndexFile(run.store, {
    archive: deps.archive,
    ...(deps.nameSuffix === undefined ? {} : { nameSuffix: deps.nameSuffix }),
    canWrite: run.isCurrent,
  }, run.deadline());
  if (!done.ok) logCode(run, done.error.code);
}

function positionsOf(run: Run, ids: readonly SessionId[]): ShellResult<ReadonlyMap<SessionId, SessionPosition>> {
  const snapshot = readSnapshot(run.store, { deadline: run.deadline(), states: [], sessions: ids });
  if (!snapshot.ok) return snapshot;
  return ok(new Map(snapshot.value.sessions.map(position => [position.sessionId, position])));
}

/** Everything that a claimed step needs. */
interface Held {
  readonly run: Run;
  readonly handle: ClaimHandle;
  /** True while the claim holds a model slot that no dispatch used. */
  reserved: boolean;
  /** True once the model dispatch marked the slot as used. */
  used: boolean;
  charge?: TryCharge & { readonly work: AttemptWork };
}

const guardOf = (held: Held, extra: Partial<WriteGuard> = {}): WriteGuard =>
  ({ generation: held.handle.generation, claimToken: held.handle.token, ...extra, isCurrent: held.run.isCurrent,
    ...(held.run.consentId === undefined ? {} : { consentId: held.run.consentId }) });

const failureState = (snapshot: StoreSnapshot): FailureState => ({
  failureCount: snapshot.budgets.failureCount, failureKey: snapshot.budgets.failureKey, backoffUntilMs: snapshot.budgets.backoffUntilMs,
});

const MAX_PARKED = 20;

/** What the run sends to the model and what its success moves. */
interface Job {
  readonly mode: RunMode;
  readonly batch: PackedBatch;
  /** The positions that the batch moves when it commits or parks. */
  readonly moves: readonly SessionMove[];
  /** The project delivery cursor after the batch. Absent in a review. */
  readonly delivery?: number;
  /** The store revision that the batch was packed at. */
  readonly revision: number;
  readonly reviewPart?: number;
  /** Review members settled by this part, including notes left out of the call. */
  readonly reviewMembers?: ReadonlySet<string>;
}

function cursorsOf(job: Job): CursorMoves {
  return job.mode !== 'extract' ? {} : {
    sessions: job.moves, ...(job.delivery === undefined ? {} : { named: [{ name: DELIVERY_CURSOR, position: job.delivery }] }),
  };
}

function chargedRangesOf({ ranges, citations }: PackedBatch): readonly ChargedRange[] {
  return ranges.map(({ sessionId, fromSeq, toSeq }) => ({
    sessionId, fromSeq, toSeq,
    userSeqs: citations.filter(sent => sent.sessionId === sessionId && sent.kind === 'user').map(({ seq }) => seq),
  }));
}

/** Park and pass only the parts that still wait. A later scan measures text after these positions. */
function passChargedRanges(
  run: Run, plan: CommitPlan, key: string, ranges: readonly ChargedRange[], code: string,
): ShellResult<CommitReceipt> {
  const current = positionsOf(run, ranges.map(range => range.sessionId));
  if (!current.ok) return current;
  const sessions: SessionMove[] = [];
  const parked: ParkedBatch[] = [];
  for (const range of ranges) {
    const { sessionId, toSeq } = range;
    const position = current.value.get(sessionId) ?? { scanSeq: 0, deliverSeq: 0, userEvents: 0 };
    if (position.deliverSeq >= toSeq) continue;
    const fromSeq = Math.max(range.fromSeq, position.deliverSeq + 1);
    const userEvents = range.userSeqs.filter(seq => seq >= fromSeq).length;
    const next = advanceDelivery(position, { toSeq, userEvents });
    if (!next.ok) return next;
    sessions.push({ sessionId, ...next.value, chars: 0, oldestMs: null });
    parked.push({ sessionId, fromSeq, toSeq, code });
  }
  return commitBuiltPlan(run.store, { deadline: run.deadline(), guard: plan.guard }, tx => {
    const cleared = deleteAttempt(tx, 'extract', key);
    return cleared.ok ? ok({ ...plan, cursors: { sessions }, parked: parked.slice(0, MAX_PARKED) }) : cleared;
  });
}

/**
 * An unpaid fault backs off without parking. A paid fault uses the work's durable count.
 * A weak pack parks on its first paid fault. A busy or stale code records nothing.
 */
function recordRunFailure(
  held: Held, snapshot: StoreSnapshot, code: string, job: Job | undefined, ofRunner = false,
  spent?: { readonly count: number; readonly ranges?: readonly ChargedRange[] },
): WorkerOutcome {
  const { run } = held;
  logCode(run, code);
  const kind: FailureKind | 'none' = failureKindOf(code);
  if (kind === 'none') return outcome('stale', code);
  if (kind === 'busy') return outcome('failed', code);
  const nowMs = run.deps.now();
  const prior = failureState(snapshot);
  const part = job?.reviewPart;
  const key = held.charge?.work.keys[0] ?? (part === undefined ? job?.batch.key ?? null : reviewAttemptKey(part));
  const tries = spent?.count ?? held.charge?.count;
  const next = tries !== undefined && key !== null
    ? ok(recordPaidFailure(prior, key, tries, nowMs, isWeak(job?.batch.class ?? null) && (ofRunner || spent !== undefined || kind === 'batch')))
    : recordFailure(prior, 'environment', null, nowMs);
  if (!next.ok) return outcome('failed', code);
  const { state, park } = next.value;
  const budget: BudgetPatch = {
    failureCount: state.failureCount, failureKey: state.failureKey, backoffUntilMs: state.backoffUntilMs,
  };
  const parking = park && job?.mode === 'extract' ? job : undefined;
  const ranges = spent?.ranges;
  const plan: CommitPlan = {
    nowMs, guard: guardOf(held, job === undefined ? {} : { storeRevision: job.revision, noPendingPurge: ranges !== undefined }), budget,
    ...(ofRunner ? { runnerWait: kind === 'environment' ? code : null } : {}),
    ...(parking === undefined || ranges !== undefined ? {} : {
      cursors: cursorsOf(parking),
      parked: parking.batch.ranges.slice(0, MAX_PARKED)
        .map(({ sessionId, fromSeq, toSeq }) => ({ sessionId, fromSeq, toSeq, code })),
    }),
  };
  let written: ShellResult<CommitReceipt>;
  if (parking !== undefined && ranges !== undefined && key !== null) {
    written = passChargedRanges(run, plan, key, ranges, code);
  } else if (park && part !== undefined && job !== undefined) {
    written = commitBuiltPlan(run.store, { deadline: run.deadline(), guard: { ...plan.guard, noPendingPurge: true } }, tx => {
      const finished = finishReviewPart(tx, part, job.reviewMembers ?? job.batch.sentItemIds, nowMs);
      return finished.ok ? ok({ ...plan, budget: { ...budget, ...finished.value } }) : finished;
    });
  } else {
    written = commitPlan(run.store, plan, run.deadline());
  }
  if (!written.ok) return outcome(failureKindOf(written.error.code) === 'none' ? 'stale' : 'failed', written.error.code);
  return outcome('failed', code, { parked: park });
}

/** Free the slot of a run that made no model call. A slot that the dispatch used stays spent. */
function releaseSlot(held: Held): void {
  if (!held.reserved || held.used) return;
  held.reserved = false;
  freeSlot(held.run.store, held.handle, held.run.deadline());
}

// ---- the model step ----

/**
 * True when a forget recorded its rows, or when the rows cannot be read: a worker that cannot tell must not keep a
 * child that reads text a forget is about to remove. The code of a failed read goes to the log.
 */
function purgePending(run: Run): boolean {
  const snapshot = readSnapshot(run.store, { deadline: run.deadline(), states: [] });
  if (!snapshot.ok) {
    logCode(run, snapshot.error.code);
    return true;
  }
  return snapshot.value.pendingPurge;
}

/**
 * A review that made no call stays due. Its maintenance time is stored already, so it would wait a week more. With
 * `storeRevision`, the store must still be at it.
 */
function keepReviewDue(held: Held, storeRevision?: number): ShellResult<CommitReceipt> {
  const { run } = held;
  const guard = guardOf(held, storeRevision === undefined ? {} : { storeRevision });
  return commitPlan(run.store, { nowMs: run.deps.now(), guard, budget: { reviewDue: true } }, run.deadline());
}

/** A pack whose call did not start records no failure and moves no position. A review stays due. */
function notStarted(held: Held, job: Job, reason: string): WorkerOutcome {
  if (job.mode === 'review') {
    const kept = keepReviewDue(held);
    if (!kept.ok) logCode(held.run, kept.error.code);
  }
  return idle(reason);
}

/**
 * May each session of another agent whose text is in the pack still give notes? A person can take the agent back, or
 * delete a session, while the run goes on. A pack of Claude Code alone takes no read.
 */
function sourcesStand(run: Run, { citations }: PackedBatch): ShellResult<boolean> {
  const others = [...new Set(citations.map(sent => sent.sessionId))].filter(isOtherAgent);
  if (others.length === 0) return ok(true);
  const origins = run.deps.archive.sessionOrigins(run.p, others);
  return origins.ok ? ok(others.every(id => origins.value.get(id)?.notes === 'yes')) : origins;
}

async function dispatch(held: Held, snapshot: StoreSnapshot, job: Job): Promise<WorkerOutcome> {
  const { run } = held;
  const { deps, control, store } = run;
  const key = job.reviewPart === undefined ? job.batch.key : reviewAttemptKey(job.reviewPart);
  if (key === null) return recordRunFailure(held, snapshot, 'CURATION_SCHEMA', job);
  const work: AttemptWork = {
    mode: job.mode, keys: job.mode === 'check' ? [...job.batch.sentItemIds] : [key],
    ...(job.mode === 'extract' ? { ranges: chargedRangesOf(job.batch) } : {}),
  };
  const spent = triesSpent(store, run.deadline(), work);
  if (!spent.ok) return recordRunFailure(held, snapshot, spent.error.code, job);
  if (spent.value !== null) return recordRunFailure(held, snapshot, 'CURATION_TRIES_SPENT', job, false, spent.value);
  const refund = (free = true): void => {
    if (held.charge === undefined) return;
    const returned = refundTry(store, { ...held.handle, isCurrent: run.isCurrent }, run.deadline(), work, deps.now(), held.charge, free);
    if (returned.ok) delete held.charge;
    else logCode(run, returned.error.code);
  };
  const bound = boundRunner(run.p, deps.archive, deps.runners);
  if (!bound.ok) return recordRunFailure(held, snapshot, bound.error.code, job, true);
  if (bound.value === undefined) return notStarted(held, job, 'no-runner');
  let withdrawn = false;
  const child = deps.curator({
    p: run.p, batch: job.batch,
    checkLaunch: () => {
      // Before the slot, so that a call that must not start costs none.
      const stand = sourcesStand(run, job.batch);
      if (!stand.ok) return stand;
      withdrawn = !stand.value;
      if (withdrawn) return curationErr('CURATION_STALE');
      const nowMs = deps.now();
      const marked = markSlotUsed(store, { ...held.handle, isCurrent: run.isCurrent }, run.deadline(), {
        nowMs, storeRevision: job.revision,
        ...(run.consentId === undefined ? {} : { consentId: run.consentId }),
      }, work);
      if (!marked.ok) return marked;
      if (!marked.value.used) return curationErr('CURATION_STALE');
      held.used = true;
      held.charge = { work, ...marked.value };
      return run.isCurrent() ? ok(new Date(nowMs).toISOString()) : err('NOT_ACTIVE');
    },
    canRecord: run.isCurrent,
    refund,
  }, bound.value);
  control.track(child);
  const unwatch = control.watch(() => purgePending(run));
  const reply = await control.until(child.result);
  unwatch();
  control.track(undefined);
  const ended = control.reason();
  if (reply === undefined || ended !== undefined) {
    // The run ended while the child ran. Its output is stale whatever it holds. The claim stays in two cases. The
    // watchdog ended the run: the claim stays for the takeover. The exit of the child is not confirmed: the claim stays,
    // so that no forget can purge while the child may still read. A stop request with a confirmed exit gives it back.
    const confirmed = await child.stop();
    if (!confirmed.ok) {
      logCode(run, confirmed.error.code);
      return outcome('watchdog', 'child-not-stopped');
    }
    return endedOutcome(ended);
  }
  if (!reply.ok) {
    if (withdrawn) return notStarted(held, job, 'sources-changed');
    const { code } = reply.error;
    return recordRunFailure(held, snapshot, code, job, true);
  }
  if (job.mode === 'check' && 'mode' in reply.value) return commitCheckReply(held, snapshot, job, reply.value);
  if (job.mode === 'check' || 'mode' in reply.value) return recordRunFailure(held, snapshot, 'CURATION_SCHEMA', job);
  return commitReply(held, snapshot, job, reply.value, true);
}

/** The facts that the rules need for a reply. A reply with only signals of use needs none, so it takes no read. */
async function factsForReply(
  run: Run, job: Job, deltas: readonly CuratorDelta[], items: readonly StoredItem[],
): Promise<ShellResult<ReplyFacts>> {
  const judged = deltas.filter(delta => delta.kind !== 'applied');
  if (judged.length === 0) return ok({ sessions: new Map(), links: new Map() });
  const named = [...new Set(judged.flatMap(delta => (delta.kind === 'add' ? [] : [delta.itemId])))];
  const stored = readSourceLinks(run.store, named, run.deadline());
  if (!stored.ok) return stored;
  // A signal of use adds its sources too, so a later change of the reply must find their sessions.
  const cited = deltas.flatMap(delta => delta.citations
    .filter(({ sessionId, seq }) => job.batch.batch.has(`${sessionId}#${seq}`)).map(({ sessionId }) => sessionId));
  const waitingWishes = new Set(items.filter(item => item.fields.type === 'wish' && item.look === 'wait').map(item => item.id));
  return readReplyFacts(run.p, run.deps.archive, stored.value, cited, { mode: job.mode, deltas, waitingWishes });
}

/** `answered` says that the runner gave this reply, so its commit removes the reason why the lessons waited. */
async function commitReply(
  held: Held, snapshot: StoreSnapshot, job: Job, deltas: readonly CuratorDelta[], answered = false,
): Promise<WorkerOutcome> {
  const { run } = held;
  // The archive is read before the write transaction. The revision guard keeps the sources as they are read.
  const facts = await run.control.until(factsForReply(run, job, deltas, snapshot.items));
  const ended = run.control.reason();
  if (facts === undefined || ended !== undefined) return endedOutcome(ended);
  if (!facts.ok) return recordRunFailure(held, snapshot, facts.error.code, job);
  const nowMs = run.deps.now();
  const guard = guardOf(held, { noPendingPurge: true, storeRevision: job.revision });
  let refusals: Refusals = { leftOut: 0, reasons: [] };
  let needed: readonly SessionId[] | undefined;
  const commit = (waitingTrust?: ReadonlyMap<SessionId, TrustClass>) =>
    commitBuiltPlan(run.store, { deadline: run.deadline(), guard }, tx => {
      const planned = planDeltas(tx, {
        mode: job.mode, deltas, batch: job.batch.batch, facts: facts.value, nowMs, suffix: run.deps.itemSuffix,
        ...(waitingTrust === undefined ? { onFull: sessions => { needed = sessions; } } : { waitingTrust }),
      });
      if (!planned.ok) return planned;
      const work = held.charge?.work;
      if (work !== undefined && work.mode !== 'review') {
        for (const key of work.keys) {
          const cleared = deleteAttempt(tx, work.mode, key);
          if (!cleared.ok) return cleared;
        }
      }
      const finished = job.reviewPart === undefined ? ok({})
        : finishReviewPart(tx, job.reviewPart, job.reviewMembers ?? job.batch.sentItemIds, nowMs);
      if (!finished.ok) return finished;
      const { items, signals, ops } = planned.value;
      refusals = planned.value.refusals;
      return ok<CommitPlan>({
        nowMs, guard, items, signals, ops, cursors: cursorsOf(job), ...(answered ? { runnerWait: null } : {}),
        budget: {
          failureCount: 0, failureKey: null, backoffUntilMs: 0,
          ...finished.value,
        },
      });
    });
  let committed = commit();
  if (!committed.ok && needed !== undefined) {
    const trust = readWaitingTrust(run.p, run.deps.archive, needed);
    if (!trust.ok) return recordRunFailure(held, snapshot, trust.error.code, job);
    committed = commit(trust.value);
  }
  if (!committed.ok) {
    // Only a plan that left out every note names its reasons. A store error has none.
    const refusedAll = refusalsIn(committed);
    if (refusedAll !== undefined) logCommit(run, committed.error.code, refusedAll, nowMs);
    return recordRunFailure(held, snapshot, committed.error.code, job);
  }
  logCommit(run, 'ok', refusals, nowMs);
  if (deltas.length > 0) refreshIndex(run);
  return outcome('committed', 'committed', { mode: job.mode, deltas: deltas.length });
}

// ---- extract mode ----

/** The notes for the deduplication context: pinned first, then active, then candidates. */
function contextItems(items: readonly StoredItem[], scan: SecretScan): readonly ContextItem[] {
  const rank = (item: StoredItem): number => (item.pinned ? 0 : item.state === 'active' ? 1 : 2);
  return items.filter(({ state, fields }) =>
    (state === 'active' || state === 'candidate') && !hasSecretText(scan, fields.title, fields.line))
    .toSorted((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id))
    .map(({ id, state, fields, pinned }) => ({ id, type: fields.type, state, title: fields.title, line: fields.line, pinned }));
}

/** The scan of a run whose positions are stored, with the store revision after them, or the code that ends the run. */
type Scanned = { readonly scan: ScanOutcome; readonly revision: number } | { readonly failed: string };

/** Scan the archive and store the positions. The store must still be at `storeRevision`. */
function scanStep(held: Held, snapshot: StoreSnapshot, storeRevision: number): Scanned {
  const { run } = held;
  const { deps, store, p } = run;
  const stored = snapshot.cursors.get(DELIVERY_CURSOR) ?? 0;
  const nowMs = deps.now();
  const scanned = scanArchive(p, deps.archive, run.limits, {
    nowMs, header: snapshot.header, delivery: stored, positionsOf: ids => positionsOf(run, ids),
  });
  if (!scanned.ok) return { failed: scanned.error.code };
  const scan = scanned.value;
  const progress = commitPlan(store, {
    nowMs: deps.now(), guard: guardOf(held, { storeRevision }),
    cursors: {
      header: scan.header, sessions: scan.moves, ...(scan.delivery === stored ? {} : { named: [{ name: DELIVERY_CURSOR, position: scan.delivery }] }),
    },
  }, run.deadline());
  if (!progress.ok) return { failed: progress.error.code };
  return scan.fault === null ? { scan, revision: progress.value.revision } : { failed: scan.fault };
}

/**
 * Move the sessions that cannot be read to their end and keep their ranges with the parked ones, whatever comes of the
 * call, so that no later run stops on them. Returns the store revision after the write.
 */
function passUnreadable(
  held: Held, moves: readonly SessionMove[], ranges: readonly ParkedBatch[], revision: number,
): ShellResult<number> {
  if (ranges.length === 0) return ok(revision);
  const { run } = held;
  for (const { code } of ranges) logCode(run, code);
  const passed = new Set(ranges.map(range => range.sessionId));
  const written = commitPlan(run.store, {
    nowMs: run.deps.now(), guard: guardOf(held, { storeRevision: revision }),
    cursors: { sessions: moves.filter(move => passed.has(move.sessionId)) }, parked: ranges,
  }, run.deadline());
  return written.ok ? ok(written.value.revision) : written;
}

/** Send the pack of the strongest class that is due. */
async function sendPack(
  held: Held, snapshot: StoreSnapshot, { scan, revision }: Extract<Scanned, { readonly scan: ScanOutcome }>,
): Promise<WorkerOutcome> {
  const { run } = held;
  const { deps, store, p } = run;
  const nowMs = deps.now();
  if (scan.trust === null) return idle('waiting-text');

  const delivered = deliverArchive(p, deps.archive, run.limits, {
    nowMs, mode: 'extract', items: contextItems(snapshot.items, deps.archive.scanSecrets),
    tracked: scan.tracked, trust: scan.trust, use: scan.use, delivery: scan.delivery,
  });
  if (!delivered.ok) return recordRunFailure(held, snapshot, delivered.error.code, undefined);
  const { batch, moves, delivery, fault, passed } = delivered.value;
  const kept = passUnreadable(held, moves, passed, revision);
  if (!kept.ok) return recordRunFailure(held, snapshot, kept.error.code, undefined);
  const job: Job = { mode: 'extract', batch, moves, delivery, revision: kept.value };
  if (batch.userEvents > 0) {
    // A read that failed after some pages still leaves a valid pack. The code goes to the log.
    if (fault !== null) logCode(run, fault);
    return dispatch(held, snapshot, job);
  }
  // The consumed prefix has no user event. Pass it without a call and leave any later user event in place.
  const moved = commitPlan(store, { nowMs, guard: guardOf(held, { storeRevision: job.revision }), cursors: cursorsOf(job) }, run.deadline());
  if (!moved.ok) return recordRunFailure(held, snapshot, moved.error.code, undefined);
  return fault === null ? idle('no-events') : recordRunFailure(held, snapshot, fault, undefined);
}

// ---- check mode ----

function commitCheckReply(held: Held, snapshot: StoreSnapshot, job: Job, reply: CheckReply): WorkerOutcome {
  const { run } = held;
  const stand = sourcesStand(run, job.batch);
  if (!stand.ok) return recordRunFailure(held, snapshot, stand.error.code, job);
  if (!stand.value) return outcome('stale', 'sources-changed');
  const changes: LookChange[] = [];
  // Follow pack order. Only a verdict that can activate a replacement needs its age.
  for (const sent of job.batch.sentItemIds) {
    const id = parseItemId(sent);
    if (!id.ok) return recordRunFailure(held, snapshot, id.error.code, job);
    const verdict = reply.verdicts.get(id.value) ?? { kind: 'wait' } as const;
    const item = snapshot.items.find(note => note.id === id.value);
    if (item?.replaces == null || (verdict.kind !== 'keep' && verdict.kind !== 'repair')) {
      changes.push({ itemId: id.value, verdict });
      continue;
    }
    const sources = withTx(run.store, { mode: 'read', deadline: run.deadline() }, tx => replacementSourcesIn(tx, id.value));
    if (!sources.ok) return recordRunFailure(held, snapshot, sources.error.code, job);
    if (sources.value === null) {
      changes.push({ itemId: id.value, verdict });
      continue;
    }
    const age = readReplacementAge(run.p, run.deps.archive, sources.value, job.revision);
    if (!age.ok) return recordRunFailure(held, snapshot, age.error.code, job);
    changes.push({ itemId: id.value, verdict, replacementAge: age.value });
  }
  const guard = guardOf(held, { noPendingPurge: true, storeRevision: job.revision });
  const nowMs = run.deps.now();
  const saved = commitLook(run.store, { nowMs, guard, changes, answered: true }, run.deadline());
  if (!saved.ok) return recordRunFailure(held, snapshot, saved.error.code, job);
  logCommit(run, 'ok', { leftOut: 0, reasons: [] }, nowMs);
  refreshIndex(run);
  return outcome('committed', 'committed', { mode: 'check', deltas: changes.length });
}

// ---- review mode ----

interface Evidence {
  readonly items: readonly ContextItem[];
  readonly entries: readonly PackEntry[];
}

interface Source {
  readonly sessionId: SessionId;
  readonly event: ArchiveEvent;
}

/**
 * The pack entries of the live sources, under the same rules as a delivery, with the strongest class first. A pack
 * holds one class, so it holds the strongest one that is there.
 */
function sourceEntries(run: Run, sources: readonly Source[]): ShellResult<readonly PackEntry[]> {
  const origins = run.deps.archive.sessionOrigins(run.p, sources.map(source => source.sessionId));
  if (!origins.ok) return origins;
  const entries: PackEntry[] = [];
  for (const { sessionId, event } of sources) {
    const origin = origins.value.get(sessionId);
    if (origin?.notes !== 'yes') continue;
    const entry = storedEntry(run.p, run.deps.archive, origin, sessionId, event);
    if (!entry.ok) return entry;
    if (entry.value !== undefined && isEligible(entry.value.event)) entries.push(entry.value);
  }
  return ok(entries.toSorted((a, b) => a.trust - b.trust));
}

/** The active index with the two newest sources of each item, and the events of those sources through the archive. */
function reviewEvidence(held: Held, reviewable: readonly StoredItem[]): ShellResult<Evidence> {
  const { run } = held;
  const sources = readReviewSources(run.store, reviewable.map(item => item.id), REVIEW_SOURCES_PER_ITEM, run.deadline());
  if (!sources.ok) return sources;
  const live: Source[] = [];
  const items: ContextItem[] = [];
  let resolves = 0;
  for (const item of reviewable) {
    const resolved: { sessionId: SessionId; seq: number; gone: boolean }[] = [];
    for (const { sessionId, seq, gone } of sources.value.get(item.id) ?? []) {
      if (gone || resolves >= MAX_REVIEW_RESOLVES) {
        if (gone) resolved.push({ sessionId, seq, gone });
        continue;
      }
      resolves += 1;
      const found = run.deps.archive.resolveCitation(run.p, `${sessionId}#${seq}`);
      if (!found.ok && found.error.code !== 'NOT_FOUND') return found;
      const deleted = !found.ok || 'deleted' in found.value;
      resolved.push({ sessionId, seq, gone: deleted });
      if (found.ok && !('deleted' in found.value)) live.push({ sessionId, event: found.value });
    }
    items.push({ id: item.id, type: item.fields.type, state: item.state, title: item.fields.title, line: item.fields.line, pinned: item.pinned, sources: resolved });
  }
  const entries = sourceEntries(run, live);
  return entries.ok ? ok({ items, entries: entries.value }) : entries;
}

const MAX_REVIEW_ITEMS = Math.floor(MAX_REVIEW_RESOLVES / REVIEW_SOURCES_PER_ITEM);

/** Keep the notes of the strongest class in this part, and notes with no usable event. */
function reviewPartItems({ items, entries }: Evidence): readonly ContextItem[] {
  const trust = entries[0]?.trust;
  const byCitation = new Map(entries.map(({ sessionId, event, trust }) => [`${sessionId}#${event.seq}`, trust]));
  return items.flatMap(item => {
    const sources = item.sources ?? [];
    const classOf = ({ sessionId, seq }: typeof sources[number]) => byCitation.get(`${sessionId}#${seq}`);
    const own = sources.filter(source => !source.gone && classOf(source) !== undefined);
    if (own.length > 0 && !own.some(source => classOf(source) === trust)) return [];
    return [{ ...item, sources: sources.filter(source => source.gone || (trust !== undefined && classOf(source) === trust)) }];
  });
}

/** Keep only the sources of notes in this part. Shorten the part if its evidence does not fit. */
function packReview(evidence: Evidence): ShellResult<PackedBatch> {
  let items = reviewPartItems(evidence);
  for (let pass = 0; pass <= MAX_REVIEW_ITEMS; pass += 1) {
    const cited = new Set(items.flatMap(item => (item.sources ?? []).filter(source => !source.gone)
      .map(source => `${source.sessionId}#${source.seq}`)));
    const entries = evidence.entries.filter(({ sessionId, event }) => cited.has(`${sessionId}#${event.seq}`));
    const packed = packBatch({ mode: 'review', items, entries });
    if (!packed.ok) return packed;
    if (packed.value.droppedItems > 0) {
      items = items.slice(0, packed.value.sentItemIds.size);
      if (items.length === 0) return curationErr('CURATION_LIMIT');
      continue;
    }
    const next = entries[packed.value.consumed];
    if (next === undefined || next.trust !== packed.value.class) return packed;
    if (items.length <= 1) return curationErr('CURATION_LIMIT');
    items = items.slice(0, Math.ceil(items.length / 2));
  }
  return curationErr('CURATION_LIMIT');
}

async function reviewRun(held: Held, snapshot: StoreSnapshot, revision: number): Promise<WorkerOutcome> {
  const { run } = held;
  const reviewable = snapshot.items.filter(item => item.state === 'active' && !item.pinned);
  const part = snapshot.cursors.get(REVIEW_PART_CURSOR);
  let items = reviewable.toSorted((a, b) => a.id < b.id ? -1 : Number(a.id !== b.id));
  if (part !== undefined) {
    const queued = queuedReviewIds(run.store, run.deadline(), part);
    if (!queued.ok) return recordRunFailure(held, snapshot, queued.error.code, undefined);
    const ids = new Set(queued.value);
    items = items.filter(item => ids.has(item.id));
  }
  const skipped: ItemId[] = [];
  const safe = items.slice(0, MAX_REVIEW_ITEMS).filter(({ id, fields: { title, line } }) => {
    if (!hasSecretText(run.deps.archive.scanSecrets, title, line)) return true;
    skipped.push(id);
    return false;
  });
  const evidence = reviewEvidence(held, safe);
  if (!evidence.ok) return recordRunFailure(held, snapshot, evidence.error.code, undefined);
  const packed = packReview(evidence.value);
  if (!packed.ok) return recordRunFailure(held, snapshot, packed.error.code, undefined);
  const reviewMembers = new Set([...packed.value.sentItemIds, ...skipped]);
  let reviewPart = part ?? 0;
  if (reviewPart === 0 && reviewMembers.size > 0) {
    const guard = guardOf(held, { storeRevision: revision, noPendingPurge: true });
    const reserved = reserveReviewPart(run.store, { deadline: run.deadline(), guard }, part === undefined, reviewMembers);
    if (!reserved.ok) return recordRunFailure(held, snapshot, reserved.error.code, undefined);
    reviewPart = reserved.value;
    revision = reviewPart;
  }
  const job: Job = { mode: 'review', batch: packed.value, moves: [], revision, reviewPart, reviewMembers };
  // With no live source, no delta can bind to evidence.
  if (packed.value.citations.length === 0) return commitReply(held, snapshot, job, []);
  return dispatch(held, snapshot, job);
}

// ---- the claimed part of a run ----

/** The weekly maintenance in its own commit. A change of items refreshes the index file. */
function runMaintenance(held: Held, nowMs: number, sessions: ReadonlyMap<SessionId, SourceGroup>): ShellResult<void> {
  const { run } = held;
  let changed = false;
  const committed = commitBuiltPlan(run.store, { deadline: run.deadline(), guard: guardOf(held) }, tx => {
    const planned = planMaintenance(tx, nowMs, sessions);
    if (!planned.ok) return planned;
    const items: readonly ItemWrite[] = planned.value.items;
    changed = items.length > 0;
    return ok<CommitPlan>({ nowMs, guard: guardOf(held), items, ops: planned.value.ops, budget: { maintenanceMs: nowMs } });
  });
  if (!committed.ok) return committed;
  if (changed) refreshIndex(run);
  return ok(undefined);
}

/**
 * With the open choice, the worker chooses the runner before it reads events for a call, and the run goes on with it.
 * A project with no runner ends the run here: no event is read or passed as delivered, and a review stays due. A
 * result of undefined goes on to the call, which reads the records and takes their errors.
 */
function settleRunner(held: Held, review: boolean): WorkerOutcome | undefined {
  const { run } = held;
  const { deps } = run;
  const state = readRunnerState(run.p, deps.archive);
  if (!state.ok || state.value.kind === 'fixed') return undefined;
  if (state.value.kind === 'open') {
    const { names } = state.value;
    const chosen = chooseProgram(run.p, names, { archive: deps.archive, env: deps.env, runners: deps.runners });
    if (!chosen.ok) logCode(run, chosen.error.code);
    else if (chosen.value !== undefined) {
      const written = writeChoice({
        p: run.p, archive: deps.archive, store: run.store, deadline: run.deadline(), guard: guardOf(held), names,
      }, chosen.value);
      if (written.ok) return undefined;
      logCode(run, written.error.code);
      return outcome(failureKindOf(written.error.code) === 'none' ? 'stale' : 'failed', written.error.code);
    }
  }
  if (review) {
    const kept = keepReviewDue(held);
    if (!kept.ok) logCode(run, kept.error.code);
  }
  return idle('no-runner');
}

async function modelStep(held: Held, snapshot: StoreSnapshot, nowMs: number): Promise<WorkerOutcome> {
  const { budgets } = snapshot;
  const maintenance = maintenanceDue(budgets.maintenanceMs, nowMs);
  if (!maintenance.ok) return recordRunFailure(held, snapshot, maintenance.error.code, undefined);
  let current = snapshot;
  if (maintenance.value) {
    const { run } = held;
    const sources = maintenanceSources(snapshot.items);
    // Only a read of copy groups makes the run wait here. They are read before the transaction.
    let sessions: ShellResult<ReadonlyMap<SessionId, SourceGroup>> = ok(sources.sessions);
    if (sources.asked.length > 0) {
      const read = await run.control.until(readMaintenanceGroups(run.p, run.deps.archive, sources));
      const ended = run.control.reason();
      if (read === undefined || ended !== undefined) return endedOutcome(ended);
      sessions = read;
    }
    if (!sessions.ok) return recordRunFailure(held, snapshot, sessions.error.code, undefined);
    const done = runMaintenance(held, nowMs, sessions.value);
    if (!done.ok) return recordRunFailure(held, snapshot, done.error.code, undefined);
    const reread = readSnapshot(held.run.store, { deadline: held.run.deadline() });
    if (!reread.ok) return recordRunFailure(held, snapshot, reread.error.code, undefined);
    current = reread.value;
  }
  const { lastReviewMs, reviewDue: flagged, reviewClockMs: clockMs, reviewNew: newActive } = current.budgets;
  const reviewable = current.items.filter(item => item.state === 'active' && !item.pinned).length;
  const review = reviewDue({ nowMs, lastReviewMs, flagged, clockMs, newActive, reviewable });
  if (!review.ok) return recordRunFailure(held, current, review.error.code, undefined);
  const reviewPending = review.value || current.cursors.has(REVIEW_PART_CURSOR);
  const waiting = settleRunner(held, reviewPending);
  if (waiting !== undefined) return waiting;
  const { run } = held;
  let revision = current.identity.revision;
  const scanned = current.budgets.sideRuns >= 2 ? scanStep(held, current, revision) : undefined;
  if (scanned !== undefined) {
    if ('failed' in scanned) return recordRunFailure(held, current, scanned.failed, undefined);
    revision = scanned.revision;
    if (scanned.scan.trust !== null) return sendPack(held, current, scanned);
  }
  const prepared = prepareCheck(run.p, run.deps.archive, run.store, current, run.deadline(), nowMs);
  const check = prepared instanceof Promise ? await run.control.until(prepared) : prepared;
  const ended = run.control.reason();
  if (check === undefined || ended !== undefined) return endedOutcome(ended);
  if (!check.ok) return recordRunFailure(held, current, check.error.code, undefined);
  const { batch, wait } = check.value;
  if (wait.length > 0) {
    const guard = guardOf(held, { noPendingPurge: true, storeRevision: revision });
    const changes = wait.slice(0, MAX_CHECK_ITEMS).map(itemId => ({ itemId, verdict: { kind: 'wait' } as const }));
    const saved = commitLook(run.store, { nowMs, guard, changes }, run.deadline());
    if (!saved.ok) return recordRunFailure(held, current, saved.error.code, undefined);
    revision = saved.value.revision;
  }
  if (batch.sentItemIds.size > 0) return dispatch(held, current, { mode: 'check', batch, moves: [], revision });
  if (reviewPending) return reviewRun(held, current, revision);
  if (scanned !== undefined) return idle('waiting-text');
  const next = scanStep(held, current, revision);
  return 'failed' in next ? recordRunFailure(held, current, next.failed, undefined) : sendPack(held, current, next);
}

async function sendFeedback(held: Held, work: WorkerOutcome): Promise<WorkerOutcome> {
  if (work.status === 'stale' || work.status === 'watchdog') return work;
  const { run } = held;
  const sent = await deliverFeedback({
    store: run.store, p: run.p, archive: run.deps.archive, nowMs: run.deps.now(),
    deadline: run.deadline, until: run.control.until, guard: guardOf(held),
  });
  if (!sent.ok) {
    logCode(run, sent.error.code);
    return work;
  }
  const { stop, sent: count, code } = sent.value;
  if (code !== undefined) logCode(run, code);
  const counted = { ...work, feedbackSent: count };
  if (stop === 'aborted') return run.control.reason() === 'watchdog' ? outcome('watchdog', 'watchdog', { feedbackSent: count }) : { ...counted, status: 'stale', reason: 'stopped' };
  return counted;
}

/** Hold the claim, run the model step and the feedback, and give the claim back. A watchdog outcome leaves it for the takeover. */
async function heldRun(held: Held, snapshot: StoreSnapshot, nowMs: number, model: boolean, reason: string): Promise<WorkerOutcome> {
  const { run } = held;
  let kept = false;
  try {
    const work = model ? await modelStep(held, snapshot, nowMs) : idle(reason);
    const finished = await sendFeedback(held, work);
    kept = finished.status === 'watchdog';
    if (!kept) releaseSlot(held);
    return finished;
  } finally {
    if (!kept) releaseClaim(run.store, held.handle, run.deadline());
  }
}

// ---- the run before the claim ----

/** The first reason that no model run may start: a backoff or the closed spawn window. Absent means that it may. */
function refusal(snapshot: StoreSnapshot, nowMs: number): ShellResult<string | undefined> {
  const gate = modelGate({
    nowMs, pendingPurge: snapshot.pendingPurge, backoffUntilMs: snapshot.budgets.backoffUntilMs,
    slots: [],
  });
  if (!gate.ok) return gate;
  if (gate.value === 'drain-only') return ok('purge-pending');
  if (gate.value === 'backoff') return ok('backoff');
  const trigger = decideTrigger({
    event: 'SessionStart', published: 0, triggerCursor: 0, spawnStampMs: snapshot.budgets.spawnStampMs, nowMs, pendingPurge: false,
  });
  if (!trigger.ok) return trigger;
  return ok(trigger.value === 'window-closed' ? 'window' : undefined);
}

async function claimed(run: Run, snapshot: StoreSnapshot, nowMs: number): Promise<ShellResult<WorkerOutcome>> {
  const { deps, store } = run;
  const { generation } = snapshot.identity;
  const refused = refusal(snapshot, nowMs);
  if (!refused.ok) return refused;
  let reason = refused.value;
  if (reason === undefined) {
    const published = deps.archive.currentCursor(run.p);
    if (!published.ok && published.error.code === 'NOT_FOUND') return ok(idle('no-archive-state'));
  }
  const request = (reserveSlot: boolean) => ({ nowMs, pid: deps.pid, generation, reserveSlot, newToken: deps.newToken, isCurrent: run.isCurrent });
  let grant = claimStore(store, request(reason === undefined), run.deadline());
  if (!grant.ok && grant.error.code === 'CURATION_SLOT_LIMIT') {
    reason = 'slot-limit';
    grant = claimStore(store, request(false), run.deadline());
  }
  if (!grant.ok) {
    if (grant.error.code === 'CURATION_CLAIM_HELD') return ok(idle('claim-held'));
    return grant.error.code === 'CURATION_PURGE_PENDING' ? ok(idle('purge-pending')) : grant;
  }
  const held: Held = {
    run, handle: { token: grant.value.token, generation: grant.value.generation }, reserved: grant.value.slotId !== null, used: false,
  };
  if (reason === undefined) {
    // The stamp moves only for the owner of the claim, so a refused claim never closes the window.
    const stamped = advanceSpawnStamp(store, {
      nowMs, generation, expectedStampMs: snapshot.budgets.spawnStampMs, bypassWindow: false, isCurrent: run.isCurrent,
    }, run.deadline());
    if (!stamped.ok) logCode(run, stamped.error.code);
    if (!stamped.ok || !stamped.value.advanced) reason = 'window';
  }
  const fresh = readSnapshot(store, { deadline: run.deadline() });
  if (!fresh.ok) {
    releaseSlot(held);
    releaseClaim(store, held.handle, run.deadline());
    return fresh;
  }
  if (reason !== undefined) releaseSlot(held);
  return ok(await heldRun(held, fresh.value, nowMs, reason === undefined, reason ?? 'idle'));
}

async function work(run: Run): Promise<ShellResult<WorkerOutcome>> {
  const { store } = run;
  const opening = readSnapshot(store, { deadline: run.deadline(), states: [] });
  if (!opening.ok) return opening;
  if (!opening.value.identity.enabled) return ok(idle('disabled'));
  const drained = drainDeletions(store, purgeDepsOf(run));
  if (!drained.ok) {
    logCode(run, drained.error.code);
    return ok(outcome(failureKindOf(drained.error.code) === 'none' ? 'idle' : 'failed', drained.error.code));
  }
  if (drained.value.purgedSessions > 0) refreshIndex(run);
  if (!drained.value.complete || drained.value.pending || drained.value.purgeDebt) return ok(idle('draining'));
  if (drained.value.purgedSessions === 0 && needsIndexRefresh(run.p, run.deps.archive)) refreshIndex(run);
  const snapshot = readSnapshot(store, { deadline: run.deadline() });
  if (!snapshot.ok) return snapshot;
  return claimed(run, snapshot.value, run.deps.now());
}

/** Check the old ledger before the switch. Doctor reports a ledger error. */
function switchDevflow(deps: WorkerDeps, p: ProjectRef, checkout: string, isCurrent: () => boolean): void {
  const ledger = readLegacyLedger(p, checkout, { git: deps.git, timeoutMs: GIT_TIMEOUT_MS });
  if (!ledger.ok || !isCurrent()) return;
  const done = disableDevflow(p, checkout, {
    archive: deps.archive, stages: deps.stages, now: deps.now, busyMs: deps.busyMs ?? DEFAULT_BUSY_MS, git: deps.git, isCurrent,
    ...(deps.clock === undefined ? {} : { clock: deps.clock }), ...(deps.nameSuffix === undefined ? {} : { nameSuffix: deps.nameSuffix }),
  });
  if (!isCurrent()) return;
  if (!done.ok) logCurationError(p, { code: done.error.code }, { archive: deps.archive });
  else if (done.value.kind === 'refused') logCurationError(p, { code: 'UNTRUSTED_FILE' }, { archive: deps.archive });
}

async function begin(deps: WorkerDeps, control: Control): Promise<ShellResult<WorkerOutcome>> {
  const env = deps.env();
  const checkout = env[NAMES.claudeProjectDirEnv];
  if (typeof checkout !== 'string' || checkout === '') return err('NOT_A_PROJECT');
  // Only the start of a hook runs the worker: it sets the internal marker and names the root of the project. Any
  // other start does nothing, and a root that the project check does not confirm does nothing.
  if (env[NAMES.internalEnv] !== '1') return err('NOT_ACTIVE');
  const claimed = env[NAMES.projectRootEnv];
  if (typeof claimed !== 'string' || !isAbsolute(claimed)) return err('BAD_INPUT');
  const active = deps.archive.checkActiveProject(checkout);
  if (!active.ok) return active.error.code === 'NO_ANCHOR' ? ok(idle('no-anchor')) : active;
  if (active.value.root !== claimed) return err('NOT_ACTIVE');
  const settings = deps.archive.checkClaudeDir(active.value.root);
  if (!settings.ok) return settings.error.code === 'NO_ANCHOR' ? ok(idle('no-anchor')) : settings;
  const consent = readConsent(active.value, env[NAMES.consentFileEnv]);
  if (consent?.id === null) return ok(idle('no-consent'));
  const worker = consent === undefined ? standaloneWorkerProject(active.value) : active;
  if (!worker.ok) return ok(idle('no-consent'));
  const p = worker.value;
  const isCurrent = consent?.isCurrent ?? (() => recheckProject(p).ok);
  const deadline = (): StoreDeadline => deadlineIn(deps.busyMs ?? DEFAULT_BUSY_MS, deps.clock);
  const opened = openStore(p, { deadline: deadline(), archive: deps.archive, stages: deps.stages, now: deps.now, env });
  if (!opened.ok) {
    if (opened.error.code === 'NO_ANCHOR') return ok(idle('no-anchor'));
    return opened.error.code === 'NOT_FOUND' ? ok(idle('no-store')) : opened;
  }
  const limits: ScanLimits = { ...DEFAULT_SCAN_LIMITS, ...deps.limits };
  try {
    if (consent !== undefined) {
      const synced = syncFeedbackConsent(opened.value, consent, deadline());
      if (!synced.ok) return synced;
    }
    switchDevflow(deps, p, checkout, isCurrent);
    if (!isCurrent()) return ok(idle('no-consent'));
    return await work({ deps, control, consentId: consent?.id, isCurrent, p, store: opened.value, limits, deadline });
  } finally {
    closeStore(opened.value);
  }
}

/**
 * Run the worker once. The umask is 077 and a watchdog ends the run after 300 seconds. `CLAUDE_PROJECT_DIR` names the
 * checkout. A start without the internal marker, or with a root that differs from the root of the project, does
 * nothing. A project with no anchor does nothing. A failed project check ends the run before any claim. The result
 * is the outcome, or the code of a failure that no run state can hold.
 */
export async function runWorker(deps: WorkerDeps): Promise<ShellResult<WorkerOutcome>> {
  const previous = deps.setUmask(PRIVATE_UMASK);
  const control = createControl(deps);
  try {
    return await begin(deps, control);
  } finally {
    control.dispose();
    deps.setUmask(previous);
  }
}

/** A stop request from the process signal `SIGTERM`. It gives the function that removes the listener. */
export function stopOnSigterm(listener: () => void): () => void {
  process.on('SIGTERM', listener);
  return () => { process.off('SIGTERM', listener); };
}

/**
 * The detached worker process: the real deps, and `SIGTERM` as a stop request. It prints nothing and never throws.
 * A failed run has no caller to tell: its claim stays for the takeover, and its code is in the error log when the
 * project was known.
 */
export async function runWorkerProcess(): Promise<void> {
  try {
    await runWorker(createWorkerDeps({ onStop: stopOnSigterm }));
  } catch {
    // A worker that fails leaves its claim to the takeover after 900 seconds.
  }
}
