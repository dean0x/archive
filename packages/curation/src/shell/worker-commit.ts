import { ok } from '@internal/contract';
import type { SessionId } from '@internal/contract';
import type { RunMode } from '../core/curator-io.js';
import { curationErr, refusalsIn } from '../core/errors.js';
import type { CurationErrorCode, ShellResult } from '../core/errors.js';
import { linkedTo } from '../core/links.js';
import type { LinkFacts } from '../core/links.js';
import { deriveSlug } from '../core/promote.js';
import { MAX_REASONS, refusal } from '../core/refusal.js';
import type { Check, Refusal, Refusals } from '../core/refusal.js';
import { MAX_CANDIDATES, REVIEW_OP_PREFIX, applyCuratorDelta, linksOf, maintainItem } from '../core/rules.js';
import type { BatchEvidence, BoundCitation, ItemCounts, RuleItem, SourceGroup, SourceLink } from '../core/rules.js';
import { crossedReviewThreshold } from '../core/schedule.js';
import { generateItemId, itemCountsByType, linkFactsOf } from '../core/schema.js';
import type { CuratorDelta, ItemFields, ItemId } from '../core/schema.js';
import type { TrustClass } from '../core/session-entries.js';
import type { ReadTx, WriteTx } from './db.js';
import { loadItems } from './store.js';
import type { ItemWrite, OpRecord, SignalWrite, StoredItem } from './store.js';
import type { ReplyFacts } from './worker-facts.js';

// Both plans read inside the writer transaction. A note that a rule refuses stays out with its linked notes, and the
// other notes are planned again. Any other failure stops the whole step.

const LIVE: readonly string[] = ['candidate', 'active'];
const MAINTAINED: readonly string[] = ['candidate', 'active', 'deprecated'];
const MAX_ID_ATTEMPTS = 5;

/** The codes of a rule that refuses one note, and the reason that names each. The evidence rule is about the citations. */
const RULE_REASONS = {
  CURATION_EVIDENCE: refusal('rule-evidence', 'citations'),
  CURATION_TRANSITION: refusal('rule-state'),
  CURATION_PINNED: refusal('rule-pinned'),
  CURATION_LIMIT: refusal('rule-limit'),
  CURATION_CANDIDATE_FULL: refusal('rule-full'),
} as const satisfies Partial<Record<CurationErrorCode, Refusal>>;
type RuleCode = keyof typeof RULE_REASONS;

const isRuleCode = (code: string): code is RuleCode => Object.hasOwn(RULE_REASONS, code);

/** The refusals that are no fault of the answer. A note with one stays out, and the step never fails for it. */
const NO_FAULT: ReadonlySet<Check> = new Set<Check>(['rule-full', 'rule-older', 'rule-unseen']);

/** The rule that refused one note: its code, and the reason that the log names. */
interface Refused {
  readonly code: RuleCode;
  readonly reason: Refusal;
}

export interface DeltaPlanInput {
  readonly mode: RunMode;
  readonly deltas: readonly CuratorDelta[];
  /** The evidence of the batch that was sent. */
  readonly batch: ReadonlyMap<string, BatchEvidence>;
  /** What the archive says about the sources of the named notes and the cited sessions. */
  readonly facts: ReplyFacts;
  readonly nowMs: number;
  /** Twelve lowercase letters or digits, the end of a new item id. */
  readonly suffix: () => string;
  readonly waitingTrust?: ReadonlyMap<SessionId, TrustClass>;
  readonly onFull?: (sessions: readonly SessionId[]) => void;
}

export interface DeltaPlan {
  readonly items: readonly ItemWrite[];
  readonly signals: readonly SignalWrite[];
  readonly ops: readonly OpRecord[];
  /** True when the set raised the active counts over the review threshold. */
  readonly reviewCrossed: boolean;
  /** The notes that are not in the plan, and why. */
  readonly refusals: Refusals;
}

function countsOf(items: Iterable<RuleItem>): ItemCounts {
  const active = itemCountsByType();
  let candidates = 0;
  for (const item of items) {
    if (item.state === 'active') active[item.fields.type] += 1;
    else if (item.state === 'candidate') candidates += 1;
  }
  return { active, candidates };
}

