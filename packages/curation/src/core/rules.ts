import { ok } from '@internal/contract';
import type { ArchiveEvent, Citation, PromptMark, SessionId } from '@internal/contract';
import type { RunMode } from './curator-io.js';
import { curationErr, refused } from './errors.js';
import type { CurationResult } from './errors.js';
import { ITEM_TYPES, MAX_DELTA_CITATIONS } from './schema.js';
import type { CuratorDelta, ItemFields, ItemId, ItemType } from './schema.js';
import type { TrustClass } from './session-entries.js';

export const ITEM_STATES = Object.freeze(['candidate', 'active', 'deprecated', 'retired', 'promoted'] as const);
export type ItemState = (typeof ITEM_STATES)[number];
export const ITEM_LOOKS = ['none', 'ready', 'wait', 'kept'] as const;
export type ItemLook = typeof ITEM_LOOKS[number];
/** What the archive says about one event, beside its kind and agent. The model gives none of it. */
export type EventFacts = {
  /** The trust class of its session. */
  readonly trust: TrustClass;
  /** The mark of a message of the person. `null`: the event is no such message. */
  readonly mark: PromptMark | null;
  /** Its time in milliseconds. `null`: estimated or not readable, which counts as the oldest. */
  readonly atMs: number | null;
};
export type BatchEvidence = (Pick<ArchiveEvent, 'kind' | 'agent'> & EventFacts) | { readonly deleted: true };
export type BoundCitation = Citation & Pick<ArchiveEvent, 'kind' | 'agent'> & EventFacts;
/** A live session: one of Claude Code or of another agent, and the group that it shares with its likely copies. */
export type SourceGroup = { readonly claude: boolean; readonly group: SessionId };
export type SessionFacts = SourceGroup & { readonly trust: TrustClass };
/** One source link of a note. `facts: null`: the row was not read, so it says nothing. */
export type SourceLink = Citation & { readonly facts: EventFacts | null };
export type ItemCounts = { readonly active: Readonly<Record<ItemType, number>>; readonly candidates: number };
export type ItemSource = { readonly sessionId: SessionId; readonly gone: boolean };
export type RuleItem = {
  readonly id: ItemId;
  readonly state: ItemState;
  readonly fields: ItemFields;
  readonly pinned: boolean;
  readonly look?: ItemLook;
  readonly replaces?: ItemId | null;
  readonly createdAtMs: number;
  readonly activeSinceMs: number | null;
  readonly sources: readonly ItemSource[];
};

export type CuratorContext = {
  readonly mode: RunMode;
  readonly batch: ReadonlyMap<string, BatchEvidence>;
  readonly counts: ItemCounts;
  readonly nowMs: number;
  readonly newItemId?: ItemId;
  /** The live sessions among the sources of the named note and the cited sessions. No other session counts. */
  readonly sessions: ReadonlyMap<SessionId, SessionFacts>;
  /** The source links of the named note. A new note has none. */
  readonly links: readonly SourceLink[];
  /** The sessions that the store has as a contradiction of the named note. Their messages are no support of it. */
  readonly contradicting: readonly SessionId[];
};
export type CuratorChange = {
  readonly item: RuleItem;
  readonly replacement?: RuleItem;
  readonly evidence: readonly BoundCitation[];
  /** The part of the evidence that makes a signal. */
  readonly signalled: readonly BoundCitation[];
};
export type UserAction = 'accept' | 'restore' | 'retire' | 'promote';
export type UseSignals = {
  readonly lastUsedAtMs: number | null;
  readonly contradictionSessions: readonly SessionId[];
  /** The live sessions among the contradiction sessions. */
  readonly sessions: ReadonlyMap<SessionId, SourceGroup>;
};

const TRANSITIONS: Readonly<Record<ItemState, readonly ItemState[]>> = {
  candidate: ['active', 'retired'],
  active: ['deprecated', 'retired', 'promoted'],
  deprecated: ['active', 'retired'],
  retired: ['active'],
  promoted: [],
};
export const MAX_ACTIVE = 40;
export const MAX_ACTIVE_PER_TYPE = 10;
export const MAX_CANDIDATES = 50;
export const MAX_SOURCE_SESSIONS = 20;
/** The places that a pack of class 2 or 3 may fill. The rest stays for class 1. */
export const MAX_WEAK_CANDIDATES = 25;
export const MAX_WEAK_SOURCE_SESSIONS = 10;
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
    const { kind, agent, trust, mark, atMs } = event;
    bound.set(key, { sessionId, seq, kind, agent, trust, mark, atMs });
  }
  return ok([...bound.values()]);
}

function nonnegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validCounts(counts: ItemCounts): boolean {
  return nonnegativeInteger(counts.candidates) && ITEM_TYPES.every(type => nonnegativeInteger(counts.active[type]));
}

/** True when the counts stay inside the active and candidate caps. */
export function withinCaps(counts: ItemCounts): boolean {
  return validCounts(counts) && counts.candidates <= MAX_CANDIDATES &&
    ITEM_TYPES.every(type => counts.active[type] <= MAX_ACTIVE_PER_TYPE) &&
    ITEM_TYPES.reduce((sum, type) => sum + counts.active[type], 0) <= MAX_ACTIVE;
}

function hasActivePlace(type: ItemType, counts: ItemCounts): boolean {
  const total = ITEM_TYPES.reduce((sum, type) => sum + counts.active[type], 0);
  return total < MAX_ACTIVE && counts.active[type] < MAX_ACTIVE_PER_TYPE;
}

function move(item: RuleItem, to: ItemState, nowMs: number): CurationResult<RuleItem> {
  const check = checkTransition(item.state, to);
  if (!check.ok) return check;
  return ok({ ...item, state: to, activeSinceMs: to === 'active' ? nowMs : item.activeSinceMs });
}

/** A pack holds one class. A pack of class 2 or 3 is weak: it takes fewer places and is held to more. */
const isWeakPack = (evidence: readonly BoundCitation[]): boolean => evidence.some(one => one.trust !== 1);

