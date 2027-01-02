import { CLI_COMMAND_NAME, cleanTerminalText } from '@internal/contract';
import type { ArchiveEvent, ErrorCode, Result } from '@internal/contract';
import { DAILY_USAGE_UNAVAILABLE } from './daily-budget.js';
import type { DailyUsage } from './daily-budget.js';
import type { ConflictReason } from './promote.js';
import { ITEM_STATES } from './rules.js';
import type { ItemLook, ItemSource, ItemState, RuleItem } from './rules.js';
import { ITEM_LABELS, ITEM_TYPES, itemCode, itemCountsByType } from './schema.js';
import { EXTRACT_AGE_MS } from './schedule.js';
import type { ItemFields, ItemType } from './schema.js';
import type { PendingText } from './session-entries.js';

/** A bounded list: the newest entries and the size of the whole set. */
export interface Listing<T> {
  readonly total: number;
  readonly shown: readonly T[];
}

export interface StateCount {
  readonly state: ItemState;
  readonly type: ItemType;
  readonly count: number;
}

/** A pending forget row without its session. The token names the forget; it never leaves the store. */
export interface PendingRowView {
  readonly token: string;
  readonly confirmed: boolean;
}

export interface ParkedView {
  readonly sessionId: string;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly code: string;
}

export type ReviewDate = { readonly kind: 'date'; readonly atMs: number } |
  { readonly kind: 'due' | 'in-progress' | 'disabled' | 'no-active' | 'all-pinned' | 'no-clock' };

export interface StatusInput {
  readonly identity: {
    readonly enabled: boolean;
    readonly generation: number;
    readonly revision: number;
    readonly purgeDebt: boolean;
  };
  readonly counts: readonly StateCount[];
  readonly readyForLook: number;
  readonly pending: readonly PendingRowView[];
  readonly goneSources: number;
  /** The skill paths of the promoted-skill notices. A notice holds no item text. */
  readonly notices: Listing<string>;
  readonly parked: Listing<ParkedView>;
  readonly review: {
    readonly lastReviewMs: number | null;
    readonly due: boolean;
    readonly next: ReviewDate;
    /** The ids of the items that the last review changed. */
    readonly changedItems: Listing<string>;
  };
}

/** Forgets that wait. A forget is unconfirmed until the archive forget reports success. */
export interface PendingForgets {
  readonly total: number;
  readonly unconfirmed: number;
  readonly sessions: number;
}

/** Which program writes the lessons, and why they wait. It holds names, codes and the provider of a record only. */
export type CuratorStatus =
  | {
    readonly state: 'fixed';
    readonly agent: string;
    /** `title` and `company` are null for an agent that this version has no row for. */
    readonly title: string | null;
    readonly company: string | null;
    readonly provider: string | null;
    /** The code of the last try, when the environment of the runner made it fail. */
    readonly waitCode: string | null;
    readonly managed?: true;
  }
  /** `managed` is present only in a managed project, where `init` is refused. */
  | { readonly state: 'open'; readonly runners: readonly RunnerName[]; readonly managed?: true }
  | { readonly state: 'none'; readonly managed?: true }
  | { readonly state: 'unreadable'; readonly code: string };

/** What waits among the sessions of other agents, as sums over all of them. It names no agent and no session. */
export interface OtherAgentSessions {
  /** Older sessions, which `init` adds. */
  readonly waiting: number;
  /** Sessions with too many events. */
  readonly overLimit: number;
  /** Rows that this version cannot read. */
  readonly unknownRows: number;
}

/** The sums over the counts of each agent, or `undefined` when nothing waits. */
export function sumOtherAgents(agents: Readonly<Record<string, OtherAgentSessions>>): OtherAgentSessions | undefined {
  const sum = (field: keyof OtherAgentSessions): number =>
    Object.values(agents).reduce((total, counts) => total + counts[field], 0);
  const sums = { waiting: sum('waiting'), overLimit: sum('overLimit'), unknownRows: sum('unknownRows') };
  return Object.values(sums).some(value => value > 0) ? Object.freeze(sums) : undefined;
}

