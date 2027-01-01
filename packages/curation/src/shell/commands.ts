import { err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { factsOf } from '../core/curator-io.js';
import type { ShellResult } from '../core/errors.js';
import {
  buildShow, buildStatus, citationOf, goneSource, notInstalled, sumOtherAgents, summarizePending, viewItem, viewSource,
} from '../core/report.js';
import type {
  CitationView, CuratorStatus, ForgetResume, ItemCitation, ListNote, Listing, ListReport, MutationName, MutationReport,
  PromoteReport, PurgeCommandReport, RemovedNote, ReviewDate, ShowReport, SourceSummary, StateCount, StatusReport, WaitingNote, WaitReason,
} from '../core/report.js';
import { freeActivePlace, isTyped, MAX_ACTIVE, MAX_ACTIVE_PER_TYPE } from '../core/rules.js';
import type { ItemCounts, RuleItem } from '../core/rules.js';
import type { Runner } from '../core/runners.js';
import { nextReview } from '../core/schedule.js';
import { isItemCode, parseItemId } from '../core/schema.js';
import type { ItemId, ItemRef } from '../core/schema.js';
import { dailyUsageFault, readDailyUsage } from './daily-budget.js';
import { withTx } from './db.js';
import type { ReadTx, Store, StoreDeadline } from './db.js';
import { refreshIndexFile } from './index-file.js';
import { archive, noStages } from './ports.js';
import type { ArchivePort, StagePort } from './ports.js';
import { dropAbsentIntent, promoteItem, recoverPromotion, secondSkillFiles } from './promote.js';
import type { PromoteEnv, PromotionOutcome, RecoveryOutcome } from './promote.js';
import { DEFAULT_BUSY_MS, resumeRecorded, withStore } from './purge.js';
import type { FinishArchive } from './purge.js';
import { purgeItems, readPendingRows } from './purge-tx.js';
import type { PendingRow } from './purge-tx.js';
import { REVIEW_PART_CURSOR, reviewSpan } from './review-store.js';
import { curatorStatus } from './runner-choice.js';
import type { ReadArchive } from './runner-choice.js';
import {
  applyUserMutation, countGoneSources, countReadyLooks, countReviewable, loadItems, readBudgets, readCitations, readCounts,
  newestGrave, readGraves, readIdentity, readNotices, readParked, readReviewChanges, readRunnerWait, readStateCounts, readWaitingText, replacementSourcesIn, resolveItemRef,
} from './store.js';
import type { Buried, StoreBudgets, StoredItem } from './store.js';
import { readReplacementAge, storedEntry } from './worker-facts.js';

/**
 * The library commands of the curation module. A descriptor has a name, a parse step for the arguments
 * at the boundary and a run function that returns a result with a plain data report. The module registers
 * no route, no registry entry and no hook: the CLI composes these descriptors.
 */
export type CommandName = 'status' | 'list' | 'show' | 'purge' | 'promote' | MutationName;

/** The archive calls that the commands use. The default is the bound public export. */
export type CommandArchive = FinishArchive & PromoteEnv['archive'] & ReadArchive &
  Pick<ArchivePort, 'agentSessionCounts' | 'readEvents' | 'sessionOrigins'>;

export interface CommandOptions {
  readonly archive?: CommandArchive;
  /** The stage files of a promotion. The default holds none. */
  readonly stages?: StagePort;
  /** The programs that can write lessons, for `status`. The default is the table of the supported ones. */
  readonly runners?: readonly Runner[];
  readonly now?: () => number;
  /** The time budget of one command: the open of the store and every store step of the command share it. */
  readonly busyMs?: number;
  /** The monotonic clock (milliseconds) of the time budget. The default is `performance.now`. */
  readonly clock?: () => number;
}

export interface CommandDescriptor<Args, Report> {
  readonly name: CommandName;
  /** Parse the positional arguments. An argument is never echoed in an error. */
  readonly parse: (input: unknown) => ShellResult<Args>;
  readonly run: (p: ProjectRef, args: Args, options?: CommandOptions) => ShellResult<Report>;
}

export type NoArgs = Readonly<Record<never, never>>;

interface CommandDeps {
  readonly archive: CommandArchive;
  readonly stages: StagePort;
  readonly now: () => number;
  readonly busyMs: number;
  readonly clock?: () => number;
}

function depsOf(options: CommandOptions = {}): CommandDeps {
  return {
    archive: options.archive ?? archive, stages: options.stages ?? noStages, now: options.now ?? Date.now,
    busyMs: options.busyMs ?? DEFAULT_BUSY_MS,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  };
}

/** The positional arguments of a command: exactly `count` strings. */
function positional(input: unknown, count: number): ShellResult<readonly string[]> {
  if (!Array.isArray(input) || input.length !== count) return err('BAD_INPUT');
  const values: readonly unknown[] = input;
  const args: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') return err('BAD_INPUT');
    args.push(value);
  }
  return ok(args);
}

