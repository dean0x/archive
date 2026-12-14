import { ITEM_STATES } from './rules.js';
import type { ItemState } from './rules.js';
import { ITEM_TYPES } from './schema.js';
import type { ItemType } from './schema.js';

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

export interface StatusInput {
  readonly identity: {
    readonly enabled: boolean;
    readonly generation: number;
    readonly revision: number;
    readonly purgeDebt: boolean;
  };
  readonly counts: readonly StateCount[];
  readonly pending: readonly PendingRowView[];
  readonly goneSources: number;
  /** The skill paths of the promoted-skill notices. A notice holds no item text. */
  readonly notices: Listing<string>;
  readonly parked: Listing<ParkedView>;
  readonly review: { readonly lastReviewMs: number | null; readonly due: boolean };
}

/** Forgets that wait. A forget is unconfirmed until the archive forget reports success. */
export interface PendingForgets {
  readonly total: number;
  readonly unconfirmed: number;
  readonly sessions: number;
}

export interface InstalledStatus {
  readonly installed: true;
  readonly enabled: boolean;
  readonly generation: number;
  readonly revision: number;
  readonly items: {
    readonly total: number;
    readonly byState: Readonly<Record<ItemState, Readonly<Record<ItemType, number>>>>;
  };
  readonly pendingForgets: PendingForgets;
  /** True while purge debt remains: the status of the store is `purge incomplete`. */
  readonly purgeIncomplete: boolean;
  readonly sourcesGone: number;
  readonly promotedNotices: { readonly total: number; readonly paths: readonly string[] };
  readonly parkedBatches: { readonly total: number; readonly recent: readonly ParkedView[] };
  readonly review: { readonly lastReviewMs: number | null; readonly due: boolean };
}

export type StatusReport = InstalledStatus | { readonly installed: false };

export const notInstalled: StatusReport = Object.freeze({ installed: false });

function zeroTypes(): Record<ItemType, number> {
  return { decision: 0, pitfall: 0, lesson: 0 };
}

function tally(counts: readonly StateCount[]): InstalledStatus['items'] {
  const byState: Record<ItemState, Record<ItemType, number>> = {
    candidate: zeroTypes(), active: zeroTypes(), deprecated: zeroTypes(), retired: zeroTypes(), promoted: zeroTypes(),
  };
  let total = 0;
  for (const { state, type, count } of counts) {
    byState[state][type] += count;
    total += count;
  }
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
    pendingForgets: summarizePending(input.pending),
    purgeIncomplete: identity.purgeDebt,
    sourcesGone: input.goneSources,
    promotedNotices: Object.freeze({ total: input.notices.total, paths: input.notices.shown }),
    parkedBatches: Object.freeze({ total: input.parked.total, recent: input.parked.shown }),
    review: Object.freeze({ ...input.review }),
  });
}

function typeLine(counts: Readonly<Record<ItemType, number>>): string {
  return ITEM_TYPES.map(type => `${type} ${counts[type]}`).join(', ');
}

/** The advice that the pending forgets call for. An unconfirmed forget needs the archive forget again. */
export function forgetLines(pending: PendingForgets): readonly string[] {
  const lines: string[] = [];
  if (pending.unconfirmed > 0) lines.push(`unconfirmed forgets: ${pending.unconfirmed} (run the archive forget again)`);
  const recorded = pending.total - pending.unconfirmed;
  if (recorded > 0) lines.push(`recorded forgets waiting: ${recorded} (run purge again later)`);
  return lines;
}

/** The terminal text of a status report. A category with no entry prints no line. */
export function formatStatus(report: StatusReport): string {
  if (!report.installed) return 'curation: not installed';
  const lines = [`curation: ${report.enabled ? 'enabled' : 'disabled'}, generation ${report.generation}, revision ${report.revision}`];
  lines.push(`items: ${report.items.total}`);
  for (const state of ITEM_STATES) {
    const counts = report.items.byState[state];
    if (ITEM_TYPES.some(type => counts[type] > 0)) lines.push(`  ${state}: ${typeLine(counts)}`);
  }
  if (report.purgeIncomplete) lines.push('purge incomplete: the cleanup after a purge is not finished');
  lines.push(...forgetLines(report.pendingForgets));
  if (report.sourcesGone > 0) lines.push(`sources gone: ${report.sourcesGone}`);
  if (report.promotedNotices.total > 0) {
    const more = report.promotedNotices.total - report.promotedNotices.paths.length;
    lines.push(`promoted skills: ${report.promotedNotices.paths.join(', ')}${more > 0 ? ` (and ${more} more)` : ''}`);
  }
  if (report.parkedBatches.total > 0) {
    lines.push(`parked batches: ${report.parkedBatches.total}`);
    for (const { sessionId, fromSeq, toSeq, code } of report.parkedBatches.recent) {
      lines.push(`  ${sessionId} #${fromSeq}-#${toSeq} ${code}`);
    }
  }
  const { lastReviewMs, due } = report.review;
  lines.push(`last review: ${lastReviewMs === null ? 'never' : new Date(lastReviewMs).toISOString()}`);
  lines.push(`review due: ${due ? 'yes' : 'no'}`);
  return lines.join('\n');
}