export interface InstalledStatus {
  readonly installed: true;
  readonly curator?: CuratorStatus;
  readonly dailyUsage?: DailyUsage | null;
  readonly waitingText?: PendingText;
  /** Why today’s usage is unknown. Present only when `dailyUsage` is null. */
  readonly dailyUsageFault?: string;
  readonly enabled: boolean;
  readonly generation: number;
  readonly revision: number;
  readonly items: {
    readonly total: number;
    readonly byState: Readonly<Record<ItemState, Readonly<Record<ItemType, number>>>>;
  };
  readonly pendingForgets: PendingForgets;
  /** Present only when something waits and the archive gave its counts. */
  readonly otherAgents?: OtherAgentSessions;
  /** True while purge debt remains: the status of the store is `purge incomplete`. */
  readonly purgeIncomplete: boolean;
  readonly sourcesGone: number;
  readonly promotedNotices: {
    readonly total: number;
    readonly paths: readonly string[];
    /** The second skill files that are there for these paths. Present only when there is one. */
    readonly alsoIn?: readonly string[];
  };
  readonly parkedBatches: { readonly total: number; readonly recent: readonly ParkedView[] };
  readonly readyForLook: number;
  readonly review: {
    readonly lastReviewMs: number | null;
    readonly due: boolean;
    readonly next: ReviewDate;
    readonly changedItems: { readonly total: number; readonly ids: readonly string[] };
  };
}

export type StatusReport = InstalledStatus | { readonly installed: false };

export const notInstalled: StatusReport = Object.freeze({ installed: false });

// Keys come only from the fixed state and type lists, never from row values.
function tally(counts: readonly StateCount[]): InstalledStatus['items'] {
  const countOf = (state: ItemState, type: ItemType): number =>
    counts.filter(row => row.state === state && row.type === type).reduce((sum, row) => sum + row.count, 0);
  const perType = (state: ItemState): Record<ItemType, number> =>
    itemCountsByType(type => countOf(state, type));
  const byState: Record<ItemState, Record<ItemType, number>> = {
    candidate: perType('candidate'), active: perType('active'), deprecated: perType('deprecated'),
    retired: perType('retired'), promoted: perType('promoted'),
  };
  const total = ITEM_STATES.reduce(
    (sum, state) => sum + ITEM_TYPES.reduce((inner, type) => inner + byState[state][type], 0), 0);
  return Object.freeze({ total, byState: Object.freeze(byState) });
}

/** Group the pending rows by token. All rows of one token share one outcome. */
export function summarizePending(rows: readonly PendingRowView[]): PendingForgets {
  const confirmed = new Map<string, boolean>();
  for (const row of rows) confirmed.set(row.token, (confirmed.get(row.token) ?? true) && row.confirmed);
  const unconfirmed = [...confirmed.values()].filter(done => !done).length;
  return Object.freeze({ total: confirmed.size, unconfirmed, sessions: rows.length });
}

/** Turn the raw reads of one store into the plain data report. It holds identifiers, counts and paths only. */
export function buildStatus(input: StatusInput): InstalledStatus {
  const { identity } = input;
  return Object.freeze({
    installed: true,
    enabled: identity.enabled,
    generation: identity.generation,
    revision: identity.revision,
    items: tally(input.counts),
    readyForLook: input.readyForLook,
    pendingForgets: summarizePending(input.pending),
    purgeIncomplete: identity.purgeDebt,
    sourcesGone: input.goneSources,
    promotedNotices: Object.freeze({ total: input.notices.total, paths: input.notices.shown }),
    parkedBatches: Object.freeze({ total: input.parked.total, recent: input.parked.shown }),
    review: Object.freeze({
      lastReviewMs: input.review.lastReviewMs,
      due: input.review.due,
      next: input.review.next,
      changedItems: Object.freeze({ total: input.review.changedItems.total, ids: input.review.changedItems.shown }),
    }),
  });
}

function typeLine(counts: Readonly<Record<ItemType, number>>): string {
  return ITEM_TYPES.map(type => `${ITEM_LABELS[type]} ${counts[type]}`).join(', ');
}

/** A program that writes lessons, as a user reads it. */
export interface RunnerName {
  readonly agent: string;
  readonly title: string;
  readonly company: string;
}

export const runnerLabel = ({ title, company }: Pick<RunnerName, 'title' | 'company'>): string => `${title} (${company})`;

/** `A`, `A or B`, or `A, B or C`. */
function alternatives(labels: readonly string[]): string {
  const last = labels.at(-1) ?? '';
  return labels.length < 2 ? last : `${labels.slice(0, -1).join(', ')} or ${last}`;
}

