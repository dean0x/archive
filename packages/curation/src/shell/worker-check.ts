import { isOtherAgent, ok } from '@internal/contract';
import type { ProjectRef, SessionId } from '@internal/contract';
import { packCheck, readyChecks } from '../core/check-pack.js';
import type { CheckNote } from '../core/check-pack.js';
import { factsOf } from '../core/curator-io.js';
import type { PackEntry, PackedBatch } from '../core/curator-io.js';
import type { ShellResult } from '../core/errors.js';
import { hasSupport, isEligible } from '../core/rules.js';
import type { BoundCitation, SessionFacts } from '../core/rules.js';
import type { ItemId } from '../core/schema.js';
import { MAX_CHECK_ITEMS, PARK_AFTER_FAILURES } from '../core/schedule.js';
import { hasSecretText } from '../core/text.js';
import { withTx } from './db.js';
import type { Store, StoreDeadline } from './db.js';
import type { ArchivePort } from './ports.js';
import { readAttempt, readSourceLinks } from './store.js';
import type { StoreSnapshot, StoredLink } from './store.js';
import { UNREADABLE_ROW, readSessionGroups, storedEntry } from './worker-facts.js';

type CheckArchive = Pick<ArchivePort, 'copyGroups' | 'readEvents' | 'resolveCitation' | 'scanSecrets' | 'sessionOrigins'>;

/** Resolve each selected source once. The store bounds the links of each note. */
function checkEntries(
  p: ProjectRef, archive: CheckArchive, links: ReadonlyMap<ItemId, readonly StoredLink[]>,
): ShellResult<ReadonlyMap<ItemId, readonly PackEntry[]>> {
  const ids = [...new Set([...links.values()].flatMap(rows => rows.map(row => row.sessionId)))];
  const origins = archive.sessionOrigins(p, ids);
  if (!origins.ok) return origins;
  const cache = new Map<string, PackEntry | undefined>();
  const result = new Map<ItemId, readonly PackEntry[]>();
  for (const [id, rows] of links) {
    const sources: PackEntry[] = [];
    for (const { sessionId, seq } of rows) {
      const cite = `${sessionId}#${seq}`;
      const origin = origins.value.get(sessionId);
      if (origin?.notes !== 'yes') continue;
      if (!cache.has(cite)) {
        const resolved = archive.resolveCitation(p, cite);
        if (!resolved.ok && !UNREADABLE_ROW.has(resolved.error.code)) return resolved;
        const entry = resolved.ok && !('deleted' in resolved.value)
          ? storedEntry(p, archive, origin, sessionId, resolved.value) : ok(undefined);
        if (!entry.ok && !UNREADABLE_ROW.has(entry.error.code)) return entry;
        cache.set(cite, entry.ok ? entry.value : undefined);
      }
      const entry = cache.get(cite);
      if (entry !== undefined && entry.excluded !== true && isEligible(entry.event)) sources.push(entry);
    }
    result.set(id, sources);
  }
  return ok(result);
}

interface CheckWork {
  readonly batch: PackedBatch;
  readonly wait: readonly ItemId[];
}

function supportSessions(
  entries: readonly PackEntry[], groups: ReadonlyMap<SessionId, SessionId>,
): ReadonlyMap<SessionId, SessionFacts> {
  const sessions = new Map<SessionId, SessionFacts>();
  for (const { sessionId, trust } of entries) {
    const group = groups.get(sessionId);
    if (group !== undefined) sessions.set(sessionId, { group, trust, claude: !isOtherAgent(sessionId) });
  }
  return sessions;
}

const supportCitations = (entries: readonly PackEntry[]): readonly BoundCitation[] =>
  entries.map(entry => ({ sessionId: entry.sessionId, seq: entry.event.seq, kind: entry.event.kind,
    agent: entry.event.agent, ...factsOf(entry) }));

/** Read the eligibility, paid tries and live evidence of the oldest notes with room. */
export function prepareCheck(
  p: ProjectRef, archive: CheckArchive, store: Store, snapshot: StoreSnapshot, deadline: StoreDeadline, nowMs: number,
): ShellResult<CheckWork> | Promise<ShellResult<CheckWork>> {
  const wait: ItemId[] = [];
  const due = readyChecks(snapshot.items, snapshot.counts, nowMs).filter(({ id, fields: { title, line, body, why } }) => {
    if (!hasSecretText(archive.scanSecrets, title, line, body, why)) return true;
    wait.push(id);
    return false;
  });
  const selected = withTx(store, { mode: 'read', deadline }, tx => {
    const items: typeof due[number][] = [];
    for (const item of due) {
      const attempt = readAttempt(tx, 'check', item.id);
      if (!attempt.ok) return attempt;
      if ((attempt.value?.count ?? 0) >= PARK_AFTER_FAILURES) wait.push(item.id);
      else if (items.length < MAX_CHECK_ITEMS) items.push(item);
    }
    return ok(items);
  });
  if (!selected.ok) return selected;
  const active = snapshot.items.filter(item => item.state === 'active');
  const pack = (notes: readonly CheckNote[]): ShellResult<CheckWork> => {
    const packed = packCheck(notes, active, snapshot.counts, nowMs, archive.scanSecrets);
    return packed.ok ? ok({ batch: packed.value, wait }) : packed;
  };
  if (selected.value.length === 0) return pack([]);
  const links = readSourceLinks(store, selected.value.map(({ id }) => id), deadline);
  if (!links.ok) return links;
  const entries = checkEntries(p, archive, links.value);
  if (!entries.ok) return entries;
  const candidates = selected.value.filter(({ state }) => state === 'candidate').flatMap(({ id }) => entries.value.get(id) ?? []);
  const groups = readSessionGroups(p, archive, [...new Set(candidates.map(({ sessionId }) => sessionId))]);
  const packSupported = (resolved: ShellResult<ReadonlyMap<SessionId, SessionId>>): ShellResult<CheckWork> => {
    if (!resolved.ok) return resolved;
    const notes: CheckNote[] = [];
    for (const item of selected.value) {
      const sources = entries.value.get(item.id) ?? [];
      if (sources.length === 0 || (item.state === 'candidate' && !hasSupport(
        item.fields.type, item.sources, [], supportCitations(sources), supportSessions(sources, resolved.value),
      ))) wait.push(item.id);
      else notes.push({ item, sources });
    }
    return pack(notes);
  };
  return groups instanceof Promise ? groups.then(packSupported) : packSupported(groups);
}