const parseNoArgs = (input: unknown): ShellResult<NoArgs> => {
  const args = positional(input, 0);
  return args.ok ? ok(Object.freeze({})) : args;
};

function reviewDate(
  tx: ReadTx, enabled: boolean, budgets: StoreBudgets, counts: readonly StateCount[], nowMs: number,
): ShellResult<ReviewDate> {
  if (!enabled) return ok({ kind: 'disabled' });
  if (tx.get('SELECT 1 AS present FROM cursors WHERE name = ?', REVIEW_PART_CURSOR) !== undefined) {
    return ok({ kind: 'in-progress' });
  }
  if (!counts.some(row => row.state === 'active' && row.count > 0)) return ok({ kind: 'no-active' });
  const reviewable = countReviewable(tx);
  if (!reviewable.ok) return reviewable;
  if (reviewable.value === 0) return ok({ kind: 'all-pinned' });
  const { lastReviewMs, reviewClockMs: clockMs, reviewNew: newActive, reviewDue: flagged } = budgets;
  const next = nextReview({ nowMs, lastReviewMs, clockMs, newActive, flagged, reviewable: reviewable.value });
  if (!next.ok) return next;
  return ok(next.value.kind === 'date' ? next.value : { kind: next.value.kind === 'due' ? 'due' : 'no-clock' });
}

function readStatus(
  store: Store, deadline: StoreDeadline, nowMs: number, curator: (waitCode: string | null) => CuratorStatus,
): ShellResult<StatusReport> {
  return withTx(store, { mode: 'read', deadline }, tx => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    const counts = readStateCounts(tx);
    if (!counts.ok) return counts;
    const readyForLook = countReadyLooks(tx, store.version);
    if (!readyForLook.ok) return readyForLook;
    const pending = readPendingRows(tx);
    if (!pending.ok) return pending;
    const goneSources = countGoneSources(tx);
    if (!goneSources.ok) return goneSources;
    const notices = readNotices(tx);
    if (!notices.ok) return notices;
    const parked = readParked(tx);
    if (!parked.ok) return parked;
    const budgets = readBudgets(tx);
    if (!budgets.ok) return budgets;
    const next = reviewDate(tx, identity.value.enabled, budgets.value, counts.value, nowMs);
    if (!next.ok) return next;
    const span = reviewSpan(tx);
    if (!span.ok) return span;
    const changedItems = readReviewChanges(tx, budgets.value.lastReviewMs, span.value);
    if (!changedItems.ok) return changedItems;
    const waiting = readWaitingText(tx, store.version);
    if (!waiting.ok) return waiting;
    const daily = readDailyUsage(store, tx, nowMs);
    return ok(Object.freeze({ ...buildStatus({
      identity: identity.value, counts: counts.value, pending: pending.value, goneSources: goneSources.value,
      readyForLook: readyForLook.value,
      notices: notices.value, parked: parked.value,
      review: { lastReviewMs: budgets.value.lastReviewMs, next: next.value, changedItems: changedItems.value,
        due: next.value.kind === 'due' || next.value.kind === 'in-progress' },
    }), waitingText: waiting.value, curator: curator(readRunnerWait(tx)),
    ...(daily.ok ? { dailyUsage: daily.value } : { dailyUsage: null, dailyUsageFault: dailyUsageFault(store) }) }));
  });
}

/**
 * Add what the files of the project say: the second skill files of purged promoted skills, and what waits among the
 * sessions of other agents. Counts that cannot be read add nothing.
 */