/** What `init` says while no runner is set: a fact and no question. No program gives no line. */
export function openRunnerLine(runners: readonly RunnerName[]): string | undefined {
  if (runners.length === 0) return undefined;
  const named = alternatives(runners.map(runnerLabel));
  return runners.length === 1
    ? `Lessons will use ${named} when it is signed in.`
    : `Lessons will use the first of ${named} that is signed in.`;
}

/** What `init` says when the program of the set runner is gone. */
export function missingRunnerLine({ title }: Pick<RunnerName, 'title'>): string {
  return `${title} is not on the search path. The lessons wait. Correct your PATH, then run ${CLI_COMMAND_NAME} init again.`;
}

export const unsupportedRunnerLine = (message: string): string => `${message} The lessons wait.`;

/** What `init` says about a runner that is set: its company gets excerpts of the sessions. */
export function writerLine(runner: Pick<RunnerName, 'title' | 'company'>, provider: string | null): string {
  const named = provider === null ? runnerLabel(runner) : `${runnerLabel(runner)}, provider ${provider},`;
  return `${named} writes the lessons. It gets excerpts of the sessions of this project.`;
}

/** A managed project has no command that sets a curator. */
const notSetLine = (managed: boolean | undefined): string =>
  managed === true ? 'curator: no curator is set' : 'curator: no curator is set. Run archive init.';

/** The lines of `status` about the program that writes the lessons. */
function curatorLines(curator: CuratorStatus): readonly string[] {
  switch (curator.state) {
    case 'unreadable': return [`curator: ${curator.code}. Run archive doctor.`];
    case 'none': return [notSetLine(curator.managed)];
    case 'open': return curator.runners.length === 0
      ? [notSetLine(curator.managed)]
      : [`curator: none yet. Lessons wait for ${alternatives(curator.runners.map(runnerLabel))} to be signed in.`];
    case 'fixed': {
      const { agent, title, company, provider, waitCode } = curator;
      const known = title !== null && company !== null;
      const name = known ? runnerLabel({ title, company }) : agent;
      const unusable = known || curator.managed === true
        ? '' : '. This version can not use it. Run archive init --curator claude-code.';
      const line = `curator: ${name}${provider === null ? '' : `, provider ${provider}`}${unusable}`;
      if (waitCode === null) return [line];
      return [line, waitCode === 'CURATION_SIGNED_OUT'
        ? `The lessons wait: ${name} is not signed in.`
        : `The lessons wait: ${waitCode}. Run archive doctor.`];
    }
    default: {
      const exhaustive: never = curator;
      return exhaustive;
    }
  }
}

/** The advice that the pending forgets call for. An unconfirmed forget needs the archive forget again. */
export function forgetLines(pending: PendingForgets): readonly string[] {
  const lines: string[] = [];
  if (pending.unconfirmed > 0) lines.push(`unconfirmed forgets: ${pending.unconfirmed} (run the archive forget again)`);
  const recorded = pending.total - pending.unconfirmed;
  if (recorded > 0) lines.push(`recorded forgets waiting: ${recorded} (run purge again later)`);
  return lines;
}

/** One line for each sort of waiting session of other agents. A count of 0 gives none. */
function otherAgentLines({ waiting, overLimit, unknownRows }: OtherAgentSessions): readonly string[] {
  const lines: string[] = [];
  if (waiting > 0) {
    lines.push(waiting === 1
      ? 'older session of other agents: 1 (run archive init to add it)'
      : `older sessions of other agents: ${waiting} (run archive init to add them)`);
  }
  if (overLimit > 0) {
    lines.push(overLimit === 1
      ? 'session of other agents with too many events: 1 (it gets no new rows)'
      : `sessions of other agents with too many events: ${overLimit} (they get no new rows)`);
  }
  if (unknownRows > 0) {
    lines.push(unknownRows === 1
      ? 'row of other agents that this version cannot read: 1 (a later version can add it)'
      : `rows of other agents that this version cannot read: ${unknownRows} (a later version can add them)`);
  }
  return lines;
}

/** A stored time as ISO text. A time outside the date range prints as its number, so formatting never throws. */
function isoOrNever(ms: number | null, never: string): string {
  if (ms === null) return never;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? String(ms) : date.toISOString();
}

const REVIEW_DATE = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' });

