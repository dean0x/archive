import { isAbsolute, join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type {
  ArchiveState, Checkout, ErrorCode, OverflowProgress, ProjectRef, QueueItem, Result, SessionId,
} from '@internal/contract';
import { updateCache } from '../agents/cache.js';
import { coverNewAgents, readDecision } from '../agents/decision.js';
import type { AgentReader } from '../agents/readers.js';
import type { ScanLimits } from '../agents/scan.js';
import { homeOf } from '../agents/served.js';
import { settingEnvKey, settingsOnlyVariables } from '../agents/settings-places.js';
import { AGENT_TABLE, activeVariables, hasOtherAgent } from '../agents/table.js';
import type { AgentTable } from '../agents/table.js';
import { CAPTURE_HOLD_MS, sleepFor } from '../deadline.js';
import { logError } from '../errlog.js';
import { gitHead } from '../git.js';
import { checkWriterFiles } from '../guards.js';
import { replaceIndex } from '../index/generation.js';
import { createIndexer } from '../index/writer.js';
import { leaveMachine, setUpEntries } from '../install/agent-entries.js';
import { isInstalled } from '../install/install.js';
import { otherAgentHere } from '../install/join-agents.js';
import { listProject, unlistProject } from '../install/machine-file.js';
import { withLock } from '../lock.js';
import { parseSession } from '../parser/session.js';
import { expireSessions } from '../retention.js';
import type { SessionSource } from '../parser/session.js';
import { checkActiveProject, isManagedOnDisk, recheckProject, standaloneWorkerProject } from '../project.js';
import { MAX_RUNNERS, createRedactionRunner, runnerPool } from '../redact/runner.js';
import type { RedactionRunner, Runners, ThreadRunner } from '../redact/runner.js';
import { findHeader } from '../store/headers.js';
import { cleanStaging, repairAtStart } from '../store/repair.js';
import { readState, writeState } from '../store/state.js';
import { readTombstones } from '../store/tombstones.js';
import { LOCK_WAIT_MS, isFatal, lockOptions, writeBatch } from '../store/writer.js';
import type { CaptureOptions } from '../store/writer.js';
import { agentWork, needsNextWorker, newAgentRounds, runAgentRound } from './agent-rounds.js';
import type { AgentHost, AgentRounds } from './agent-rounds.js';
import { BACKFILL_LIMITS, acceptedSourceFolders, runBackfill } from './backfill.js';
import type { BackfillContext, BackfillLimits, CaptureVerdict, FolderOptions } from './backfill.js';
import { CATCHUP_SESSIONS, runCatchUp } from './catchup.js';
import type { CatchUpContext } from './catchup.js';
import { acquireWorkerPid, releaseWorkerPid, touchWorkerPid } from './pid.js';
import type { PidOptions } from './pid.js';
import {
  QUEUE_BOUND, claimOverflow, listQueue, raiseOverflow, readQueueItem, releaseOverflow, removeQueueEntries,
  isYoungerThan, removeStaleTemps,
} from './queue.js';
import type { QueueListing } from './queue.js';
import { hasConsentMark, readConsent } from './consent.js';
import type { Consent } from './consent.js';
import { CWD_WAIT_MAX_MS, findSession, locateSession } from './session-source.js';
import { sourceRoot } from './source-root.js';
import type { RootCache } from './source-root.js';
import { EXTRA_WAKE_ENV, parseExtraWake, parseStartReason, spawnWorker, startRights } from './spawn.js';
import type { SpawnFunction, StartReason } from './spawn.js';
import { hookFileSync } from './sync-hook.js';
import type { HookPathSync } from './sync-hook.js';

export const MAX_ROUNDS = 20;
export const TAIL_RECHECKS = 3;
export const TAIL_WAIT_MS = 250;
const REPAIR_RUNS = 5;
const CHUNK_ITEMS = 50;
const MAX_CHUNKS = 200;
const MAX_BATCHES = 50_000;
const MAX_CONFLICTS = 5;
/** An item waits this long for an answer from Git. Claude Code keeps a transcript for 30 days by default. */
const GIT_WAIT_MAX_MS = 30 * 24 * 60 * 60 * 1_000;
/** A SessionStart item that waits for a `cwd` starts the scans only while it is this new, not in each later run. */
const NEW_START_MS = 60 * 1_000;
/** A project tries to add an entry in another agent at most one time in this span. */
const TRY_EVERY_MS = 60 * 60 * 1_000;
const NEW_PASS: OverflowProgress = Object.freeze({ after_session_id: null, catchup_complete: false, backfill: {} });

/** Every field is an injected option. A test passes the seams. The bin passes none. */
export interface WorkerOptions extends CaptureOptions {
  /** One runner of the caller. The worker never replaces it and never closes it. */
  readonly runner?: RedactionRunner;
  /** Makes the runners that the worker replaces when they are spent. A test passes a runner with its own thread file. */
  readonly makeRunner?: () => ThreadRunner;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly tailRechecks?: number;
  readonly tailWaitMs?: number;
  readonly maxRounds?: number;
  readonly queueBound?: number;
  readonly backfillLimits?: BackfillLimits;
  readonly catchUpSessions?: number;
  readonly folders?: FolderOptions;
  readonly pid?: PidOptions;
  readonly syncHookPath?: HookPathSync;
  /** The wall clock of the retention pass and of the scan, in milliseconds since the epoch. */
  readonly now?: () => number;
  /** Called around the removal of the pid file at the end of a round. A test queues an item here. */
  readonly between?: (point: 'before-pid-release' | 'after-pid-release') => void;
  /** The path of the bin that runs this worker. With it, a worker with more to scan can start the next one. */
  readonly entry?: string;
  readonly spawn?: SpawnFunction;
  /** The agents of this run, their readers and the limits of a scan round. A test passes its own. */
  readonly table?: AgentTable;
  readonly readers?: readonly AgentReader[];
  readonly scanLimits?: Partial<ScanLimits>;
}

export interface WorkerReport {
  readonly outcome: 'busy' | 'ran';
  readonly rounds: number;
  /** Items that left the queue with outcome `done`. */
  readonly done: number;
  readonly refused: number;
  readonly tombstoned: number;
  readonly invalid: number;
  readonly skippedSummaries: number;
}

type Outcome =
  | { readonly kind: 'done'; readonly wrote: boolean }
  | { readonly kind: 'tombstoned' | 'refused' }
  | { readonly kind: 'invalid' | 'retry' | 'fatal'; readonly code: ErrorCode };

/** A new session may have no transcript yet, or no `cwd` in it. The log names that only after a day. */
type GroupOutcome = Outcome | { readonly kind: 'waiting'; readonly code: 'NOT_FOUND' | 'NOT_A_PROJECT' };

interface Context {
  readonly consent: Consent | undefined;
  readonly p: ProjectRef;
  readonly options: WorkerOptions;
  /** The settings that the worker reads, and the environment that it got, from which the next worker gets its own. */
  readonly env: NodeJS.ProcessEnv;
  readonly settings: NodeJS.ProcessEnv;
  readonly input: NodeJS.ProcessEnv;
  readonly reason: StartReason;
  readonly agents: AgentRounds;
  /** The runner of the caller. The worker never replaces it. */
  readonly given: RedactionRunner | undefined;
  /** The runner that the worker made last. It is closed when it is replaced and at the end of the run. */
  made: ThreadRunner | undefined;
  /** Runners that this run may still make. */
  runnersLeft: number;
  /** The runners of the scan for other agents, so that their texts use up none of those above. */
  readonly scanRunners: Runners;
  readonly root: Result<string>;
  readonly cache: RootCache;
  readonly bound: number;
  readonly sync: ReturnType<typeof hookFileSync>;
  folders: Result<readonly string[]> | undefined;
  /** Items that failed for a reason that a retry does not change. They stay queued. */
  readonly stuck: Set<string>;
  /** Items that wait for the next round, for example after a busy lock. */
  readonly later: Set<string>;
  /** A SessionStart item gave a catch-up of the known sources, and it has not reached the last known session. */
  catchUpDue: boolean;
  /** The last session that the catch-up of this worker compared. The next round goes on after it. */
  catchUpAfter: SessionId | null;
  /** A SessionStart item started the backfill, and it has not reached the end of every folder. */
  backfillDue: boolean;
  /** The last run of a catch-up or backfill failed. Another round would fail the same way. */
  passStuck: boolean;
  readonly tally: { done: number; refused: number; tombstoned: number; invalid: number; skippedSummaries: number };
}

function logCode(p: ProjectRef, code: ErrorCode, sessionId?: SessionId): void {
  // The log call checks that the project is trusted. A failed log never stops the worker.
  logError(p, sessionId === undefined ? { code } : { code, sessionId });
}

function held<T>(context: Context, fn: () => Result<T>): Result<T> {
  const { p, options } = context;
  return withLock(p, options.waitMs ?? LOCK_WAIT_MS, CAPTURE_HOLD_MS, () => fn(), lockOptions(options));
}

function sourceFolders(context: Context): Result<readonly string[]> {
  if (context.folders === undefined) {
    context.folders = context.root.ok
      ? acceptedSourceFolders(context.p, context.root.value, context.options.folders)
      : context.root;
  }
  return context.folders;
}

function classify(code: ErrorCode, phase: 'source' | 'write'): 'invalid' | 'retry' | 'fatal' {
  switch (code) {
    case 'BAD_INPUT': case 'NOT_FOUND': case 'NOT_A_PROJECT': case 'INPUT_TOO_LARGE': return 'invalid';
    case 'UNTRUSTED_FILE': return phase === 'source' ? 'invalid' : 'fatal';
    case 'NOT_ACTIVE': return 'fatal';
    default: return 'retry';
  }
}

function headOf(p: ProjectRef, checkout: Checkout): string | null {
  if (checkout === null) return null;
  const location = recheckProject(p);
  if (!location.ok || location.value.commonDir === null) return null;
  const { commonDir } = location.value;
  const gitDir = checkout === 'p' ? commonDir : join(commonDir, NAMES.gitWorktreesDir, checkout.slice(2));
  const head = gitHead(gitDir);
  return head.ok ? head.value : null;
}

/**
 * The runner for the next batch. A spent runner is replaced, so a batch never pays for the failures of an earlier
 * one. After `MAX_RUNNERS` runners the spent one stays: its next batch gives `IO_ERROR` and its item waits for the
 * next worker run.
 */
function runnerFor(context: Context): RedactionRunner {
  if (context.given !== undefined) return context.given;
  const { made } = context;
  if (made !== undefined && (!made.spent() || context.runnersLeft <= 0)) return made;
  made?.close();
  context.runnersLeft -= 1;
  const next = (context.options.makeRunner ?? createRedactionRunner)();
  context.made = next;
  return next;
}

const STALE_CONSENT = { kind: 'fatal', code: 'NOT_ACTIVE' } as const;

/** Refuse the session only while this worker's consent is still current. */
function refusal(consent: Consent | undefined): Outcome {
  return consent?.isCurrent() === false ? STALE_CONSENT : { kind: 'refused' };
}

function checkSessionConsent(context: Context, sessionId: SessionId): Outcome | undefined {
  const { consent, p } = context;
  if (consent === undefined) return undefined;
  const marked = consent.id !== null && hasConsentMark(p, sessionId, consent.id);
  if (!marked) return refusal(consent);
  return consent.isCurrent() ? undefined : STALE_CONSENT;
}

interface CaptureRequest {
  readonly sessionId: SessionId;
  readonly sources: readonly SessionSource[];
  readonly head: string | null;
  readonly endedAt: string | null;
  readonly rechecks: number;
}

/**
 * Parse the new lines of a session and write them, batch after batch. A source with no new complete line is read
 * again a few times, 250 ms apart, with no lock held: Claude Code may write its last line just after the hook.
 */
async function captureSources(context: Context, request: CaptureRequest): Promise<Outcome> {
  const { p, options } = context;
  const { sessionId } = request;
  const { consent } = context;
  const files = checkWriterFiles(p);
  if (!files.ok) return { kind: 'fatal', code: files.error.code };
  const tombstones = readTombstones(p);
  if (!tombstones.ok) return { kind: 'retry', code: tombstones.error.code };
  if (tombstones.value.some(tombstone => tombstone.session_id === sessionId)) return { kind: 'tombstoned' };

  const wait = options.sleep ?? sleepFor;
  let rechecks = 0;
  let conflicts = 0;
  let wrote = false;
  for (let batches = 0; batches < MAX_BATCHES; batches += 1) {
    if (consent?.isCurrent() === false) return STALE_CONSENT;
    // The pid file is a hint. A failed touch costs at most one extra worker, which the lock makes safe.
    touchWorkerPid(p, options.pid);
    const parsed = await parseSession({
      p, sessionId, sources: request.sources, head: request.head, endedAt: request.endedAt, runner: runnerFor(context),
      ...(consent?.at == null ? {} : { consentAt: consent.at }),
    });
    if (!parsed.ok) return { kind: classify(parsed.error.code, 'source'), code: parsed.error.code };
    const { batch, done, skippedSummaries } = parsed.value;
    if (parsed.value.refused === true) return refusal(consent);
    if ((batch?.events.length ?? 0) === 0 && done && !wrote && rechecks < request.rechecks) {
      rechecks += 1;
      await wait(options.tailWaitMs ?? TAIL_WAIT_MS);
      continue;
    }
    if (batch !== undefined) {
      const written = writeBatch(p, batch, options, consent?.isCurrent);
      if (!written.ok) {
        // Another writer changed the offsets since the parse. Parse again from the new offsets.
        if (written.error.code === 'CONCURRENT_CHANGE' && conflicts < MAX_CONFLICTS) {
          conflicts += 1;
          continue;
        }
        return { kind: classify(written.error.code, 'write'), code: written.error.code };
      }
      // The writer refuses only when the consent is no longer current.
      if (written.value.outcome === 'refused') return STALE_CONSENT;
      if (written.value.outcome === 'tombstoned') return { kind: 'tombstoned' };
      wrote = wrote || written.value.outcome !== 'nothing';
    }
    if (batch === undefined && consent?.isCurrent() === false) return STALE_CONSENT;
    context.tally.skippedSummaries += skippedSummaries;
    if (done) return { kind: 'done', wrote };
  }
  return { kind: 'retry', code: 'INPUT_TOO_LARGE' };
}

/** A scan takes a session that cannot be captured as skipped. A failure of the store stops the scan. */
async function captureForScan(
  context: Context, sessionId: SessionId, sources: readonly SessionSource[],
): Promise<Result<CaptureVerdict>> {
  const outcome = checkSessionConsent(context, sessionId) ??
    await captureSources(context, { sessionId, sources, head: null, endedAt: null, rechecks: 0 });
  switch (outcome.kind) {
    case 'done': return ok(outcome.wrote ? 'captured' : 'skipped');
    case 'refused': case 'tombstoned': return ok('skipped');
    case 'invalid':
      logCode(context.p, outcome.code, sessionId);
      return ok('skipped');
    case 'retry': case 'fatal': return err(outcome.code);
    default: {
      const unreachable: never = outcome;
      return unreachable;
    }
  }
}

interface Group {
  readonly sessionId: SessionId;
  readonly names: string[];
  readonly items: QueueItem[];
}

function groupItems(entries: readonly { readonly name: string; readonly item: QueueItem }[]): Group[] {
  const groups = new Map<SessionId, Group>();
  for (const { name, item } of entries) {
    const group = groups.get(item.session_id) ?? { sessionId: item.session_id, names: [], items: [] };
    group.names.push(name);
    group.items.push(item);
    groups.set(item.session_id, group);
  }
  return [...groups.values()];
}

/** Only a session start can come before its transcript. */
function onlyStarts(group: Group): boolean {
  return group.items.every(item => item.event === 'SessionStart');
}

/** A start that finds no transcript waits for it. */
function noSource(group: Group, code: ErrorCode): GroupOutcome {
  return code === 'NOT_FOUND' && onlyStarts(group) ? { kind: 'waiting', code } : { kind: classify(code, 'source'), code };
}

async function processGroup(context: Context, group: Group): Promise<GroupOutcome> {
  const last = group.items.at(-1);
  if (last === undefined) return { kind: 'invalid', code: 'BAD_INPUT' };
  const blocked = checkSessionConsent(context, group.sessionId);
  if (blocked !== undefined) return blocked;
  const folders = sourceFolders(context);
  if (!folders.ok || !context.root.ok) return noSource(group, folders.ok ? 'NOT_FOUND' : folders.error.code);
  const located = findSession(context.p, context.root.value, folders.value, group.sessionId, context.cache, {
    // The check before the first write covers every subagent file.
    requireAll: context.consent !== undefined && !findHeader(context.p, group.sessionId).ok,
  });
  if (!located.ok) return noSource(group, located.error.code);
  if (located.value === 'no-cwd-yet') {
    return { kind: onlyStarts(group) ? 'waiting' : 'invalid', code: 'NOT_A_PROJECT' };
  }
  return captureSources(context, {
    sessionId: group.sessionId, sources: [located.value.main, ...located.value.subagents],
    head: headOf(context.p, last.checkout), endedAt: last.event === 'SessionEnd' ? last.at : null,
    rechecks: context.options.tailRechecks ?? TAIL_RECHECKS,
  });
}

/** The outcome of each of these items is durable, or the item is dropped. Only then does it leave the queue. */
function removeEntries(context: Context, names: readonly string[]): Result<void> {
  if (names.length === 0) return ok(undefined);
  const removed = held(context, () => removeQueueEntries(context.p, names));
  return removed.ok ? ok(undefined) : removed;
}

interface Chunk {
  readonly entries: readonly { readonly name: string; readonly item: QueueItem }[];
  /** Stray names and items that do not parse. Each is logged and leaves the queue. */
  readonly dropped: readonly string[];
}

/** Read the items of one chunk. An untrusted item stops the drain before anything leaves the queue. */
function readChunk(context: Context, stray: readonly string[], names: readonly string[]): Result<Chunk> {
  const { p, tally } = context;
  const dropped: string[] = [];
  for (const name of stray) {
    logCode(p, 'BAD_INPUT');
    tally.invalid += 1;
    dropped.push(name);
  }
  const entries: { name: string; item: QueueItem }[] = [];
  for (const name of names) {
    const read = readQueueItem(p, name);
    if (read.ok) {
      entries.push({ name, item: read.value });
    } else if (context.consent?.isCurrent() === false) {
      return err('NOT_ACTIVE');
    } else if (read.error.code === 'UNTRUSTED_FILE') {
      return read;
    } else if (read.error.code !== 'NOT_FOUND') {
      logCode(p, read.error.code);
      tally.invalid += 1;
      dropped.push(name);
    }
  }
  return ok({ entries, dropped });
}

type Settled = { readonly remove: readonly string[] } | { readonly fatal: ErrorCode };

/** The items that can still wait, and those past the limit. */
function splitByAge(names: readonly string[], limitMs: number): [waiting: string[], expired: string[]] {
  const waiting = names.filter(name => isYoungerThan(name, limitMs));
  return [waiting, names.filter(name => !waiting.includes(name))];
}

/**
 * The scans do not need the session of the item. The first SessionStart of a project may find no transcript yet. A
 * start that waits stays in the queue, so it is due when it is new and again when it leaves, but not in between.
 */
function startsScans(group: Group, outcome: GroupOutcome): boolean {
  if (outcome.kind === 'fatal' || !group.items.some(item => item.event === 'SessionStart')) return false;
  return outcome.kind !== 'waiting' ||
    group.names.some(name => isYoungerThan(name, NEW_START_MS) || !isYoungerThan(name, CWD_WAIT_MAX_MS));
}

/** Count the outcome of one group and name the items that leave the queue. A fatal outcome stops the drain. */
function settleGroup(context: Context, group: Group, outcome: GroupOutcome): Settled {
  const { p, tally } = context;
  if ((outcome.kind === 'invalid' || outcome.kind === 'retry' || outcome.kind === 'waiting') && context.consent?.isCurrent() === false) {
    return { fatal: STALE_CONSENT.code };
  }
  if (startsScans(group, outcome)) {
    context.catchUpDue = true;
    context.backfillDue = context.consent === undefined;
  }
  switch (outcome.kind) {
    case 'done':
      tally.done += group.names.length;
      return { remove: group.names };
    case 'refused':
      tally.refused += group.names.length;
      return { remove: group.names };
    case 'tombstoned':
      tally.tombstoned += group.names.length;
      return { remove: group.names };
    case 'invalid':
      logCode(p, outcome.code, group.sessionId);
      tally.invalid += group.names.length;
      return { remove: group.names };
    case 'waiting': {
      const [waiting, expired] = splitByAge(group.names, CWD_WAIT_MAX_MS);
      for (const name of waiting) context.stuck.add(name);
      if (expired.length > 0) logCode(p, outcome.code, group.sessionId);
      tally.invalid += expired.length;
      return { remove: expired };
    }
    case 'retry': {
      logCode(p, outcome.code, group.sessionId);
      if (outcome.code === 'GIT_FAILED') {
        // The wait for Git can be long. Show that this worker is still alive.
        touchWorkerPid(p, context.options.pid);
        const [waiting, expired] = splitByAge(group.names, GIT_WAIT_MAX_MS);
        for (const name of waiting) context.stuck.add(name);
        tally.invalid += expired.length;
        return { remove: expired };
      }
      // A busy lock may be free next round. Any other failure would repeat.
      const target = outcome.code === 'LOCK_BUSY' || outcome.code === 'CONCURRENT_CHANGE' ? context.later : context.stuck;
      for (const name of group.names) target.add(name);
      return { remove: [] };
    }
    case 'fatal':
      if (outcome !== STALE_CONSENT) logCode(p, outcome.code, group.sessionId);
      return { fatal: outcome.code };
    default: {
      const unreachable: never = outcome;
      return unreachable;
    }
  }
}

async function drainQueue(context: Context): Promise<Result<void>> {
  for (let chunk = 0; chunk < MAX_CHUNKS; chunk += 1) {
    const listing = listQueue(context.p, context.bound);
    if (!listing.ok) return listing.error.code === 'NOT_FOUND' ? ok(undefined) : listing;
    const { items, stray } = listing.value;
    const names = items.filter(name => !context.stuck.has(name) && !context.later.has(name)).slice(0, CHUNK_ITEMS);
    if (names.length === 0 && stray.length === 0) return ok(undefined);
    const read = readChunk(context, stray, names);
    if (!read.ok) return read;
    for (const { name, item } of read.value.entries) context.sync.item(name, item);
    context.sync.directories();
    const removable = [...read.value.dropped];
    for (const group of groupItems(read.value.entries)) {
      const settled = settleGroup(context, group, await processGroup(context, group));
      if ('fatal' in settled) {
        const kept = removeEntries(context, removable);
        return kept.ok ? err(settled.fatal) : kept;
      }
      removable.push(...settled.remove);
    }
    const removed = removeEntries(context, removable);
    if (!removed.ok) return removed;
  }
  return ok(undefined);
}

function saveState(context: Context, change: (state: ArchiveState) => ArchiveState): Result<void> {
  const saved = held(context, () => {
    if (context.consent?.isCurrent() === false) return err('NOT_ACTIVE');
    const state = readState(context.p);
    return state.ok ? writeState(context.p, change(state.value)) : state;
  });
  return saved.ok ? ok(undefined) : saved;
}

function scanContexts(context: Context, tombstoned: ReadonlySet<string>): Result<{ catchUp: CatchUpContext; backfill: BackfillContext }> {
  const folders = sourceFolders(context);
  if (!folders.ok) return folders;
  if (!context.root.ok) return context.root;
  const state = readState(context.p);
  if (!state.ok) return state;
  const shared = { p: context.p, root: context.root.value, folders: folders.value, cache: context.cache, managed: context.consent !== undefined };
  const capture = (sessionId: SessionId, sources: readonly SessionSource[]) => captureForScan(context, sessionId, sources);
  return ok({
    catchUp: {
      ...shared, key: Buffer.from(state.value.hmac_key, 'hex'), capture,
      eligible: id => tombstoned.has(id) ? ok(false) : eligibleForScan(context, id),
    },
    backfill: {
      ...shared, tombstoned,
      capture: candidate => locateForScan(context, candidate.sessionId, capture),
    },
  });
}

function eligibleForScan(context: Context, id: SessionId): Result<boolean> {
  const blocked = checkSessionConsent(context, id);
  return blocked?.kind === 'fatal' ? err(blocked.code) : ok(blocked === undefined);
}

/** A backfill candidate gets the same sources as a queue item: its main file and its subagent files. */
async function locateForScan(
  context: Context, sessionId: SessionId,
  capture: (id: SessionId, sources: readonly SessionSource[]) => Promise<Result<CaptureVerdict>>,
): Promise<Result<CaptureVerdict>> {
  const managed = context.consent !== undefined;
  if (managed) {
    const eligible = eligibleForScan(context, sessionId);
    if (!eligible.ok) return eligible;
    if (!eligible.value) return ok('skipped');
    const header = findHeader(context.p, sessionId);
    if (header.ok) return ok('skipped');
    if (header.error.code !== 'NOT_FOUND') return header;
  }
  const folders = sourceFolders(context);
  if (!folders.ok) return folders;
  if (!context.root.ok) return ok('skipped');
  const located = locateSession(context.p, context.root.value, folders.value, sessionId, context.cache, { requireAll: managed });
  if (!located.ok) return located.error.code === 'GIT_FAILED' ? located : ok('skipped');
  return capture(sessionId, [located.value.main, ...located.value.subagents]);
}

function tombstonedIds(context: Context): Result<ReadonlySet<string>> {
  const tombstones = readTombstones(context.p);
  return tombstones.ok ? ok(new Set(tombstones.value.map(tombstone => tombstone.session_id))) : tombstones;
}

/** Claim the overflow flag if the listing shows one, or a queue over its bound. True if a pass is active. */
function claimPass(context: Context, listing: QueueListing): Result<boolean> {
  const over = listing.items.length > context.bound;
  if (!listing.overflow && !listing.claimed && !over) return ok(false);
  return held(context, () => {
    if (context.consent?.isCurrent() === false) return err('NOT_ACTIVE');
    if (over && !listing.overflow && !listing.claimed) {
      const raised = raiseOverflow(context.p);
      if (!raised.ok) return raised;
      if (context.consent?.isCurrent() === false) return err('NOT_ACTIVE');
    }
    const claim = claimOverflow(context.p);
    if (!claim.ok) return claim;
    if (claim.value === 'none') return ok(false);
    const state = readState(context.p);
    if (!state.ok) return state;
    if (state.value.overflow === null) {
      if (context.consent?.isCurrent() === false) return err('NOT_ACTIVE');
      const started = writeState(context.p, { ...state.value, overflow: NEW_PASS });
      if (!started.ok) return started;
    }
    return ok(true);
  });
}

/**
 * One bounded run of the overflow pass: the catch-up of every known source, then the whole backfill scan. The
 * progress is stored after each run. The claimed flag goes only after the last page of every folder.
 */
async function overflowRun(context: Context): Promise<Result<void>> {
  const state = readState(context.p);
  if (!state.ok) return state;
  const tombstoned = tombstonedIds(context);
  if (!tombstoned.ok) return tombstoned;
  const scan = scanContexts(context, tombstoned.value);
  if (!scan.ok) return scan;
  let progress = state.value.overflow ?? NEW_PASS;
  if (!progress.catchup_complete) {
    const step = await runCatchUp(scan.value.catchUp, progress.after_session_id, context.options.catchUpSessions ?? CATCHUP_SESSIONS);
    if (!step.ok) return step;
    progress = { ...progress, after_session_id: step.value.after, catchup_complete: step.value.complete };
    const saved = saveState(context, current => ({ ...current, overflow: progress }));
    if (!saved.ok || !progress.catchup_complete) return saved;
  }
  const step = await runBackfill(scan.value.backfill, progress.backfill, context.options.backfillLimits ?? BACKFILL_LIMITS);
  if (!step.ok) return step;
  progress = { ...progress, backfill: step.value.progress };
  if (!step.value.complete) return saveState(context, current => ({ ...current, overflow: progress }));
  const finished = held(context, () => {
    if (context.consent?.isCurrent() === false) return err('NOT_ACTIVE');
    const current = readState(context.p);
    if (!current.ok) return current;
    const cleared = writeState(context.p, { ...current.value, overflow: null });
    return cleared.ok ? releaseOverflow(context.p) : cleared;
  });
  return finished.ok ? ok(undefined) : finished;
}

/** The work that a SessionStart adds: the catch-up of the known sources, and a bounded run of the backfill. */
async function startupRun(context: Context): Promise<Result<void>> {
  // With no transcript folder there is nothing to scan, and no error to log.
  if (!context.root.ok && context.root.error.code === 'NOT_FOUND') {
    context.catchUpDue = false;
    context.backfillDue = false;
    return ok(undefined);
  }
  const tombstoned = tombstonedIds(context);
  if (!tombstoned.ok) return tombstoned;
  const scan = scanContexts(context, tombstoned.value);
  if (!scan.ok) return scan;
  if (context.catchUpDue) {
    const step = await runCatchUp(scan.value.catchUp, context.catchUpAfter, context.options.catchUpSessions ?? CATCHUP_SESSIONS);
    if (!step.ok) return step;
    // One run compares a bounded page of the known sessions. The next round goes on from its cursor.
    context.catchUpDue = !step.value.complete;
    context.catchUpAfter = step.value.complete ? null : step.value.after;
  }
  if (!context.backfillDue) return ok(undefined);
  const state = readState(context.p);
  if (!state.ok) return state;
  const step = await runBackfill(scan.value.backfill, state.value.backfill, context.options.backfillLimits ?? BACKFILL_LIMITS);
  if (!step.ok) return step;
  context.backfillDue = !step.value.complete;
  return saveState(context, current => ({ ...current, backfill: step.value.progress }));
}

function emptyListing(): QueueListing {
  return { items: [], stray: [], temps: [], overflow: false, claimed: false };
}

function readListing(context: Context): Result<QueueListing> {
  const listing = listQueue(context.p, context.bound);
  if (listing.ok) return listing;
  return listing.error.code === 'NOT_FOUND' ? ok(emptyListing()) : listing;
}

function syncBeforeRound(context: Context, listing: QueueListing): void {
  for (const name of listing.items) {
    if (context.sync.seen(name)) continue;
    const item = readQueueItem(context.p, name);
    if (item.ok) context.sync.item(name, item.value);
  }
  context.sync.directories();
  context.sync.logs();
}

async function runRound(context: Context): Promise<Result<void>> {
  const { p } = context;
  if (!recheckProject(p).ok) return err('NOT_ACTIVE');
  context.later.clear();
  const listing = readListing(context);
  if (!listing.ok) return listing;
  syncBeforeRound(context, listing.value);
  if (listing.value.temps.length > 0) {
    const cleaned = held(context, () => context.consent?.isCurrent() === false
      ? err('NOT_ACTIVE') : removeStaleTemps(p, listing.value.temps, Date.now()));
    if (!cleaned.ok) return cleaned;
  }
  const pass = claimPass(context, listing.value);
  if (!pass.ok) return pass;

  const drained = await drainQueue(context);
  if (!drained.ok) return drained;

  if (!pass.value && !context.catchUpDue && !context.backfillDue) return ok(undefined);
  const scan = pass.value ? await overflowRun(context) : await startupRun(context);
  if (!scan.ok) {
    if (isFatal(scan.error.code)) return scan;
    if (context.consent?.isCurrent() === false) return err('NOT_ACTIVE');
    logCode(p, scan.error.code);
    context.passStuck = true;
    context.catchUpDue = false;
    context.catchUpAfter = null;
    context.backfillDue = false;
  } else {
    context.passStuck = false;
  }
  return ok(undefined);
}

/** True if the captures of Claude Code have work: a queue item, a stray name, a flag or a scan that is due. */
function claudeWork(context: Context): Result<boolean> {
  const listing = readListing(context);
  if (!listing.ok) return listing;
  const { items, stray, overflow, claimed } = listing.value;
  const fresh = items.some(name => !context.stuck.has(name));
  return ok(fresh || stray.length > 0 || overflow || (claimed && !context.passStuck) || context.catchUpDue || context.backfillDue);
}

/** A queue item that this worker has not taken yet, a stray name or the overflow flag. */
function newItem(context: Context): boolean {
  const listing = readListing(context);
  if (!listing.ok) return false;
  const { items, stray, overflow } = listing.value;
  return items.some(name => !context.stuck.has(name) && !context.later.has(name)) || stray.length > 0 || overflow;
}

/** What the rounds for other agents get from this worker. */
function agentHost(context: Context): AgentHost {
  const { p, options, env } = context;
  const { now, pid, table, readers, scanLimits, waitMs, clock, indexer, onStep, pause } = options;
  return {
    p, managed: context.consent !== undefined, sleep: options.sleep ?? sleepFor,
    ...(pid === undefined ? {} : { pid }),
    claudeWork: () => {
      const work = claudeWork(context);
      return work.ok && work.value;
    },
    claudeScanDue: () => context.catchUpDue || context.backfillDue,
    captureClaude: () => runRound(context),
    scan: {
      env,
      runner: () => context.given ?? (context.scanRunners.spent() ? undefined : context.scanRunners.next()),
      // Asked before each write, so the pid file stays young during a long session. A managed project is never scanned.
      consent: () => {
        touchWorkerPid(p, pid);
        return true;
      },
      interrupted: () => {
        touchWorkerPid(p, pid);
        return newItem(context);
      },
      ...(now === undefined ? {} : { now }), ...(table === undefined ? {} : { table }),
      ...(readers === undefined ? {} : { readers }), ...(scanLimits === undefined ? {} : { limits: scanLimits }),
      ...(waitMs === undefined ? {} : { waitMs }), ...(clock === undefined ? {} : { clock }),
      ...(indexer === undefined ? {} : { indexer }), ...(onStep === undefined ? {} : { onStep }),
      ...(pause === undefined ? {} : { pause }),
    },
  };
}

/**
 * The first worker of a version in a stand-alone project names each active agent in the decision file, if the project
 * is still installed at the write.
 */
function coverAgents(context: Context): void {
  if (context.consent !== undefined) return;
  const { p, options } = context;
  const covered = coverNewAgents(p, context.reason, {
    allowed: () => isInstalled(p),
    ...(options.table === undefined ? {} : { table: options.table }),
    ...(options.now === undefined ? {} : { clock: options.now }),
  });
  if (!covered.ok) logCode(p, covered.error.code);
}

/** A project that is managed now, and was stand-alone before, leaves the list of this machine. */
function unlistManaged(p: ProjectRef, env: NodeJS.ProcessEnv): void {
  const managed = isManagedOnDisk(p);
  const home = homeOf(env);
  if (!managed.ok || !managed.value || home === undefined) return;
  const left = unlistProject(p, home);
  if (!left.ok) logCode(p, left.error.code);
}

/** May this worker try to add an entry for an agent with no row? At most one time in an hour for each project. */
function mayTryEntries(context: Context): boolean {
  const { p, options } = context;
  const now = (options.now ?? Date.now)();
  const tried = updateCache(p, present => present.tried !== undefined && Math.abs(now - present.tried) < TRY_EVERY_MS
    ? { value: false } : { cache: { ...present, tried: now }, value: true },
  options.waitMs === undefined ? {} : { waitMs: options.waitMs });
  if (!tried.ok) logCode(p, tried.error.code);
  return tried.ok && tried.value;
}

/** Put a stand-alone project of a person on the list, and add or repair our entries in other agents. */
function reachOtherAgents(context: Context, home: string, table: AgentTable): void {
  const { p, options, env: programEnv, settings, reason } = context;
  const env = { ...programEnv, ...settings };
  const rights = startRights(reason);
  // Each such worker makes sure of the row, so a stop between the two writes is repaired. A command can start a worker
  // after `uninstall`, and that one must not bring the project back. With no other agent on the machine there is no row.
  if (rights.writesDecision && isInstalled(p) && readDecision(p).state === 'valid' && otherAgentHere(table, env, home)) {
    const listed = listProject(p, home);
    if (!listed.ok) logCode(p, listed.error.code);
    // An `uninstall` can run between the question and the write, and take the project off the list before this row.
    if (!isInstalled(p)) {
      const left = leaveMachine(p, {
        env, programEnv, source: { node: process.execPath, entry: options.entry }, onProgram: () => touchWorkerPid(p, options.pid),
      });
      if (!left.ok) logCode(p, left.error.code);
      return;
    }
  }
  if (!rights.changesSettings || options.entry === undefined) return;
  const done = setUpEntries(p, {
    env, programEnv, source: { node: process.execPath, entry: options.entry }, table, mayAdd: () => mayTryEntries(context),
    // A program can take its whole time limit, so the pid file is touched before each one.
    onProgram: () => touchWorkerPid(p, options.pid),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  if (!done.ok) return logCode(p, done.error.code);
  for (const { code } of done.value) if (code !== undefined) logCode(p, code);
}

/**
 * The work of this machine, after the first round, so that the capture of Claude Code comes first. It holds no lock of
 * the project while a program runs. A version with no other active agent writes nothing into the home folder and reads
 * no settings file. A failure is a code in the log and never stops capture.
 */
function machineWork(context: Context): void {
  const table = context.options.table ?? AGENT_TABLE;
  const home = homeOf(context.env);
  if (context.consent !== undefined || home === undefined || !hasOtherAgent(table)) return;
  try {
    reachOtherAgents(context, home, table);
  } catch {
    logCode(context.p, 'INTERNAL');
  }
}

/** A successor can finish the extra wake, but it shares the same limit of one. */
function startNext(context: Context, host: AgentHost): void {
  const { p, options, reason } = context;
  if (options.entry === undefined || !needsNextWorker(host, context.agents)) return;
  const started = spawnWorker(p, {
    entry: options.entry, env: context.input, reason: reason === 'watch' ? 'server' : reason,
    extraWake: context.agents.extraWake,
    ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
    ...(options.table === undefined ? {} : { table: options.table }),
  });
  if (!started.ok) logCode(p, started.error.code);
}

function repairStart(context: Context): Result<void> {
  const { p, options, consent } = context;
  let rebuild = false;
  for (let run = 0; run < REPAIR_RUNS; run += 1) {
    const repaired = repairAtStart(p, options, consent?.isCurrent);
    if (!repaired.ok) return repaired;
    rebuild = rebuild || repaired.value.rebuild;
    if (repaired.value.complete) break;
  }
  if (rebuild) {
    // The lock of repair is free here: a new generation is built outside it, and its run cleans up. A busy
    // maintenance run, or a failure, leaves the old index for the next start. A guard failure of the index never
    // stops capture.
    if (consent?.isCurrent() === false) return err('NOT_ACTIVE');
    const replaced = replaceIndex(p);
    if (replaced.ok) return ok(undefined);
    if (replaced.error.code === 'NOT_ACTIVE') return replaced;
  }
  // The cleanup waits for nothing. A busy maintenance run, or a failure of one file, leaves it for the next start.
  const cleaned = cleanStaging(p, consent?.isCurrent);
  if (!cleaned.ok && isFatal(cleaned.error.code)) return cleaned;
  return ok(undefined);
}

/**
 * The expiry pass of contract 10, after a capture. It runs at most once a day (the pass keeps its own day mark) and
 * waits for nothing: a busy maintenance run leaves it for the next capture. Only a project that is no longer active
 * stops the worker. Any other failure is logged by its code, and capture goes on.
 */
function expireAfterCapture(context: Context): Result<void> {
  const { p, options } = context;
  if (context.consent?.isCurrent() === false) return err('NOT_ACTIVE');
  if (context.tally.done === 0 && context.agents.added === 0) return ok(undefined);
  const expired = expireSessions(p, {
    ...(context.consent === undefined ? {} : { isCurrent: context.consent.isCurrent }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.indexer === undefined ? {} : { indexer: options.indexer }),
  });
  if (expired.ok || expired.error.code === 'LOCK_BUSY') return ok(undefined);
  if (expired.error.code === 'NOT_ACTIVE') return expired;
  logCode(p, expired.error.code);
  return ok(undefined);
}

async function work(context: Context): Promise<Result<WorkerReport>> {
  const { p, options } = context;
  const first = readListing(context);
  if (first.ok) syncBeforeRound(context, first.value);
  else context.sync.logs();
  const started = repairStart(context);
  if (!started.ok) return started;
  coverAgents(context);
  const host = agentHost(context);
  const maxRounds = options.maxRounds ?? MAX_ROUNDS;
  let rounds = 0;
  while (rounds < maxRounds) {
    rounds += 1;
    const round = await runRound(context);
    if (!round.ok) return round;
    const others = await runAgentRound(host, context.agents);
    if (!others.ok) return others;
    if (rounds === 1) machineWork(context);
    // The pid file is still ours here, so no second worker starts while the pass holds the locks.
    const expiry = expireAfterCapture(context);
    if (!expiry.ok) return expiry;
    options.between?.('before-pid-release');
    const released = releaseWorkerPid(p);
    if (!released.ok) return released;
    options.between?.('after-pid-release');
    // The queue is read again after the pid file is gone, so an item that came just before it is not lost.
    const more = claudeWork(context);
    if (!more.ok) return more;
    if (!more.value && !agentWork(host, context.agents)) break;
    if (rounds >= maxRounds) {
      // The pid file is gone here, so the next worker can take it.
      startNext(context, host);
      break;
    }
    const again = acquireWorkerPid(p, options.pid);
    if (!again.ok) return again;
    if (again.value === 'busy') break;
  }
  return ok({ outcome: 'ran', rounds, ...context.tally });
}

const ENV_KEYS = [
  // PATH, TMPDIR and LANG are for the programs of other agents.
  'HOME', 'PATH', 'TMPDIR', 'LANG', NAMES.claudeConfigDirEnv, NAMES.claudeProjectDirEnv, NAMES.internalEnv, NAMES.projectRootEnv,
  NAMES.consentFileEnv, NAMES.startReasonEnv, EXTRA_WAKE_ENV, 'USERPROFILE',
] as const;

/**
 * Copy the settings that the worker reads and the variables that move the sessions of the active agents.
 * Keep empty values and invalid paths distinct.
 */
function copyEnv(input: unknown, table: AgentTable): Result<{
  readonly env: NodeJS.ProcessEnv; readonly settings: NodeJS.ProcessEnv;
}> {
  try {
    if (typeof input !== 'object' || input === null) return err('BAD_INPUT');
    const copy: NodeJS.ProcessEnv = {};
    for (const key of new Set<string>([...ENV_KEYS, ...activeVariables(table)])) {
      const value: unknown = Reflect.get(input, key);
      if (typeof value === 'string') copy[key] = value;
      else if (key === NAMES.consentFileEnv && value !== undefined) copy[key] = '';
    }
    const settings: NodeJS.ProcessEnv = {};
    for (const name of settingsOnlyVariables(table)) {
      const value: unknown = Reflect.get(input, name) ?? Reflect.get(input, settingEnvKey(name));
      if (typeof value === 'string') settings[name] = value;
    }
    return ok({ env: Object.freeze(copy), settings: Object.freeze(settings) });
  } catch {
    return err('BAD_INPUT');
  }
}

/**
 * The capture worker (contract 9.1b). It finds its project again from `CLAUDE_PROJECT_DIR`, runs all four project
 * checks, and writes nothing if they fail or if the root differs from `ARCHIVE_PROJECT_ROOT`. It checks the writer
 * files before it creates `worker.pid`. Then it syncs the hook files, repairs and drains
 * the queue oldest first in rounds (at most 20), and leaves what remains for the next hook. In each round the sessions
 * of other agents come after that; with more of those to scan at the last round, it starts the next worker. A failure
 * is a result, never a throw.
 */
export async function runCaptureWorker(input: NodeJS.ProcessEnv, given: WorkerOptions = {}): Promise<Result<WorkerReport>> {
  const options: WorkerOptions = { ...given, indexer: given.indexer ?? createIndexer() };
  const copied = copyEnv(input, options.table ?? AGENT_TABLE);
  if (!copied.ok) return copied;
  const { env, settings } = copied.value;
  if (env[NAMES.internalEnv] !== '1') return err('NOT_ACTIVE');
  const claimed = env[NAMES.projectRootEnv];
  if (claimed === undefined || !isAbsolute(claimed)) return err('BAD_INPUT');
  const active = checkActiveProject(env[NAMES.claudeProjectDirEnv] ?? claimed);
  if (!active.ok) return active;
  if (active.value.root !== claimed) return err('NOT_ACTIVE');
  // Also when the worker then stops for a consent that is not there.
  unlistManaged(active.value, env);
  const consent = readConsent(active.value, env[NAMES.consentFileEnv]);
  if (consent?.id === null) return err('NOT_ACTIVE');
  const worker = consent === undefined ? standaloneWorkerProject(active.value) : active;
  if (!worker.ok) return worker;
  const p = worker.value;
  const files = checkWriterFiles(p);
  if (!files.ok) return files;
  const acquired = acquireWorkerPid(p, options.pid);
  if (!acquired.ok) return acquired;
  const tally = { done: 0, refused: 0, tombstoned: 0, invalid: 0, skippedSummaries: 0 };
  if (acquired.value === 'busy') return ok({ outcome: 'busy', rounds: 0, ...tally });

  const reason = parseStartReason(env[NAMES.startReasonEnv]);
  const extraWake = parseExtraWake(env[EXTRA_WAKE_ENV]);
  const context: Context = {
    p, options, consent, given: options.runner, made: undefined, runnersLeft: MAX_RUNNERS,
    scanRunners: runnerPool(options.makeRunner ?? (() => createRedactionRunner())),
    env, settings, input, reason, agents: newAgentRounds(reason === 'watch' && extraWake === 'free' ? 'owed' : extraWake),
    root: sourceRoot(env), cache: new Map(), bound: options.queueBound ?? QUEUE_BOUND,
    folders: undefined, stuck: new Set(), later: new Set(), catchUpDue: false, catchUpAfter: null, backfillDue: false,
    passStuck: false, sync: hookFileSync(p, code => logCode(p, code), options.syncHookPath),
    tally,
  };
  try {
    return await work(context);
  } catch {
    return err('INTERNAL');
  } finally {
    releaseWorkerPid(p);
    context.made?.close();
    context.scanRunners.close();
  }
}