function extendSources(
  sources: readonly ItemSource[], evidence: readonly BoundCitation[],
): CurationResult<readonly ItemSource[]> {
  const cap = isWeakPack(evidence) ? MAX_WEAK_SOURCE_SESSIONS : MAX_SOURCE_SESSIONS;
  const bySession = new Map(sources.map(source => [source.sessionId, source]));
  for (const { sessionId } of evidence) {
    const previous = bySession.get(sessionId);
    if (previous?.gone) return curationErr('CURATION_EVIDENCE');
    if (previous) continue;
    if (bySession.size >= cap) return curationErr('CURATION_LIMIT');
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

/** A message that the person typed: only a session of class 1 proves it. */
const isTyped = ({ trust, mark }: EventFacts): boolean => trust === 1 && mark === 'typed';

/** A prompt that can speak for the person. A first prompt never does, and nothing of class 3. */
const isStrong = ({ trust, mark }: EventFacts): boolean => trust !== 3 && (mark === 'typed' || mark === 'later');

/** The cited messages of a main user. The other cited events speak for no one. */
const citedUsers = (evidence: readonly BoundCitation[]): readonly BoundCitation[] => evidence.filter(isEligibleUser);

const sessionsOf = (cites: readonly { readonly sessionId: SessionId }[]): readonly SessionId[] =>
  cites.map(cite => cite.sessionId);

/**
 * The number of sources of a set of sessions: each live session of Claude Code, and each group of copies that holds
 * none of them.
 */
export function countSources(sessionIds: Iterable<SessionId>, sessions: ReadonlyMap<SessionId, SourceGroup>): number {
  const live = [...new Set(sessionIds)].flatMap(id => {
    const found = sessions.get(id);
    return found === undefined ? [] : [found];
  });
  const claude = live.filter(one => one.claude);
  const taken = new Set(claude.map(one => one.group));
  const others = new Set(live.filter(one => !one.claude && !taken.has(one.group)).map(one => one.group));
  return claude.length + others.size;
}

/** The source links that a change adds, with the facts of the pack. */
export function linksOf(evidence: readonly BoundCitation[]): readonly SourceLink[] {
  return evidence.map(({ sessionId, seq, kind, agent, trust, mark, atMs }) =>
    ({ sessionId, seq, facts: { trust, mark: isEligibleUser({ kind, agent }) ? mark : null, atMs } }));
}

/** A wish can use one typed message. Other notes need support from two sources. */
function hasSupport(
  type: ItemType, sources: readonly ItemSource[], links: readonly SourceLink[], evidence: readonly BoundCitation[],
  sessions: ReadonlyMap<SessionId, SessionFacts>,
): boolean {
  const cited = citedUsers(evidence);
  if (type === 'wish') {
    const live = [...links, ...linksOf(evidence)].filter(({ sessionId }) => sessions.has(sessionId));
    return live.some(({ facts }) => facts !== null && isTyped(facts)) ||
      countSources(sessionsOf(live.filter(({ facts }) => facts !== null && isStrong(facts))), sessions) >= 2;
  }
  if (countSources(sessionsOf(cited.filter(isStrong)), sessions) >= 2) return true;
  if (!cited.some(isTyped)) return false;
  const all = [...links, ...linksOf(evidence)];
  const strong = new Set(sessionsOf(all.filter(({ facts }) => facts !== null && isStrong(facts))));
  const counted = sources.filter(({ sessionId, gone }) =>
    !gone && (sessions.get(sessionId)?.trust === 1 || strong.has(sessionId)));
  return countSources(sessionsOf(counted), sessions) >= 2;
}

/** A typed message, or strong prompts of two sources. The sources that a note has already do not count. */
function mayChangeActive(evidence: readonly BoundCitation[], sessions: ReadonlyMap<SessionId, SessionFacts>): boolean {
  const cited = citedUsers(evidence);
  return cited.some(isTyped) || countSources(sessionsOf(cited.filter(isStrong)), sessions) >= 2;
}

/** A review shows the model only a part of the sources. A note with a live source and none in the pack was not seen. */
function unseen(item: RuleItem, { batch, links, sessions }: CuratorContext): boolean {
  if (!item.sources.some(source => !source.gone && sessions.has(source.sessionId))) return false;
  return !links.some(({ sessionId, seq }) => {
    const sent = batch.get(`${sessionId}#${seq}`);
    return sent !== undefined && !('deleted' in sent);
  });
}

const newest = (events: readonly EventFacts[]): number =>
  events.reduce((latest, { atMs }) => Math.max(latest, atMs ?? Number.NEGATIVE_INFINITY), Number.NEGATIVE_INFINITY);

/**
 * True when the evidence of a change is older than what the note rests on: its newest live typed source, and for a
 * weak pack its newest live strong prompt too. A note with no such source holds nothing back. A contradiction is no
 * support. The store does not say which message of a session contradicts, so no message of that session counts.
 */
function isOlder(
  item: RuleItem, evidence: readonly BoundCitation[], { links, sessions, contradicting }: CuratorContext,
): boolean {
  const weak = isWeakPack(evidence);
  const against = new Set(contradicting);
  const supporting = new Set(sessionsOf(item.sources.filter(({ sessionId, gone }) =>
    !gone && sessions.has(sessionId) && !against.has(sessionId))));
  const held = links.flatMap(({ sessionId, facts }) =>
    facts !== null && supporting.has(sessionId) && (isTyped(facts) || (weak && isStrong(facts))) ? [facts] : []);
  if (held.length === 0) return false;
  const strong = citedUsers(evidence).filter(isStrong);
  return newest(strong.length > 0 ? strong : evidence) < newest(held);
}

/** A copied link does not prove the date of a proposal. Compare its own strong links with live support. */
export function replacementIsOlder(
  previous: readonly SourceLink[], proposed: readonly SourceLink[], contradicting: readonly SessionId[],
): boolean {
  const key = ({ sessionId, seq }: SourceLink): string => `${sessionId}#${seq}`;
  const copied = new Set(previous.map(key));
  const own = proposed.flatMap(link => !copied.has(key(link)) && link.facts !== null && isStrong(link.facts)
    ? [link.facts] : []);
  const weak = !own.some(isTyped);
  const against = new Set(contradicting);
  const held = previous.flatMap(({ sessionId, facts }) => !against.has(sessionId) && facts !== null &&
    (isTyped(facts) || (weak && isStrong(facts))) ? [facts] : []);
  return newest(own) < newest(held);
}

function createItem(
  id: ItemId, fields: ItemFields, evidence: readonly BoundCitation[], context: CuratorContext,
  original: RuleItem | null = null, copySources = false,
): CurationResult<RuleItem> {
  const copied = copySources ? original?.sources.filter(source => !source.gone) ?? [] : [];
  const sources = extendSources(copied, evidence);
  if (!sources.ok) return sources;
  const { nowMs, sessions, counts } = context;
  const places = isWeakPack(evidence) ? MAX_WEAK_CANDIDATES : MAX_CANDIDATES;
  if (counts.candidates >= places) return curationErr('CURATION_CANDIDATE_FULL');
  const ready = original !== null || hasSupport(fields.type, sources.value, [], evidence, sessions);
  return ok({ id, fields: { ...fields }, sources: sources.value, state: 'candidate', pinned: false,
    createdAtMs: nowMs, activeSinceMs: null, look: ready ? 'ready' : 'none', replaces: original?.id ?? null });
}

function proposeReplacement(
  item: RuleItem, fields: ItemFields, evidence: readonly BoundCitation[], context: CuratorContext, copySources: boolean,
): CurationResult<CuratorChange> {
  const { newItemId } = context;
  if (newItemId === undefined || newItemId === item.id) return curationErr('CURATION_SCHEMA');
  const replacement = createItem(newItemId, fields, evidence, context, item, copySources);
  return replacement.ok ? ok({ item, replacement: replacement.value, evidence, signalled: evidence }) : replacement;
}

function lookAfterEvidence(item: RuleItem, evidence: readonly BoundCitation[], context: CuratorContext): ItemLook {
  const look = item.look ?? 'none';
  if (item.pinned || (look !== 'none' && look !== 'wait') || (item.state !== 'candidate' && look !== 'wait')) return look;
  if (look === 'wait' && !evidence.some(cite => !context.links.some(link =>
    cite.sessionId === link.sessionId && cite.seq === link.seq))) return look;
  return hasSupport(item.fields.type, item.sources, context.links, evidence, context.sessions) ? 'ready' : look;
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
  const rewrite = kind === 'patch' || kind === 'supersede' || kind === 'retire';
  if (kind === 'reinforce' && citedUsers(evidence).length === 0) return curationErr('CURATION_EVIDENCE');
  if (rewrite && item.state === 'active' && !mayChangeActive(evidence, context.sessions)) {
    return curationErr('CURATION_EVIDENCE');
  }
  // In a weak pack only the sessions with a strong prompt contradict.
  const signalled = kind === 'contradicted' && isWeakPack(evidence) ? citedUsers(evidence).filter(isStrong) : evidence;
  if (signalled.length === 0) return curationErr('CURATION_EVIDENCE');
  // The answer is not at fault in these two cases: it does not see the times of a note, or what a review left out.
  // Each has a reason of its own, so that the commit leaves the change out and keeps the rest.
  if (context.mode === 'review' && rewrite && unseen(item, context)) return refused('CURATION_EVIDENCE', 'rule-unseen');
  if (context.mode === 'extract' && (rewrite || kind === 'contradicted') && isOlder(item, evidence, context)) {
    return refused('CURATION_EVIDENCE', 'rule-older');
  }
  if (delta.kind === 'supersede') return proposeReplacement(item, delta.fields, evidence, context, false);
  if (delta.kind === 'patch' && item.state === 'active') {
    return proposeReplacement(item, { ...item.fields, ...delta.fields }, evidence, context, true);
  }
  const sources = extendSources(item.sources, evidence);
  if (!sources.ok) return sources;
  const updated = { ...item, sources: sources.value };
  const changed = (next: RuleItem): CurationResult<CuratorChange> => ok({ item: next, evidence, signalled });
  switch (delta.kind) {
    case 'retire': {
      const retired = move(updated, 'retired', context.nowMs);
      return retired.ok ? changed(retired.value) : retired;
    }
    case 'patch':
      return changed({ ...updated, fields: { ...item.fields, ...delta.fields }, look: lookAfterEvidence(updated, evidence, context) });
    case 'reinforce':
      return changed({ ...updated, look: lookAfterEvidence(updated, evidence, context) });
    case 'applied':
    case 'contradicted':
      return changed(updated);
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
    const created = createItem(context.newItemId, delta.fields, evidence.value, context);
    return created.ok ? ok({ item: created.value, evidence: evidence.value, signalled: evidence.value }) : created;
  }
  // A session that is not to be trusted can only add a note.
  if (evidence.value.some(one => one.trust === 3)) return curationErr('CURATION_EVIDENCE');
  if (item === null || item.id !== delta.itemId) return curationErr('CURATION_SCHEMA');
  if (item.sources.length > MAX_SOURCE_SESSIONS) return curationErr('CURATION_LIMIT');
  return applyToItem(delta, item, evidence.value, context);
}

export type LookVerdict =
  | { readonly kind: 'keep' | 'wait' }
  | { readonly kind: 'repair'; readonly fields: Partial<Omit<ItemFields, 'type'>> }
  | { readonly kind: 'drop'; readonly reason: string };

export interface Approval {
  readonly item: RuleItem;
  readonly deprecated?: readonly RuleItem[];
  readonly reason?: string;
}

export interface ReplacementCheck {
  readonly original: RuleItem | null;
  readonly older: boolean | undefined;
}

function activate(item: RuleItem, counts: ItemCounts, nowMs: number): CurationResult<RuleItem> {
  return hasActivePlace(item.fields.type, counts) ? move({ ...item, look: 'kept' }, 'active', nowMs) : curationErr('CURATION_LIMIT');
}

export function freeActivePlace(counts: ItemCounts, item: RuleItem): CurationResult<ItemCounts> {
  const type = item.fields.type;
  return item.state !== 'active' || counts.active[type] < 1 ? curationErr('CURATION_SCHEMA')
    : ok({ ...counts, active: { ...counts.active, [type]: counts.active[type] - 1 } });
}

/** An approval checks the same place, pin and age for a look and for a person. */
export function approveCandidate(
  item: RuleItem, counts: ItemCounts, nowMs: number, replacement: ReplacementCheck,
): CurationResult<Approval> {
  if (!nonnegativeInteger(nowMs) || !validCounts(counts)) return curationErr('CURATION_SCHEMA');
  if (item.state !== 'candidate') return curationErr('CURATION_TRANSITION');
  if (item.replaces == null) {
    const approved = activate(item, counts, nowMs);
    return approved.ok ? ok({ item: approved.value }) : approved;
  }
  const { original, older } = replacement;
  if (original === null || original.state !== 'active') return ok({ item: { ...item, replaces: null, look: 'wait' } });
  if (original.id !== item.replaces) return curationErr('CURATION_SCHEMA');
  if (original.pinned) return curationErr('CURATION_PINNED');
  if (older !== false) return refused('CURATION_EVIDENCE', 'rule-older');
  const room = freeActivePlace(counts, original);
  if (!room.ok) return room;
  const approved = activate(item, room.value, nowMs);
  return approved.ok ? ok({ item: approved.value, deprecated: [{ ...original, state: 'deprecated' }] }) : approved;
}

export function applyLook(
  item: RuleItem, verdict: LookVerdict, counts: ItemCounts, nowMs: number, replacement: ReplacementCheck,
): CurationResult<Approval> {
  if (!nonnegativeInteger(nowMs) || !validCounts(counts)) return curationErr('CURATION_SCHEMA');
  if (item.pinned) return curationErr('CURATION_PINNED');
  if ((item.state !== 'candidate' && item.state !== 'active') || item.look !== 'ready') {
    return curationErr('CURATION_TRANSITION');
  }
  if (verdict.kind === 'wait') return ok({ item: { ...item, look: 'wait' } });
  if (verdict.kind === 'drop') return ok({ item: { ...item, state: 'retired' }, reason: verdict.reason });
  const changed = verdict.kind === 'repair' ? { ...item, fields: { ...item.fields, ...verdict.fields } } : item;
  return changed.state === 'active' ? ok({ item: { ...changed, look: 'kept' } })
    : approveCandidate(changed, counts, nowMs, replacement);
}

export function applyUserAction(
  item: RuleItem, action: UserAction, counts: ItemCounts, nowMs: number,
): CurationResult<RuleItem> {
  if (!nonnegativeInteger(nowMs) || !validCounts(counts)) return curationErr('CURATION_SCHEMA');
  switch (action) {
    case 'accept':
      return item.state === 'candidate' && item.replaces == null
        ? activate(item, counts, nowMs) : curationErr('CURATION_TRANSITION');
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
  const contradictions = countSources(
    signals.contradictionSessions.filter(sessionId => liveSources.has(sessionId)), signals.sessions);
  const lastUse = Math.max(item.activeSinceMs ?? item.createdAtMs, signals.lastUsedAtMs ?? 0);
  return contradictions >= 2 || nowMs - lastUse >= INACTIVE_TTL_MS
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