function withFileFacts(p: ProjectRef, report: StatusReport, archive: CommandArchive): StatusReport {
  if (!report.installed) return report;
  const alsoIn = secondSkillFiles(p, report.promotedNotices.paths);
  const promotedNotices = alsoIn.length === 0 ? report.promotedNotices
    : Object.freeze({ ...report.promotedNotices, alsoIn });
  const counts = archive.agentSessionCounts(p);
  const otherAgents = counts.ok ? sumOtherAgents(counts.value) : undefined;
  return Object.freeze({ ...report, promotedNotices, ...(otherAgents === undefined ? {} : { otherAgents }) });
}

/**
 * Report the state of the store: counts by state and type, pending forgets, purge debt, sources gone,
 * promoted-skill notices, parked batches, the review state and what waits among the sessions of other agents. The
 * command upgrades an old store when it can. A project without a store reports as not installed. The report holds counts,
 * codes and paths and never item text.
 */
export const statusCommand: CommandDescriptor<NoArgs, StatusReport> = Object.freeze({
  name: 'status',
  parse: parseNoArgs,
  run: (p: ProjectRef, _args: NoArgs, options?: CommandOptions): ShellResult<StatusReport> => {
    const deps = depsOf(options);
    const curator = (waitCode: string | null) => curatorStatus(p, deps.archive, waitCode, options?.runners);
    const report = withStore(p, deps, (store, deadline) => readStatus(store, deadline, deps.now(), curator), 'command');
    if (!report.ok) return report.error.code === 'NOT_FOUND' ? ok(notInstalled) : report;
    // Read after the store is closed, so no read of these files lies inside its transaction.
    return ok(withFileFacts(p, report.value, deps.archive));
  },
});

export interface ItemCommandArgs {
  readonly itemId: ItemId;
}

/**
 * One item id: validated with the core parse before any store is opened. An id of a wrong form is a wrong argument of
 * the person, not the code of a stored row.
 */
const parseItemArgs = (input: unknown): ShellResult<ItemCommandArgs> => {
  const args = positional(input, 1);
  if (!args.ok) return args;
  const itemId = parseItemId(args.value[0]);
  return itemId.ok ? ok(Object.freeze({ itemId: itemId.value })) : err('BAD_INPUT');
};

export interface NoteCommandArgs {
  readonly itemId: ItemRef;
}

const parseNoteArgs = (input: unknown): ShellResult<NoteCommandArgs> => {
  const args = positional(input, 1);
  if (!args.ok) return args;
  const [ref] = args.value;
  return isItemCode(ref) ? ok({ itemId: ref }) : parseItemArgs(input);
};

interface StoredView {
  readonly item: StoredItem;
  readonly citations: Listing<ItemCitation>;
}

export interface ListArgs {
  readonly part: 'default' | 'waiting' | 'removed';
  readonly json: boolean;
}

const LIST_FLAGS = ['--waiting', '--removed', '--json'];

function parseListArgs(input: unknown): ShellResult<ListArgs> {
  if (!Array.isArray(input) || input.length > LIST_FLAGS.length) return err('BAD_INPUT');
  const flags: readonly unknown[] = input;
  if (flags.some(flag => !LIST_FLAGS.some(allowed => allowed === flag)) || new Set(flags).size !== flags.length) {
    return err('BAD_INPUT');
  }
  const waiting = flags.includes('--waiting');
  const removed = flags.includes('--removed');
  if (waiting && removed) return err('BAD_INPUT');
  const part = waiting ? 'waiting' : removed ? 'removed' : 'default';
  return ok({ part, json: flags.includes('--json') });
}

interface ListSnapshot {
  readonly notes: readonly StoredView[];
  readonly graves: readonly Buried[];
  readonly counts: ItemCounts;
}

function readList(store: Store, deadline: StoreDeadline, removed: boolean): ShellResult<ListSnapshot> {
  return withTx(store, { mode: 'read', deadline }, tx => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    const counts = readCounts(tx);
    if (!counts.ok) return counts;
    const loaded = loadItems(tx, removed ? "i.state NOT IN ('active', 'candidate')" : "i.state IN ('active', 'candidate')", []);
    if (!loaded.ok) return loaded;
    const notes: StoredView[] = [];
    for (const item of loaded.value) {
      const citations = readCitations(tx, item.id);
      if (!citations.ok) return citations;
      notes.push({ item, citations: citations.value });
    }
    const graves = removed ? readGraves(tx) : ok([]);
    return graves.ok ? ok({ notes, graves: graves.value, counts: counts.value }) : graves;
  });
}

