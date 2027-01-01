import { ok } from '@internal/contract';
import type { SessionId } from '@internal/contract';
import { MAX_INPUT_CHARS, clipEventText, factsOf, minuteOf } from './curator-io.js';
import type { PackEntry, PackedBatch, SentCitation } from './curator-io.js';
import { curationErr } from './errors.js';
import type { CurationResult } from './errors.js';
import { applyLook, isEligible, isTyped } from './rules.js';
import type { BatchEvidence, ItemCounts, RuleItem } from './rules.js';
import type { ItemId } from './schema.js';
import { MAX_CHECK_ITEMS } from './schedule.js';
import type { TrustClass } from './session-entries.js';
import { hasSecretText } from './text.js';
import type { SecretScan } from './text.js';

const SOURCES_PER_CHECK = 3;

const activeById = (items: readonly RuleItem[]) => new Map(items.filter(item => item.state === 'active').map(item => [item.id, item]));

const originalOf = (item: RuleItem, active: ReadonlyMap<ItemId, RuleItem>): RuleItem | null =>
  item.replaces == null ? null : active.get(item.replaces) ?? null;

function hasCheckPlace(item: RuleItem, original: RuleItem | null, counts: ItemCounts, nowMs: number): boolean {
  if (item.look !== 'ready') return false;
  const allowed = applyLook(item, { kind: 'keep' }, counts, nowMs, { original, older: false });
  return allowed.ok && allowed.value.item.look === 'kept';
}

/** Oldest first. Include each ready note that has a place on its own. */
export function readyChecks(items: readonly RuleItem[], counts: ItemCounts, nowMs: number): readonly RuleItem[] {
  const active = activeById(items);
  return items.filter(item => hasCheckPlace(item, originalOf(item, active), counts, nowMs))
    .toSorted((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));
}

export interface CheckNote {
  readonly item: RuleItem;
  readonly sources: readonly PackEntry[];
}

/** One typed source first, then the newest live sources. A source is not sent twice for one note. */
function bestSources(sources: readonly PackEntry[]): readonly PackEntry[] {
  const newest = sources.map(entry => ({ entry, facts: factsOf(entry) }))
    .toSorted((a, b) => (b.facts.atMs ?? -1) - (a.facts.atMs ?? -1) || b.entry.event.seq - a.entry.event.seq);
  const typed = newest.find(({ facts }) => isTyped(facts));
  return (typed === undefined ? newest : [typed, ...newest.filter(row => row !== typed)])
    .slice(0, SOURCES_PER_CHECK).map(({ entry }) => entry);
}

interface WireEvent extends Omit<SentCitation, 'seq' | 'sessionId'> {
  readonly cite: string;
  readonly date: string | null;
  readonly text: string;
}

function checkInput(notes: readonly CheckNote[], active: readonly RuleItem[]): PackedBatch {
  const events = new Map<string, WireEvent>();
  const evidence = new Map<string, BatchEvidence>();
  const citations: SentCitation[] = [];
  const excluded = new Set<ItemId>();
  const check = notes.map(({ item, sources }) => {
    excluded.add(item.id);
    if (item.replaces != null) excluded.add(item.replaces);
    const links = sources.flatMap(entry => {
      const { event, sessionId, estimated } = entry;
      if (!isEligible(event)) return [];
      const { kind, seq } = event;
      const cite = `${sessionId}#${seq}`;
      if (!events.has(cite)) {
        citations.push({ sessionId, seq, kind });
        events.set(cite, { cite, kind, date: estimated ? null : minuteOf(event.ts), text: clipEventText(kind, event.text) });
        evidence.set(cite, { kind, agent: 'main', ...factsOf(entry) });
      }
      return [cite];
    });
    return { id: item.id, ...item.fields, sources: links };
  });
  const others = active.filter(item => !excluded.has(item.id)).map(({ id, fields: { type, line } }) => ({ id, type, line }));
  const stdin = JSON.stringify({ check, active: others, events: [...events.values()] });
  return { mode: 'check', stdin, citations, batch: evidence, sentItemIds: new Set(check.map(({ id }) => id)),
    droppedItems: 0, consumed: 0, userEvents: citations.filter(({ kind }) => kind === 'user').length,
    ranges: [], class: null, key: check[0]?.id ?? null };
}

/** Pack a prefix of complete notes. The field and event limits leave room for the first note. */
export function packCheck(
  notes: readonly CheckNote[], active: readonly RuleItem[], counts: ItemCounts, nowMs: number, scan: SecretScan,
): CurationResult<PackedBatch> {
  const accepted: CheckNote[] = [];
  const supportSessionIds = new Set<SessionId>();
  const byId = activeById(active);
  const context = notes.length === 0 ? [] : active.filter(({ fields }) => !hasSecretText(scan, fields.line));
  const reserved = new Set<ItemId>();
  let available = counts;
  let trust: TrustClass | undefined;
  let packed = checkInput([], context);
  for (const { item, sources: evidence } of notes.slice(0, MAX_CHECK_ITEMS)) {
    const original = originalOf(item, byId);
    const affected = original?.id ?? item.id;
    if (reserved.has(affected) || !hasCheckPlace(item, original, available, nowMs)) continue;
    const eligible = evidence.filter(({ event, excluded }) => excluded !== true && isEligible(event));
    const strongest = eligible.reduce<TrustClass | undefined>((best, entry) =>
      best === undefined || entry.trust < best ? entry.trust : best, undefined);
    if (strongest === undefined) return curationErr('CURATION_EVIDENCE');
    if (trust !== undefined && trust !== strongest) continue;
    const sources = bestSources(eligible.filter(entry => entry.trust === strongest));
    const next = { item, sources };
    const proposed = checkInput([...accepted, next], context);
    if (proposed.stdin.length > MAX_INPUT_CHARS) {
      if (accepted.length === 0) return curationErr('CURATION_LIMIT');
      break;
    }
    accepted.push(next);
    if (item.state === 'candidate') {
      for (const { sessionId } of eligible) supportSessionIds.add(sessionId);
    }
    trust = strongest;
    packed = proposed;
    reserved.add(affected);
    const { type } = item.fields;
    // Another verdict can not use a place that this note might take or free.
    if (item.state === 'candidate' && original?.fields.type !== type) {
      available = { ...available, active: { ...available.active, [type]: available.active[type] + 1 } };
    }
  }
  return ok({ ...packed, supportSessionIds: [...supportSessionIds] });
}