function nextReviewLine(next: ReviewDate): string {
  switch (next.kind) {
    case 'date': {
      const date = new Date(next.atMs);
      return Number.isNaN(date.getTime()) ? 'date unavailable.' : `${REVIEW_DATE.format(date)} (UTC).`;
    }
    case 'due': return 'due now.';
    case 'in-progress': return 'a review is in progress.';
    case 'disabled': return 'curation is disabled.';
    case 'no-active': return 'no active notes.';
    case 'all-pinned': return 'all active notes are pinned.';
    case 'no-clock': return 'the review clock has not started.';
    default: return next satisfies never;
  }
}

/** The terminal text of a status report. A category with no entry prints no line. */
export function formatStatus(report: StatusReport): string {
  if (!report.installed) return 'curation: not installed';
  const lines = [`curation: ${report.enabled ? 'enabled' : 'disabled'}, generation ${report.generation}, revision ${report.revision}`];
  if (report.curator !== undefined) lines.push(...curatorLines(report.curator));
  const daily = report.dailyUsage;
  if (daily === null) lines.push(report.dailyUsageFault ?? DAILY_USAGE_UNAVAILABLE);
  if (daily !== undefined && daily !== null) lines.push(`UTC today: ${daily.calls} calls, ${daily.tokens} tokens`);
  if (report.waitingText !== undefined) {
    const { chars, oldestMs } = report.waitingText;
    lines.push(`Next extract: ${chars} waiting characters.`);
    if (oldestMs !== null) lines.push(`The oldest waiting message reaches 12 hours at ${isoOrNever(oldestMs + EXTRACT_AGE_MS, 'never')}.`);
  }
  lines.push(`items: ${report.items.total}`);
  for (const state of ITEM_STATES) {
    const counts = report.items.byState[state];
    if (ITEM_TYPES.some(type => counts[type] > 0)) lines.push(`  ${state}: ${typeLine(counts)}`);
  }
  if (report.purgeIncomplete) lines.push('purge incomplete: the cleanup after a purge is not finished');
  lines.push(...forgetLines(report.pendingForgets));
  if (report.otherAgents !== undefined) lines.push(...otherAgentLines(report.otherAgents));
  if (report.sourcesGone > 0) lines.push(`sources gone: ${report.sourcesGone}`);
  if (report.promotedNotices.total > 0) {
    const more = report.promotedNotices.total - report.promotedNotices.paths.length;
    lines.push(`promoted skills: ${report.promotedNotices.paths.join(', ')}${more > 0 ? ` (and ${more} more)` : ''}`);
  }
  const { alsoIn } = report.promotedNotices;
  if (alsoIn !== undefined) lines.push(`promoted skills also in: ${alsoIn.join(', ')}`);
  if (report.parkedBatches.total > 0) {
    lines.push(`parked batches: ${report.parkedBatches.total}`);
    for (const { sessionId, fromSeq, toSeq, code } of report.parkedBatches.recent) {
      lines.push(`  ${sessionId} #${fromSeq}-#${toSeq} ${code}`);
    }
  }
  lines.push(`notes ready for the second look: ${report.readyForLook}`);
  const { lastReviewMs, due, changedItems } = report.review;
  lines.push(`last review: ${isoOrNever(lastReviewMs, 'never')}`);
  lines.push(`review due: ${due ? 'yes' : 'no'}`);
  lines.push(`Next review: ${nextReviewLine(report.review.next)}`);
  const unlisted = changedItems.total - changedItems.ids.length;
  const more = unlisted > 0 ? ` and ${unlisted} more` : '';
  const listed = changedItems.ids.length === 0 ? '' : ` (${changedItems.ids.join(', ')}${more})`;
  lines.push(`items changed by the last review: ${changedItems.total}${listed}`);
  return lines.join('\n');
}

/** Keep note text on one line. The report supplies the line breaks. */
export const terminalLine = (text: string): string => cleanTerminalText(text).replace(/[\t\n]/gu, '');

// ---- list ----

export interface SourceSummary {
  readonly sessions: number;
  readonly lastAtMs: number | null;
  readonly typedAtMs: number | null;
}

export interface ListNote {
  readonly item: ItemView;
  readonly sources: SourceSummary;
}

export type WaitReason = 'more support' | 'the second look' | 'a free place' | 'a new event';

export interface WaitingNote extends ListNote {
  readonly waitsFor: WaitReason;
  readonly replaces: string | null;
}

export type BuriedItemView = { readonly id: string; readonly state: 'buried' } & ItemFields;