function listSources(
  p: ProjectRef, { fields, sources }: Pick<RuleItem, 'fields' | 'sources'>, citations: readonly ItemCitation[], archive: CommandArchive,
): SourceSummary {
  const ids = sources.filter(({ gone }) => !gone).map(({ sessionId }) => sessionId);
  const origins = fields.type === 'wish' && ids.length > 0 ? archive.sessionOrigins(p, ids) : undefined;
  let lastAtMs = -Infinity;
  let typedAtMs = -Infinity;
  for (const link of citations) {
    if (link.gone) continue;
    const resolved = archive.resolveCitation(p, citationOf(link));
    if (!resolved.ok || 'deleted' in resolved.value) continue;
    const atMs = Date.parse(resolved.value.ts);
    if (Number.isFinite(atMs)) lastAtMs = Math.max(lastAtMs, atMs);
    const sessionId = ids.find(id => id === link.sessionId);
    const origin = sessionId === undefined || !origins?.ok ? undefined : origins.value.get(sessionId);
    if (origin === undefined || sessionId === undefined || origin.class !== 1) continue;
    const entry = storedEntry(p, archive, origin, sessionId, resolved.value);
    if (!entry.ok || entry.value === undefined) continue;
    const facts = factsOf(entry.value);
    if (isTyped(facts) && facts.atMs !== null) typedAtMs = Math.max(typedAtMs, facts.atMs);
  }
  return { sessions: ids.length, lastAtMs: Number.isFinite(lastAtMs) ? lastAtMs : null,
    typedAtMs: Number.isFinite(typedAtMs) ? typedAtMs : null };
}

function waitsFor(item: StoredItem, snapshot: ListSnapshot): WaitReason {
  if (item.look === 'wait') return 'a new event';
  if (item.look === 'none') return 'more support';
  const replacing = snapshot.notes.find(({ item: note }) => note.id === item.replaces && note.state === 'active');
  const counts = replacing === undefined ? ok(snapshot.counts) : freeActivePlace(snapshot.counts, replacing.item);
  const active = counts.ok ? counts.value.active : snapshot.counts.active;
  return active[item.fields.type] >= MAX_ACTIVE_PER_TYPE || Object.values(active).reduce((sum, n) => sum + n, 0) >= MAX_ACTIVE
    ? 'a free place' : 'the second look';
}

function listReport(p: ProjectRef, snapshot: ListSnapshot, archive: CommandArchive, onlyWaiting: boolean): ListReport {
  const active: ListNote[] = [];
  const waiting: WaitingNote[] = [];
  for (const note of snapshot.notes) {
    if (onlyWaiting && note.item.state === 'active') continue;
    const view = { item: viewItem(note.item), sources: listSources(p, note.item, note.citations.shown, archive) };
    if (note.item.state === 'active') active.push(view);
    else waiting.push({ ...view, waitsFor: waitsFor(note.item, snapshot), replaces: note.item.replaces });
  }
  return onlyWaiting ? { waiting } : { active, waiting };
}

function removedReport(p: ProjectRef, snapshot: ListSnapshot, archive: CommandArchive): ListReport {
  const removed: RemovedNote[] = snapshot.notes.map(({ item, citations }) =>
    ({ item: viewItem(item), sources: listSources(p, item, citations.shown, archive) }));
  for (const { id, fields, sources, ...grave } of snapshot.graves) {
    removed.push({ ...grave, item: { id, state: 'buried', ...fields }, sources: listSources(p, { fields, sources }, grave.citations, archive) });
  }
  return { removed };
}

function emptyList(part: ListArgs['part']): ListReport {
  if (part === 'removed') return { removed: [] };
  return part === 'waiting' ? { waiting: [] } : { active: [], waiting: [] };
}

export const listCommand: CommandDescriptor<ListArgs, ListReport> = Object.freeze({
  name: 'list',
  parse: parseListArgs,
  run: (p: ProjectRef, args: ListArgs, options?: CommandOptions): ShellResult<ListReport> => {
    const deps = depsOf(options);
    const snapshot = withStore(p, deps, (store, deadline) => readList(store, deadline, args.part === 'removed'), 'command');
    if (!snapshot.ok) return snapshot.error.code === 'NOT_FOUND' ? ok(emptyList(args.part)) : snapshot;
    return ok(args.part === 'removed' ? removedReport(p, snapshot.value, deps.archive)
      : listReport(p, snapshot.value, deps.archive, args.part === 'waiting'));
  },
});