/** A new id from the title: its slug, or the item type when the title has no ASCII letter or digit. */
function newId(tx: ReadTx, known: ReadonlyMap<ItemId, RuleItem>, fields: ItemFields, suffix: () => string): ShellResult<ItemId> {
  const slug = deriveSlug(fields.title);
  const base = slug.ok ? slug.value : fields.type;
  for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt += 1) {
    const id = generateItemId(base, suffix);
    if (!id.ok) return id;
    if (!known.has(id.value) && tx.get(`SELECT 1 AS taken WHERE EXISTS (SELECT 1 FROM items WHERE id = ?)
      OR EXISTS (SELECT 1 FROM graveyard WHERE item_id = ?)`, id.value, id.value) === undefined) return ok(id.value);
  }
  return curationErr('CURATION_LIMIT');
}

/** One signal for each session that the evidence cites, with the first cited event of that session. */
function signalsOf(delta: CuratorDelta, itemId: ItemId, evidence: readonly BoundCitation[]): readonly SignalWrite[] {
  if (delta.kind !== 'applied' && delta.kind !== 'contradicted') return [];
  const { kind } = delta;
  const first = new Map<SessionId, BoundCitation>();
  for (const cite of evidence) if (!first.has(cite.sessionId)) first.set(cite.sessionId, cite);
  return [...first.values()].map(cite => ({
    itemId, sessionId: cite.sessionId, kind, citation: `${cite.sessionId}#${cite.seq}`, note: delta.reason ?? '',
  }));
}

function opOf(mode: RunMode, delta: CuratorDelta, itemId: ItemId, from: RuleItem | null, to: RuleItem): OpRecord {
  return {
    op: mode === 'review' ? `${REVIEW_OP_PREFIX}${delta.kind}` : delta.kind, itemId,
    ...(from === null ? {} : { fromState: from.state }), toState: to.state,
  };
}

/** The plan of the notes that stay, or the first of them that a rule refused. */
type Pass =
  | ({ readonly kind: 'refused'; readonly index: number } & Refused)
  | ({ readonly kind: 'planned' } & Omit<DeltaPlan, 'refusals'>);

/** The notes that are out: `refused` by a rule of their own, `linked` to one of those. */
interface LeftOut {
  readonly refused: ReadonlyMap<number, Refused>;
  readonly linked: ReadonlySet<number>;
}

function waitingClass(item: RuleItem, input: DeltaPlanInput): number {
  const live = item.sources.filter(source => !source.gone);
  return Math.min(3, ...live.map(({ sessionId }) =>
    input.facts.sessions.get(sessionId)?.trust ?? input.waitingTrust?.get(sessionId) ?? 1));
}

function waitingVictim(
  known: ReadonlyMap<ItemId, RuleItem>, protectedIds: ReadonlySet<ItemId>, evidence: readonly BoundCitation[], input: DeltaPlanInput,
) {
  const waiting = [...known.values()].filter(item => item.state === 'candidate' && !item.pinned && !protectedIds.has(item.id));
  if (waiting.length === 0) return { kind: 'ranked' as const, item: undefined };
  if (input.waitingTrust === undefined) return { kind: 'need' as const,
    sessions: [...new Set(waiting.flatMap(item => item.sources.filter(source => !source.gone).map(source => source.sessionId)))] };
  const weak = evidence.some(cite => cite.trust !== 1);
  const ordered = waiting.map(item => ({ item, trust: waitingClass(item, input) }))
    .filter(({ trust }) => !weak || trust > 1)
    .sort((a, b) => b.trust - a.trust || a.item.createdAtMs - b.item.createdAtMs);
  return { kind: 'ranked' as const, item: ordered[0]?.item };
}