export type RemovedNote = ListNote | {
  readonly item: BuriedItemView;
  readonly sources: SourceSummary;
  readonly citations: readonly ItemCitation[];
  readonly graveId: number;
  readonly replaces: string | null;
  readonly removedAtMs: number;
  readonly reason: string;
};

export type ListReport = {
  readonly active: readonly ListNote[];
  readonly waiting: readonly WaitingNote[];
} | { readonly waiting: readonly WaitingNote[] }
  | { readonly removed: readonly RemovedNote[] };

function sourceSummary({ sessions, lastAtMs, typedAtMs }: SourceSummary): string {
  if (typedAtMs !== null) return `You said it on ${REVIEW_DATE.format(typedAtMs)}.`;
  const count = `From ${sessions} session${sessions === 1 ? '' : 's'}`;
  return lastAtMs === null ? `${count}.` : `${count}, last on ${REVIEW_DATE.format(lastAtMs)}.`;
}

const noteLine = ({ item }: ListNote | RemovedNote, label = ''): string => `  ${itemCode(item.id)}  ${label}${terminalLine(item.line)}`;

export function formatList(report: ListReport): string {
  const lines: string[] = [];
  if ('removed' in report) {
    if (report.removed.length === 0) return 'There are no removed curation notes.';
    return ['Removed (not sent to sessions)', ...report.removed.flatMap(note => [
      noteLine(note, `${ITEM_LABELS[note.item.type]}: `),
      `        ${sourceSummary(note.sources)}`,
    ])].join('\n');
  }
  const active = 'active' in report ? report.active : [];
  for (const type of ITEM_TYPES) {
    const notes = active.filter(({ item }) => item.type === type);
    if (notes.length > 0) lines.push(ITEM_LABELS[type]);
    for (const note of notes) lines.push(noteLine(note), `        ${sourceSummary(note.sources)}`);
  }
  if (report.waiting.length > 0) lines.push('Waiting (not sent to sessions)');
  for (const note of report.waiting) {
    const replace = note.replaces === null ? '' : ` Replaces ${itemCode(note.replaces)}.`;
    lines.push(noteLine(note, `${ITEM_LABELS[note.item.type]}: `),
      `        ${sourceSummary(note.sources)}${replace} Waits for ${note.waitsFor}. ` +
      `Send it to sessions: archive curation accept ${itemCode(note.item.id)}`);
  }
  if (lines.length === 0) return 'active' in report ? 'There are no curation notes.' : 'There are no waiting curation notes.';
  const first = ITEM_TYPES.flatMap(type => active.filter(({ item }) => item.type === type))[0];
  if (first !== undefined) {
    const code = itemCode(first.item.id);
    lines.push('', `Remove a note: archive curation retire ${code}     Details: archive curation show ${code}`);
  }
  return lines.join('\n');
}

// ---- show ----

/** What the archive says about one cited event. The head commit is the only value that the view keeps. */
export type SourceView =
  | { readonly status: 'available'; readonly head: string | null }
  | { readonly status: 'deleted' }
  | { readonly status: 'unavailable'; readonly code: string };

export interface CitationView {
  /** The archive form of the citation: the session id, `#`, then the event number. */
  readonly citation: string;
  readonly source: SourceView;
}

/** One source link of a stored item. `gone` means that retention removed the source session. */
export interface ItemCitation {
  readonly sessionId: string;
  readonly seq: number;
  readonly gone: boolean;
}

export type StoredItemInput = RuleItem & {
  readonly revision: number;
  readonly updatedAtMs: number;
  readonly lastUsedAtMs: number | null;
  readonly contradictionSessions?: readonly string[];
};

export interface ItemView {
  readonly id: string;
  readonly state: ItemState;
  readonly type: ItemType;
  readonly pinned: boolean;
  readonly title: string;
  readonly line: string;
  readonly body: string;
  readonly why: string;
  readonly revision: number;
  readonly createdAtMs: number;
  readonly activeSinceMs: number | null;
  readonly updatedAtMs: number;
  readonly lastUsedAtMs: number | null;
  readonly look: ItemLook;
  readonly replaces: string | null;
  readonly sources: readonly ItemSource[];
  readonly contradictionSessions: readonly string[];
}

export interface ShowReport {
  readonly item: ItemView | BuriedItemView;
  readonly grave?: { readonly id: number; readonly removedAtMs: number; readonly reason: string; readonly replaces: string | null };
  readonly citations: readonly CitationView[];
  /** The citations that the report leaves out because the list is bounded. */
  readonly moreCitations: number;
}

