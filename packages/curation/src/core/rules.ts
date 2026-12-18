import { ok } from '@internal/contract';
import type { ArchiveEvent, Citation, SessionId } from '@internal/contract';
import { curationErr } from './errors.js';
import type { CurationResult } from './errors.js';
import { ITEM_TYPES, MAX_DELTA_CITATIONS } from './schema.js';
import type { CuratorDelta, ItemFields, ItemId, ItemType } from './schema.js';

export const ITEM_STATES = Object.freeze(['candidate', 'active', 'deprecated', 'retired', 'promoted'] as const);
export type ItemState = (typeof ITEM_STATES)[number];
export type BatchEvidence = Pick<ArchiveEvent, 'kind' | 'agent'> | { readonly deleted: true };
export type BoundCitation = Citation & Pick<ArchiveEvent, 'kind' | 'agent'>;
export type ItemCounts = { readonly active: Readonly<Record<ItemType, number>>; readonly candidates: number };
export type ItemSource = { readonly sessionId: SessionId; readonly gone: boolean };
export type RuleItem = {
  readonly id: ItemId;
  readonly state: ItemState;
  readonly fields: ItemFields;
  readonly pinned: boolean;
  readonly createdAtMs: number;
  readonly activeSinceMs: number | null;
  readonly sources: readonly ItemSource[];
};

export type CuratorContext = {
  readonly batch: ReadonlyMap<string, BatchEvidence>;
  readonly counts: ItemCounts;
  readonly nowMs: number;
  readonly newItemId?: ItemId;
};
export type CuratorChange = {
  readonly item: RuleItem;
  readonly replacement?: RuleItem;
  readonly evidence: readonly BoundCitation[];
};
export type UserAction = 'accept' | 'restore' | 'retire' | 'promote';
export type UseSignals = {
  readonly lastUsedAtMs: number | null;
  readonly contradictionSessions: readonly SessionId[];
};

const TRANSITIONS: Readonly<Record<ItemState, readonly ItemState[]>> = {
  candidate: ['active', 'retired'],
  active: ['deprecated', 'retired', 'promoted'],
  deprecated: ['active', 'retired'],
  retired: ['active'],
  promoted: [],
};
export const MAX_ACTIVE = 30;
export const MAX_ACTIVE_PER_TYPE = 10;
export const MAX_CANDIDATES = 50;
export const MAX_SOURCE_SESSIONS = 20;
// Retention bounds of the store: versions per item, buried items, queued feedback rows, operation records
// and the durable keys of sent signals.
export const MAX_HISTORY_VERSIONS = 3;
export const MAX_GRAVEYARD_ROWS = 200;
export const MAX_OUTBOX_ROWS = 200;
export const MAX_OPS_ROWS = 1_000;
export const MAX_SIGNAL_KEYS = 20_000;
// A review run writes one operation row for each item that it changes, named `review-` and the delta kind.
// Status finds the items of the last review by this prefix.
export const REVIEW_OP_PREFIX = 'review-';
const DAY_MS = 86_400_000;
const CANDIDATE_TTL_MS = 60 * DAY_MS;
const INACTIVE_TTL_MS = 90 * DAY_MS;

export function checkTransition(from: ItemState, to: ItemState): CurationResult<void> {
  return TRANSITIONS[from].includes(to) ? ok(undefined) : curationErr('CURATION_TRANSITION');
}

export function bindEvidence(
  citations: readonly Citation[],
  batch: ReadonlyMap<string, BatchEvidence>,
): CurationResult<readonly BoundCitation[]> {
  if (citations.length === 0) return curationErr('CURATION_EVIDENCE');
  if (citations.length > MAX_DELTA_CITATIONS) return curationErr('CURATION_LIMIT');
  const bound = new Map<string, BoundCitation>();
  for (const { sessionId, seq } of citations) {
    const key = `${sessionId}#${seq}`;
    const event = batch.get(key);
    if (!event || 'deleted' in event ||
      (event.kind !== 'user' && event.kind !== 'assistant' && event.kind !== 'summary')) {
      return curationErr('CURATION_EVIDENCE');
    }
    bound.set(key, { sessionId, seq, kind: event.kind, agent: event.agent });
  }
  return ok([...bound.values()]);
}

function nonnegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validCounts(counts: ItemCounts): boolean {
  return nonnegativeInteger(counts.candidates) && ITEM_TYPES.every(type => nonnegativeInteger(counts.active[type]));
}

/** True when the counts stay inside every cap: 30 active, 10 active per type and 50 candidates. */
export function withinCaps(counts: ItemCounts): boolean {
  return validCounts(counts) && counts.candidates <= MAX_CANDIDATES &&
    ITEM_TYPES.every(type => counts.active[type] <= MAX_ACTIVE_PER_TYPE) &&
    ITEM_TYPES.reduce((sum, type) => sum + counts.active[type], 0) <= MAX_ACTIVE;
}