/** Apply the notes that stay, in order, from the live items of the start. Nothing is written here. */
function planPass(tx: WriteTx, input: DeltaPlanInput, live: readonly StoredItem[], out: LeftOut): ShellResult<Pass> {
  const known = new Map<ItemId, RuleItem>(live.map(item => [item.id, item]));
  const protectedIds = new Set<ItemId>();
  for (const [index, delta] of input.deltas.entries()) {
    if (delta.kind !== 'add' && !out.refused.has(index) && !out.linked.has(index)) protectedIds.add(delta.itemId);
  }
  const before = countsOf(known.values());
  // A later note of the set sees the source links that an earlier one added, except those of a contradiction.
  const links = new Map<ItemId, readonly SourceLink[]>(input.facts.links);
  const contradicting = new Map<ItemId, readonly SessionId[]>(live.map(item => [item.id, item.contradictionSessions]));
  const items: ItemWrite[] = [];
  const signals: SignalWrite[] = [];
  const ops: OpRecord[] = [];
  for (const [index, delta] of input.deltas.entries()) {
    // The log of operations keeps one entry for each note that found no candidate place.
    if (out.refused.get(index)?.code === 'CURATION_CANDIDATE_FULL') ops.push({ op: 'candidate-full' });
    if (out.refused.has(index) || out.linked.has(index)) continue;
    let current: RuleItem | null = null;
    if (delta.kind !== 'add') {
      current = known.get(delta.itemId) ?? null;
      if (current === null) {
        const loaded = loadItems(tx, 'i.id = ?', [delta.itemId]);
        if (!loaded.ok) return loaded;
        const [stored] = loaded.value;
        current = stored ?? null;
        if (stored !== undefined) contradicting.set(stored.id, stored.contradictionSessions);
      }
    }
    let newItemId: ItemId | undefined;
    const patchActive = delta.kind === 'patch' && current?.state === 'active';
    const fields = delta.kind === 'add' || delta.kind === 'supersede' ? delta.fields
      : delta.kind === 'patch' && current?.state === 'active' ? { ...current.fields, ...delta.fields } : undefined;
    const prior = current !== null && (patchActive || delta.kind === 'supersede')
      ? [...known.values()].find(item => item.state === 'candidate' && item.replaces === current?.id)
      : undefined;
    const counts = countsOf(known.values());
    const priorFreesPlace = prior !== undefined && !prior.pinned;
    const full = fields !== undefined && counts.candidates === MAX_CANDIDATES && !priorFreesPlace;
    if (fields !== undefined) {
      const made = newId(tx, known, fields, input.suffix);
      if (!made.ok) return made;
      newItemId = made.value;
    }
    const change = applyCuratorDelta(delta, current, {
      mode: input.mode, batch: input.batch, counts: priorFreesPlace || full
        ? { ...counts, candidates: counts.candidates - 1 } : counts, nowMs: input.nowMs,
      sessions: input.facts.sessions, links: current === null ? [] : links.get(current.id) ?? [],
      contradicting: current === null ? [] : contradicting.get(current.id) ?? [],
      ...(newItemId === undefined ? {} : { newItemId }),
    });
    if (!change.ok) {
      const { code } = change.error;
      if (!isRuleCode(code)) return change;
      return ok({ kind: 'refused', index, code, reason: refusalsIn(change)?.reasons[0] ?? RULE_REASONS[code] });
    }
    if (prior?.pinned && change.value.replacement !== undefined) {
      return ok({ kind: 'refused', index, code: 'CURATION_PINNED', reason: RULE_REASONS.CURATION_PINNED });
    }
    if (full) {
      const victim = waitingVictim(known, protectedIds, change.value.evidence, input);
      if (victim.kind === 'need' && input.onFull !== undefined) {
        input.onFull(victim.sessions);
        return curationErr('CURATION_CANDIDATE_FULL');
      }
      if (victim.kind !== 'ranked' || victim.item === undefined) {
        return ok({ kind: 'refused', index, code: 'CURATION_CANDIDATE_FULL', reason: RULE_REASONS.CURATION_CANDIDATE_FULL });
      }
      known.set(victim.item.id, { ...victim.item, state: 'retired' });
      items.push({ kind: 'bury', itemId: victim.item.id, reason: 'The waiting list is full.' });
    }
    const evidence = change.value.evidence.map(({ sessionId, seq }) => ({ sessionId, seq }));
    const added = delta.kind === 'contradicted' ? [] : linksOf(change.value.evidence);
    const { item, replacement } = change.value;
    if (replacement === undefined) {
      known.set(item.id, item);
      protectedIds.add(item.id);
      links.set(item.id, [...(links.get(item.id) ?? []), ...added]);
      items.push({ kind: 'put', item, evidence });
      ops.push(opOf(input.mode, delta, item.id, current, item));
    } else {
      if (prior !== undefined) {
        const retired = { ...prior, state: 'retired' as const };
        known.set(prior.id, retired);
        items.push({ kind: 'put', item: retired });
      }
      known.set(replacement.id, replacement);
      protectedIds.add(replacement.id);
      const copied = patchActive ? links.get(item.id) ?? [] : [];
      links.set(replacement.id, [...copied, ...added]);
      items.push({ kind: 'put', item: replacement, evidence, ...(patchActive ? { copySourcesFrom: item.id } : {}) });
      ops.push(opOf(input.mode, delta, replacement.id, null, replacement));
    }
    signals.push(...signalsOf(delta, change.value.item.id, change.value.signalled));
  }
  return ok({ kind: 'planned', items, signals, ops, reviewCrossed: crossedReviewThreshold(before, countsOf(known.values())) });
}