/** A source that retention removed needs no archive read. */
export const goneSource: SourceView = Object.freeze({ status: 'deleted' });

/** Reduce the archive answer for one citation to its view. The event text never leaves this function. */
export function viewSource(resolved: Result<ArchiveEvent | { readonly deleted: true }>): SourceView {
  if (!resolved.ok) return Object.freeze({ status: 'unavailable', code: resolved.error.code });
  return 'deleted' in resolved.value ? goneSource : Object.freeze({ status: 'available', head: resolved.value.head });
}

export const citationOf = ({ sessionId, seq }: Pick<ItemCitation, 'sessionId' | 'seq'>): string => `${sessionId}#${seq}`;

/** The item fields for the user's own terminal. This is the one report that carries stored item text. */
export function viewItem(item: StoredItemInput): ItemView {
  const { fields } = item;
  return Object.freeze({
    id: item.id, state: item.state, type: fields.type, pinned: item.pinned, title: fields.title, line: fields.line,
    body: fields.body, why: fields.why, revision: item.revision, createdAtMs: item.createdAtMs,
    activeSinceMs: item.activeSinceMs, updatedAtMs: item.updatedAtMs, lastUsedAtMs: item.lastUsedAtMs,
    look: item.look ?? 'none', replaces: item.replaces ?? null, sources: item.sources,
    contradictionSessions: item.contradictionSessions ?? [],
  });
}

export function buildShow(item: StoredItemInput, citations: Listing<CitationView>): ShowReport {
  return Object.freeze({
    item: viewItem(item),
    citations: citations.shown,
    moreCitations: citations.total - citations.shown.length,
  });
}

function sourceText(source: SourceView): string {
  switch (source.status) {
    case 'available': return source.head === null ? 'no head commit' : `head ${source.head}`;
    case 'deleted': return 'deleted';
    case 'unavailable': return `unavailable (${source.code})`;
    default: return source satisfies never;
  }
}

/** The terminal text of a show report. */
export function formatShow(report: ShowReport): string {
  const { item, grave } = report;
  const count = report.citations.length + report.moreCitations;
  const lines = [
    `Do: ${terminalLine(item.line)}`,
    'When:',
    ...item.body.split('\n').map(line => `  ${terminalLine(line)}`),
    `Why: ${terminalLine(item.why)}`,
    `From: ${count} citation${count === 1 ? '' : 's'}`,
    ...report.citations.map(({ citation, source }) => `  ${citation} ${sourceText(source)}`),
  ];
  if (report.moreCitations > 0) lines.push(`  and ${report.moreCitations} more citation${report.moreCitations === 1 ? '' : 's'}`);
  const pinned = item.state !== 'buried' && item.pinned ? ', pinned' : '';
  lines.push('', `${item.id} (${ITEM_LABELS[item.type]}, ${item.state}${pinned})`, `title: ${terminalLine(item.title)}`);
  if (item.state !== 'buried') {
    lines.push(`created: ${isoOrNever(item.createdAtMs, '-')}`, `active since: ${isoOrNever(item.activeSinceMs, '-')}`,
      `updated: ${isoOrNever(item.updatedAtMs, '-')}`, `last used: ${isoOrNever(item.lastUsedAtMs, 'never')}`,
      `revision: ${item.revision}`, `look: ${item.look}`);
  }
  if (grave !== undefined) lines.push(`removed: ${isoOrNever(grave.removedAtMs, '-')}`, `reason: ${terminalLine(grave.reason)}`);
  const replaces = item.state === 'buried' ? grave?.replaces : item.replaces;
  if (replaces != null) lines.push(`replaces: ${replaces}`);
  return lines.join('\n');
}

// ---- item mutations ----

/** The commands that change one item through the common planner. A promotion has its own report. */
export type MutationName = 'pin' | 'unpin' | 'retire' | 'accept' | 'restore';

/** What a mutation did. It holds ids, states and counters only: no item text. */
export interface MutationReport {
  readonly itemId: string;
  readonly mutation: MutationName;
  readonly state: ItemState;
  readonly pinned: boolean;
  /** False when the item already was in the asked state: nothing was written and no operation was recorded. */
  readonly changed: boolean;
  readonly revision: number;
}