function readItem(store: Store, ref: ItemRef, deadline: StoreDeadline): ShellResult<StoredView | Buried> {
  return withTx<StoredView | Buried>(store, { mode: 'read', deadline }, tx => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    const id = resolveItemRef(tx, ref, true);
    if (!id.ok) return id;
    const loaded = loadItems(tx, 'i.id = ?', [id.value]);
    if (!loaded.ok) return loaded;
    const [item] = loaded.value;
    if (item === undefined) {
      const grave = newestGrave(tx, id.value);
      if (!grave.ok) return grave;
      return grave.value === undefined ? err('NOT_FOUND') : ok(grave.value);
    }
    const citations = readCitations(tx, id.value);
    return citations.ok ? ok({ item, citations: citations.value }) : citations;
  });
}

/** Ask the archive about each listed citation. A source that retention removed costs no call. */
function resolveCitations(p: ProjectRef, listing: Listing<ItemCitation>, deps: CommandDeps): Listing<CitationView> {
  const shown = listing.shown.map(link => Object.freeze({
    citation: citationOf(link),
    source: link.gone ? goneSource : viewSource(deps.archive.resolveCitation(p, citationOf(link))),
  }));
  return Object.freeze({ total: listing.total, shown: Object.freeze(shown) });
}

export interface ShowArgs extends NoteCommandArgs {
  readonly json?: true;
}

function parseShowArgs(input: unknown): ShellResult<ShowArgs> {
  if (!Array.isArray(input) || input.length !== 2) return parseNoteArgs(input);
  const args = positional(input, 2);
  if (!args.ok) return args;
  if (!args.value.includes('--json')) return err('BAD_INPUT');
  const ref = parseNoteArgs(args.value.filter(arg => arg !== '--json'));
  return ref.ok ? ok({ ...ref.value, json: true }) : ref;
}

/**
 * Show one item: its fields, its source citations and the head commit of each cited event that the archive
 * still holds. A deleted or unavailable source prints as such, with a code and never event text.
 * An unknown item changes nothing. The archive is asked after the store is closed.
 */
export const showCommand: CommandDescriptor<ShowArgs, ShowReport> = Object.freeze({
  name: 'show',
  parse: parseShowArgs,
  run: (p: ProjectRef, args: ShowArgs, options?: CommandOptions): ShellResult<ShowReport> => {
    const deps = depsOf(options);
    const read = withStore(p, deps, (store, deadline) => readItem(store, args.itemId, deadline), 'command');
    if (!read.ok) return read;
    if ('item' in read.value) return ok(buildShow(read.value.item, resolveCitations(p, read.value.citations, deps)));
    const { id, fields, graveId, removedAtMs, reason, replaces, citations } = read.value;
    return ok({ item: { id, state: 'buried', ...fields }, grave: { id: graveId, removedAtMs, reason, replaces },
      citations: resolveCitations(p, { total: citations.length, shown: citations }, deps).shown, moreCitations: 0 });
  },
});

function readPending(store: Store, deadline: StoreDeadline): ShellResult<readonly PendingRow[]> {
  return withTx(store, { mode: 'read', deadline }, tx => readPendingRows(tx));
}

/**
 * Finish the recorded successful forgets through the purge logic of the forget participant. A forget with no
 * recorded success is left alone and asks the archive nothing. A busy archive or store, or a spent deadline,
 * stops the resume: the block stays and the report names the code. The two reads of the pending rows run on
 * a spent deadline too, so the report of a purge that already removed the data is never lost.
 */
function resumeForgets(store: Store, deps: CommandDeps, deadline: StoreDeadline): ShellResult<ForgetResume> {
  const before = readPending(store, deadline);
  if (!before.ok) return before;
  const resumed = resumeRecorded(store, deps, before.value, deadline);
  const after = readPending(store, deadline);
  if (!after.ok) return after;
  return ok(Object.freeze({
    resumedSessions: resumed.ok ? resumed.value : 0,
    pending: summarizePending(after.value),
    blockedBy: resumed.ok ? null : resumed.error.code,
  }));
}