/** How many notes are out, and why, in the order of the notes. */
function refusalsOf(count: number, out: LeftOut): Refusals {
  const reasons = Array.from({ length: count }, (_, index): readonly Refusal[] => {
    const own = out.refused.get(index);
    if (own !== undefined) return [own.reason];
    return out.linked.has(index) ? [refusal('note-linked')] : [];
  }).flat();
  return { leftOut: reasons.length, reasons: reasons.slice(0, MAX_REASONS) };
}

/**
 * Plan the deltas against the live items and the items that they name. A note that a rule refuses stays out with its
 * linked notes, and the plan starts again. When no note stays, and a note was refused for a fault of the answer, the
 * whole step fails with the code of the first such note, and the failure names why each note is out.
 */
export function planDeltas(tx: WriteTx, input: DeltaPlanInput): ShellResult<DeltaPlan> {
  const live = loadItems(tx, 'i.state IN (?, ?)', LIVE);
  if (!live.ok) return live;
  const links: readonly LinkFacts[] = input.deltas.map(delta => linkFactsOf(delta));
  const refused = new Map<number, Refused>();
  // Each pass that does not end the loop refuses one more note. So one pass for each note, and one more, are enough.
  for (let pass = 0; pass <= input.deltas.length; pass += 1) {
    const out: LeftOut = { refused, linked: linkedTo(links, new Set(refused.keys())) };
    const planned = planPass(tx, input, live.value, out);
    if (!planned.ok) return planned;
    if (planned.value.kind === 'refused') {
      const { index, code, reason } = planned.value;
      refused.set(index, { code, reason });
      continue;
    }
    const failure = [...refused.values()].find(({ reason }) => !NO_FAULT.has(reason.check))?.code;
    const refusals = refusalsOf(input.deltas.length, out);
    if (failure !== undefined && refused.size + out.linked.size === input.deltas.length) return curationErr(failure, refusals);
    const { items, signals, ops, reviewCrossed } = planned.value;
    return ok({ items, signals, ops, reviewCrossed, refusals });
  }
  // A pass refused a note that was already out.
  return curationErr('CURATION_SCHEMA');
}

export interface MaintenancePlan {
  readonly items: readonly ItemWrite[];
  readonly ops: readonly OpRecord[];
}

/**
 * The weekly maintenance: a candidate that is 60 days old and an item with no use for 90 days or two contradictions
 * retire. `sessions` says which contradiction sessions count, and which of them are copies.
 */
export function planMaintenance(
  tx: ReadTx, nowMs: number, sessions: ReadonlyMap<SessionId, SourceGroup>,
): ShellResult<MaintenancePlan> {
  const loaded = loadItems(tx, 'i.state IN (?, ?, ?)', MAINTAINED);
  if (!loaded.ok) return loaded;
  const items: ItemWrite[] = [];
  const ops: OpRecord[] = [];
  for (const item of loaded.value) {
    const { lastUsedAtMs, contradictionSessions } = item;
    const next = maintainItem(item, nowMs, { lastUsedAtMs, contradictionSessions, sessions });
    if (!next.ok) return next;
    if (next.value.state === item.state) continue;
    items.push({ kind: 'put', item: next.value });
    ops.push({ op: 'maintain', itemId: item.id, fromState: item.state, toState: next.value.state });
  }
  return ok({ items, ops });
}