function admit(state: 'active' | 'candidate', type: ItemType, counts: ItemCounts): CurationResult<void> {
  if (state === 'candidate') return counts.candidates < MAX_CANDIDATES ? ok(undefined) : curationErr('CURATION_LIMIT');
  const total = ITEM_TYPES.reduce((sum, type) => sum + counts.active[type], 0);
  return total < MAX_ACTIVE && counts.active[type] < MAX_ACTIVE_PER_TYPE ? ok(undefined) : curationErr('CURATION_LIMIT');
}

function move(item: RuleItem, to: ItemState, nowMs: number): CurationResult<RuleItem> {
  const check = checkTransition(item.state, to);
  if (!check.ok) return check;
  return ok({ ...item, state: to, activeSinceMs: to === 'active' ? nowMs : item.activeSinceMs });
}

function extendSources(
  sources: readonly ItemSource[], evidence: readonly BoundCitation[],
): CurationResult<readonly ItemSource[]> {
  const bySession = new Map(sources.map(source => [source.sessionId, source]));
  for (const { sessionId } of evidence) {
    const previous = bySession.get(sessionId);
    if (previous?.gone) return curationErr('CURATION_EVIDENCE');
    if (previous) continue;
    if (bySession.size >= MAX_SOURCE_SESSIONS) return curationErr('CURATION_LIMIT');
    bySession.set(sessionId, { sessionId, gone: false });
  }
  return ok([...bySession.values()]);
}

/** The curator reads only main-agent user, assistant and summary events. */
export function isEligible<E extends Pick<ArchiveEvent, 'kind' | 'agent'>>(
  event: E,
): event is E & { readonly kind: 'user' | 'assistant' | 'summary'; readonly agent: 'main' } {
  const { agent, kind } = event;
  return agent === 'main' && (kind === 'user' || kind === 'assistant' || kind === 'summary');
}

/** A main-agent user event is the only evidence of what the user wants. */
export function isEligibleUser({ agent, kind }: Pick<ArchiveEvent, 'kind' | 'agent'>): boolean {
  return agent === 'main' && kind === 'user';
}

function hasMainUser(evidence: readonly BoundCitation[]): boolean {
  return evidence.some(isEligibleUser);
}

function canActivate(sources: readonly ItemSource[], evidence: readonly BoundCitation[]): boolean {
  return hasMainUser(evidence) && sources.filter(source => !source.gone).length >= 2;
}

function createItem(
  id: ItemId, fields: ItemFields, evidence: readonly BoundCitation[], counts: ItemCounts, nowMs: number,
): CurationResult<RuleItem> {
  const sources = extendSources([], evidence);
  if (!sources.ok) return sources;
  const state = canActivate(sources.value, evidence) ? 'active' : 'candidate';
  const capacity = admit(state, fields.type, counts);
  if (!capacity.ok) return capacity;
  return ok({ id, fields: { ...fields }, sources: sources.value, state, pinned: false,
    createdAtMs: nowMs, activeSinceMs: state === 'active' ? nowMs : null });
}

function supersede(
  item: RuleItem, fields: ItemFields, evidence: readonly BoundCitation[], context: CuratorContext,
): CurationResult<CuratorChange> {
  const { counts, newItemId, nowMs } = context;
  if (newItemId === undefined || newItemId === item.id) return curationErr('CURATION_SCHEMA');
  const original = move(item, 'deprecated', nowMs);
  if (!original.ok) return original;
  const type = item.fields.type;
  if (counts.active[type] === 0) return curationErr('CURATION_SCHEMA');
  const remaining = { ...counts, active: { ...counts.active, [type]: counts.active[type] - 1 } };
  const replacement = createItem(newItemId, fields, evidence, remaining, nowMs);
  return replacement.ok ? ok({ item: original.value, replacement: replacement.value, evidence }) : replacement;
}

function applyToItem(
  delta: Exclude<CuratorDelta, { readonly kind: 'add' }>, item: RuleItem,
  evidence: readonly BoundCitation[], context: CuratorContext,
): CurationResult<CuratorChange> {
  const { kind } = delta;
  if (item.pinned && (kind === 'patch' || kind === 'retire' || kind === 'supersede')) {
    return curationErr('CURATION_PINNED');
  }
  if ((kind === 'supersede' || kind === 'applied' || kind === 'contradicted') && item.state !== 'active') {
    return curationErr('CURATION_TRANSITION');
  }
  if ((kind === 'patch' || kind === 'reinforce') && item.state !== 'candidate' && item.state !== 'active') {
    return curationErr('CURATION_TRANSITION');
  }
  if ((kind === 'reinforce' || (item.state === 'active' &&
    (kind === 'patch' || kind === 'supersede' || kind === 'retire'))) && !hasMainUser(evidence)) {
    return curationErr('CURATION_EVIDENCE');
  }
  const sources = extendSources(item.sources, evidence);
  if (!sources.ok) return sources;
  const updated = { ...item, sources: sources.value };
  switch (delta.kind) {
    case 'supersede':
      return supersede(updated, delta.fields, evidence, context);
    case 'retire': {
      const retired = move(updated, 'retired', context.nowMs);
      return retired.ok ? ok({ item: retired.value, evidence }) : retired;
    }
    case 'patch':
      return ok({ item: { ...updated, fields: { ...item.fields, ...delta.fields } }, evidence });
    case 'reinforce': {
      if (item.state === 'active' || !canActivate(sources.value, evidence)) return ok({ item: updated, evidence });
      const activated = activate(updated, context.counts, context.nowMs);
      return activated.ok ? ok({ item: activated.value, evidence }) : activated;
    }
    case 'applied':
    case 'contradicted':
      return ok({ item: updated, evidence });
    default: {
      const exhaustive: never = delta;
      return exhaustive;
    }
  }
}