function purgeItem(store: Store, itemId: ItemId, deps: CommandDeps, deadline: StoreDeadline): ShellResult<PurgeCommandReport> {
  const purged = purgeItems(store, deps, [itemId], deadline);
  if (!purged.ok) {
    // An open cleanup still removed the item, so the index file must follow the store. Any other refusal changed nothing.
    if (purged.error.code === 'CURATION_PURGE_INCOMPLETE') refreshIndexFile(store, deps, deadline);
    return purged;
  }
  const forgets = resumeForgets(store, deps, deadline);
  const refreshed = refreshIndexFile(store, deps, deadline);
  if (!forgets.ok) return forgets;
  if (!refreshed.ok) return refreshed;
  const { items, history, graveyard, notices } = purged.value;
  return ok(Object.freeze({ itemId, removed: Object.freeze({ items, history, graveyard, notices }), forgets: forgets.value }));
}

/**
 * Purge one item and every copy of it through the guarded writer, with one text-free operation row.
 * It runs when the identity is disabled and keeps a promoted-skill notice. An unknown item is `NOT_FOUND`
 * and changes nothing. After a successful purge it finishes any forget whose success is recorded; a forget
 * without a recorded success keeps its block, and the report names the retry. A failed cleanup after the
 * purge is `CURATION_PURGE_INCOMPLETE`: the data is gone and the status shows `purge incomplete`.
 */
export const purgeCommand: CommandDescriptor<ItemCommandArgs, PurgeCommandReport> = Object.freeze({
  name: 'purge',
  parse: parseItemArgs,
  run: (p: ProjectRef, args: ItemCommandArgs, options?: CommandOptions): ShellResult<PurgeCommandReport> => {
    const deps = depsOf(options);
    return withStore(p, deps, (store, deadline) => purgeItem(store, args.itemId, deps, deadline));
  },
});

function mutateItem(
  p: ProjectRef, store: Store, mutation: MutationName, itemId: ItemRef, deps: CommandDeps, deadline: StoreDeadline,
): ShellResult<MutationReport> {
  const state = withTx(store, { mode: 'read', deadline }, tx => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    const ref = mutation === 'accept' && identity.value.enabled ? resolveItemRef(tx, itemId) : undefined;
    const sources = ref?.ok === true ? replacementSourcesIn(tx, ref.value) : ok(null);
    return sources.ok ? ok({ identity: identity.value, sources: sources.value, expectedItemId: ref?.ok ? ref.value : undefined }) : sources;
  });
  if (!state.ok) return state;
  const { identity, sources, expectedItemId } = state.value;
  const age = sources === null ? ok(undefined) : readReplacementAge(p, deps.archive, sources, identity.revision);
  if (!age.ok) return age;
  const outcome = applyUserMutation(store, { mutation, itemId, nowMs: deps.now(), generation: identity.generation,
    ...(expectedItemId === undefined ? {} : { expectedItemId }),
    ...(age.value === undefined ? {} : { replacementAge: age.value }) }, deadline);
  if (!outcome.ok) return outcome;
  // Also a mutation that found nothing to change brings the file in line, so a retry after a failed refresh repairs it.
  const refreshed = refreshIndexFile(store, deps, deadline);
  if (!refreshed.ok) return refreshed;
  const { item, changed, revision } = outcome.value;
  return ok(Object.freeze({ itemId: item.id, mutation, state: item.state, pinned: item.pinned, changed, revision }));
}

/**
 * One command that changes one item through the common planner: one writer transaction, one text-free
 * operation row, and one revision step. A mutation that finds the item already in the asked state writes
 * nothing. An unknown item is `NOT_FOUND`, a state that the rules do not allow is `CURATION_TRANSITION`, and a
 * disabled identity is `NOT_ACTIVE`: each changes nothing.
 */
function mutationCommand(name: MutationName): CommandDescriptor<NoteCommandArgs, MutationReport> {
  return Object.freeze({
    name,
    parse: parseNoteArgs,
    run: (p: ProjectRef, args: NoteCommandArgs, options?: CommandOptions): ShellResult<MutationReport> => {
      const deps = depsOf(options);
      return withStore(p, deps, (store, deadline) => mutateItem(p, store, name, args.itemId, deps, deadline));
    },
  });
}