/** The terminal text of a mutation report. */
export function formatMutation(report: MutationReport): string {
  const line = `${report.mutation} ${report.itemId}: ${report.state}${report.pinned ? ', pinned' : ''}`;
  return report.changed ? line : `${line} (no change)`;
}

// ---- promote ----

/**
 * What became of the second skill file, the one that other agents read. It never changes what became of the
 * promotion.
 */
export type SecondSkill =
  /** The file is there with the bytes of the skill: this call made it, or it was there. */
  | { readonly state: 'written'; readonly path: string }
  /** The folder holds other content, and nothing in it changed. */
  | { readonly state: 'kept'; readonly path: string }
  /** The file is not written, or it is not proven to be on disk. */
  | { readonly state: 'failed'; readonly path: string; readonly code: ErrorCode };

/**
 * What a promotion did. A conflict and a dropped record are data for the user, not failures of the call: the
 * caller prints them, and a conflict needs the user to act.
 */
export type PromoteReport =
  | {
    readonly kind: 'promoted';
    readonly itemId: string;
    readonly slug: string;
    /** The skill file, relative to the project root. */
    readonly path: string;
    /** The full text of the skill file, for the terminal of the user. */
    readonly text: string;
    readonly second: SecondSkill;
  }
  | { readonly kind: 'conflict'; readonly itemId: string; readonly reason: ConflictReason; readonly path: string }
  /** The folder that an earlier promotion recorded is gone. The record is removed and no file was touched. */
  | { readonly kind: 'intent-dropped'; readonly itemId: string; readonly path: string };

const CONFLICT_TEXT: Readonly<Record<ConflictReason, string>> = {
  stale: 'the item or the install changed after the promotion began',
  content: 'the skill that the item gives now is not the skill that was recorded',
  missing: 'the recorded folder is gone',
  identity: 'the folder at the path is not the folder that was recorded',
  foreign: 'the folder holds an entry that this module did not write',
};

function secondLine(second: SecondSkill): string {
  switch (second.state) {
    case 'written': return `also as ${second.path}`;
    // The folder of the skill is what stays, so the line names it.
    case 'kept': return `${second.path.slice(0, second.path.lastIndexOf('/'))} is not changed: it holds other content`;
    case 'failed': return `${second.path} is not written: ${second.code}`;
    default: {
      const exhaustive: never = second;
      return exhaustive;
    }
  }
}

/** The terminal text of a promote report. A promoted skill prints in full. */
export function formatPromote(report: PromoteReport): string {
  switch (report.kind) {
    case 'promoted':
      return [`promoted ${report.itemId} as ${report.path}`, secondLine(report.second), '', cleanTerminalText(report.text)].join('\n');
    case 'conflict':
      return `promotion of ${report.itemId} cannot finish (${report.reason}): ${CONFLICT_TEXT[report.reason]}. ` +
        `Nothing was changed. Path: ${report.path}`;
    case 'intent-dropped':
      return `The folder that the promotion of ${report.itemId} recorded is gone. The record is removed and no file ` +
        'was touched. Run promote again.';
    default:
      return report satisfies never;
  }
}

// ---- purge ----

/** What the purge removed. A promoted item leaves a notice and never its skill file. */
export interface PurgeRemoved {
  readonly items: number;
  readonly history: number;
  readonly graveyard: number;
  readonly notices: number;
}

/** What the purge did for the forgets that were waiting. Only a recorded successful forget is finished. */
export interface ForgetResume {
  readonly resumedSessions: number;
  readonly pending: PendingForgets;
  /** The code that stopped a recorded forget: a busy archive or store. Null when nothing stopped it. */
  readonly blockedBy: string | null;
}

export interface PurgeCommandReport {
  readonly itemId: string;
  readonly removed: PurgeRemoved;
  readonly forgets: ForgetResume;
}

/** The terminal text of a purge report. A forget that waits names the retry that it needs. */
export function formatPurge(report: PurgeCommandReport): string {
  const { removed, forgets } = report;
  const lines = [
    `purged ${report.itemId}: items ${removed.items}, history ${removed.history}, graveyard ${removed.graveyard}, ` +
      `promoted notices kept ${removed.notices}`,
  ];
  if (forgets.resumedSessions > 0) lines.push(`finished forgets: ${forgets.resumedSessions} sessions purged`);
  lines.push(...forgetLines(forgets.pending));
  if (forgets.blockedBy !== null) lines.push(`a recorded forget is blocked: ${forgets.blockedBy}`);
  return lines.join('\n');
}