export function applyCuratorDelta(
  delta: CuratorDelta, item: RuleItem | null, context: CuratorContext,
): CurationResult<CuratorChange> {
  if (!nonnegativeInteger(context.nowMs) || !validCounts(context.counts)) return curationErr('CURATION_SCHEMA');
  const evidence = bindEvidence(delta.citations, context.batch);
  if (!evidence.ok) return evidence;
  if (delta.kind === 'add') {
    if (item !== null || context.newItemId === undefined) return curationErr('CURATION_SCHEMA');
    const created = createItem(context.newItemId, delta.fields, evidence.value, context.counts, context.nowMs);
    return created.ok ? ok({ item: created.value, evidence: evidence.value }) : created;
  }
  if (item === null || item.id !== delta.itemId) return curationErr('CURATION_SCHEMA');
  if (item.sources.length > MAX_SOURCE_SESSIONS) return curationErr('CURATION_LIMIT');
  return applyToItem(delta, item, evidence.value, context);
}

function activate(item: RuleItem, counts: ItemCounts, nowMs: number): CurationResult<RuleItem> {
  const capacity = admit('active', item.fields.type, counts);
  return capacity.ok ? move(item, 'active', nowMs) : capacity;
}

export function applyUserAction(
  item: RuleItem, action: UserAction, counts: ItemCounts, nowMs: number,
): CurationResult<RuleItem> {
  if (!nonnegativeInteger(nowMs) || !validCounts(counts)) return curationErr('CURATION_SCHEMA');
  switch (action) {
    case 'accept':
      return item.state === 'candidate' ? activate(item, counts, nowMs) : curationErr('CURATION_TRANSITION');
    case 'restore':
      return item.state === 'deprecated' || item.state === 'retired'
        ? activate(item, counts, nowMs) : curationErr('CURATION_TRANSITION');
    case 'retire':
      return move(item, 'retired', nowMs);
    case 'promote':
      return move(item, 'promoted', nowMs);
    default: {
      const exhaustive: never = action;
      return exhaustive;
    }
  }
}

export function maintainItem(item: RuleItem, nowMs: number, signals: UseSignals): CurationResult<RuleItem> {
  if (!nonnegativeInteger(nowMs) || (signals.lastUsedAtMs !== null && !nonnegativeInteger(signals.lastUsedAtMs))) {
    return curationErr('CURATION_SCHEMA');
  }
  if (item.sources.length > MAX_SOURCE_SESSIONS || signals.contradictionSessions.length > MAX_SOURCE_SESSIONS) {
    return curationErr('CURATION_LIMIT');
  }
  if (item.state === 'candidate') {
    return nowMs - item.createdAtMs >= CANDIDATE_TTL_MS ? move(item, 'retired', nowMs) : ok({ ...item });
  }
  if (item.pinned || (item.state !== 'active' && item.state !== 'deprecated')) return ok({ ...item });
  const liveSources = new Set(item.sources.filter(source => !source.gone).map(source => source.sessionId));
  const contradictions = new Set(signals.contradictionSessions.filter(sessionId => liveSources.has(sessionId)));
  const lastUse = Math.max(item.activeSinceMs ?? item.createdAtMs, signals.lastUsedAtMs ?? 0);
  return contradictions.size >= 2 || nowMs - lastUse >= INACTIVE_TTL_MS
    ? move(item, 'retired', nowMs) : ok({ ...item });
}

export function markSourceGone(item: RuleItem, sessionId: SessionId): CurationResult<RuleItem> {
  if (item.sources.length > MAX_SOURCE_SESSIONS) return curationErr('CURATION_LIMIT');
  const sources = item.sources.map(source => source.sessionId === sessionId ? { ...source, gone: true } : source);
  const updated = { ...item, sources };
  if (item.state === 'candidate' && sources.length > 0 && sources.every(source => source.gone)) {
    return move(updated, 'retired', item.createdAtMs);
  }
  return ok(updated);
}