/** Pin an item, so the curator cannot change it. A retired or promoted item cannot be pinned. */
export const pinCommand = mutationCommand('pin');
export const unpinCommand = mutationCommand('unpin');
/** Retire an item on the word of the user. */
export const retireCommand = mutationCommand('retire');
/** Make a candidate active, as the user's explicit acceptance. */
export const acceptCommand = mutationCommand('accept');
/**
 * Bring an item back. A retired or deprecated item becomes active again. A live item goes back to its last history
 * version. An item that only exists as a graveyard copy returns from its newest copy, with its source links.
 */
export const restoreCommand = mutationCommand('restore');

/**
 * A conflict of a recorded promotion stays a report that changes nothing. The one exception is a recorded folder
 * that is gone: no file is left to protect, so the stale intent goes and the user can promote again. A removal
 * that fails leaves the conflict as it is.
 */
function conflictReport(
  p: ProjectRef, itemId: ItemId, outcome: Extract<PromotionOutcome, { readonly kind: 'conflict' }>, deps: CommandDeps, ref: ItemRef,
): ShellResult<PromoteReport> {
  const dropped = dropAbsentIntent(p, itemId, deps, ref);
  if (!dropped.ok && dropped.error.code === 'CURATION_ITEM_AMBIGUOUS') return dropped;
  return ok(dropped.ok && dropped.value
    ? Object.freeze({ kind: 'intent-dropped', itemId, path: outcome.path })
    : Object.freeze({ kind: 'conflict', itemId, reason: outcome.reason, path: outcome.path }));
}

function promoteReport(
  p: ProjectRef, itemId: ItemId, outcome: PromotionOutcome, deps: CommandDeps, ref: ItemRef,
): ShellResult<PromoteReport> {
  return outcome.kind === 'conflict'
    ? conflictReport(p, itemId, outcome, deps, ref)
    : ok(Object.freeze({ ...outcome, itemId }));
}

function promoteOnce(p: ProjectRef, itemId: ItemId, deps: CommandDeps, ref: ItemRef): ShellResult<PromoteReport> {
  const recovered: ShellResult<RecoveryOutcome> = recoverPromotion(p, itemId, deps, ref);
  if (!recovered.ok) return recovered;
  if (recovered.value.kind !== 'none') return promoteReport(p, itemId, recovered.value, deps, ref);
  const promoted = promoteItem(p, itemId, deps, ref);
  return promoted.ok ? promoteReport(p, itemId, promoted.value, deps, ref) : promoted;
}

/** A promoted item leaves the index: the file follows the store once the promotion or its recovery ends. */
function promote(p: ProjectRef, ref: ItemRef, deps: CommandDeps): ShellResult<PromoteReport> {
  const id = isItemCode(ref) ? withStore(p, deps, (store, deadline) =>
    withTx(store, { mode: 'read', deadline }, tx => resolveItemRef(tx, ref))) : ok(ref);
  if (!id.ok) return id;
  const report = promoteOnce(p, id.value, deps, ref);
  if (!report.ok) return report;
  const refreshed = withStore(p, deps, (store, deadline) => refreshIndexFile(store, deps, deadline));
  return refreshed.ok ? report : refreshed;
}

/**
 * Promote an active item to a skill, on the word of the user. It first finishes the recorded promotion of the item,
 * if there is one; a recorded promotion that cannot finish is a conflict in the report, and a recorded folder
 * that is gone is dropped (see `conflictReport`). Only an item with no recorded promotion starts a new one. The
 * report carries the full skill text. Nothing is staged in git.
 */
export const promoteCommand: CommandDescriptor<NoteCommandArgs, PromoteReport> = Object.freeze({
  name: 'promote',
  parse: parseNoteArgs,
  run: (p: ProjectRef, args: NoteCommandArgs, options?: CommandOptions): ShellResult<PromoteReport> =>
    promote(p, args.itemId, depsOf(options)),
});

export const commands = Object.freeze({
  status: statusCommand, list: listCommand, show: showCommand, purge: purgeCommand,
  pin: pinCommand, unpin: unpinCommand, retire: retireCommand, accept: acceptCommand, restore: restoreCommand,
  promote: promoteCommand,
});
