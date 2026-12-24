import { ok } from '@internal/contract';
import type { SessionId } from '@internal/contract';
import type { RunMode } from '../core/curator-io.js';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { deriveSlug } from '../core/promote.js';
import { REVIEW_OP_PREFIX, applyCuratorDelta, maintainItem } from '../core/rules.js';
import type { BatchEvidence, BoundCitation, ItemCounts, RuleItem } from '../core/rules.js';
import { crossedReviewThreshold } from '../core/schedule.js';
import { generateItemId } from '../core/schema.js';
import type { CuratorDelta, ItemFields, ItemId, ItemType } from '../core/schema.js';
import type { ReadTx, WriteTx } from './db.js';
import { loadItems } from './store.js';
import type { ItemWrite, OpRecord, SignalWrite } from './store.js';

// Both plans read inside the writer transaction. If a delta needs a candidate place and none is free, skip it.
// Any other refusal stops the whole reply.

const LIVE: readonly string[] = ['candidate', 'active'];
const MAINTAINED: readonly string[] = ['candidate', 'active', 'deprecated'];
const MAX_ID_ATTEMPTS = 5;

export interface DeltaPlanInput {
  readonly mode: RunMode;
  readonly deltas: readonly CuratorDelta[];
  /** The evidence of the batch that was sent. */
  readonly batch: ReadonlyMap<string, BatchEvidence>;
  readonly nowMs: number;
  /** Six lowercase letters or digits, the end of a new item id. */
  readonly suffix: () => string;
}

export interface DeltaPlan {
  readonly items: readonly ItemWrite[];
  readonly signals: readonly SignalWrite[];
  readonly ops: readonly OpRecord[];
  /** True when the set raised the active counts over the review threshold. */
  readonly reviewCrossed: boolean;
}

function countsOf(items: Iterable<RuleItem>): ItemCounts {
  const active: Record<ItemType, number> = { decision: 0, pitfall: 0, lesson: 0 };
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
    if (!known.has(id.value) && tx.get('SELECT 1 AS taken FROM items WHERE id = ?', id.value) === undefined) return ok(id.value);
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

/** Apply the deltas, in order, to the live items and the items that they name. Nothing is written here. */
export function planDeltas(tx: WriteTx, input: DeltaPlanInput): ShellResult<DeltaPlan> {
  const live = loadItems(tx, 'i.state IN (?, ?)', LIVE);
  if (!live.ok) return live;
  const known = new Map<ItemId, RuleItem>(live.value.map(item => [item.id, item]));
  const before = countsOf(known.values());
  const items: ItemWrite[] = [];
  const signals: SignalWrite[] = [];
  const ops: OpRecord[] = [];
  for (const delta of input.deltas) {
    let current: RuleItem | null = null;
    if (delta.kind !== 'add') {
      current = known.get(delta.itemId) ?? null;
      if (current === null) {
        const loaded = loadItems(tx, 'i.id = ?', [delta.itemId]);
        if (!loaded.ok) return loaded;
        current = loaded.value[0] ?? null;
      }
    }
    let newItemId: ItemId | undefined;
    if (delta.kind === 'add' || delta.kind === 'supersede') {
      const made = newId(tx, known, delta.fields, input.suffix);
      if (!made.ok) return made;
      newItemId = made.value;
    }
    const change = applyCuratorDelta(delta, current, {
      batch: input.batch, counts: countsOf(known.values()), nowMs: input.nowMs,
      ...(newItemId === undefined ? {} : { newItemId }),
    });
    if (!change.ok) {
      if (change.error.code !== 'CURATION_CANDIDATE_FULL') return change;
      ops.push({ op: 'candidate-full' });
      continue;
    }
    const evidence = change.value.evidence.map(({ sessionId, seq }) => ({ sessionId, seq }));
    for (const item of [change.value.item, change.value.replacement]) {
      if (item === undefined) continue;
      known.set(item.id, item);
      items.push({ kind: 'put', item, evidence });
    }
    ops.push(opOf(input.mode, delta, change.value.item.id, current, change.value.item));
    signals.push(...signalsOf(delta, change.value.item.id, change.value.evidence));
  }
  return ok({ items, signals, ops, reviewCrossed: crossedReviewThreshold(before, countsOf(known.values())) });
}

export interface MaintenancePlan {
  readonly items: readonly ItemWrite[];
  readonly ops: readonly OpRecord[];
}

/** The weekly maintenance: a candidate that is 60 days old and an item with no use for 90 days or two contradictions retire. */
export function planMaintenance(tx: ReadTx, nowMs: number): ShellResult<MaintenancePlan> {
  const loaded = loadItems(tx, 'i.state IN (?, ?, ?)', MAINTAINED);
  if (!loaded.ok) return loaded;
  const items: ItemWrite[] = [];
  const ops: OpRecord[] = [];
  for (const item of loaded.value) {
    const next = maintainItem(item, nowMs, { lastUsedAtMs: item.lastUsedAtMs, contradictionSessions: item.contradictionSessions });
    if (!next.ok) return next;
    if (next.value.state === item.state) continue;
    items.push({ kind: 'put', item: next.value });
    ops.push({ op: 'maintain', itemId: item.id, fromState: item.state, toState: next.value.state });
  }
  return ok({ items, ops });
}
