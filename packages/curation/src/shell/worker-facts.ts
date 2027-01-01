import { isOtherAgent, ok } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, SessionId } from '@internal/contract';
import { factsOf } from '../core/curator-io.js';
import type { PackEntry, RunMode } from '../core/curator-io.js';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { isEligible, isStrong, isTyped, replacementIsOlder } from '../core/rules.js';
import type { EventFacts, SessionFacts, SourceGroup, SourceLink } from '../core/rules.js';
import type { CuratorDelta, ItemId } from '../core/schema.js';
import { promptSpans, sessionEntries } from '../core/session-entries.js';
import type { OriginFacts, TrustClass } from '../core/session-entries.js';
import type { ArchivePort } from './ports.js';
import type { ReplacementAge, ReplacementSources, StoredItem, StoredLink } from './store.js';

// What the archive says about the sources of notes. A commit reads it before its write transaction, so no archive call
// runs while the store is locked. A session or a row that the archive does not give says nothing.

export type FactsArchive = Pick<ArchivePort, 'copyGroups' | 'readEvents' | 'sessionOrigins'>;

/** The most sessions that one call of the archive takes. A session past it does not count. */
const MAX_ASKED_SESSIONS = 1_000;
/** The most stored source rows that one commit reads. A row past it does not count. */
export const MAX_SOURCE_READS = 60;

/**
 * What a read of the events of one session gives when its file is gone, damaged or too large: no file, a line that is
 * no record or a seq out of turn, or a line or a file past its size limit. Such a row says nothing. To end the run
 * would stop each later reply that names the note, because the file does not repair itself. A delivery passes a
 * session of class 2 or 3 for the same reason.
 */
export const UNREADABLE_ROW: ReadonlySet<string> = new Set(['NOT_FOUND', 'IO_ERROR', 'INPUT_TOO_LARGE']);

const citeOf = (sessionId: SessionId, seq: number): string => `${sessionId}#${seq}`;

/**
 * The pack entry of one stored event, under the same rules as a delivery: a prompt in pieces is read whole. Absent:
 * the event may not be sent.
 */
export function storedEntry(
  p: ProjectRef, archive: Pick<FactsArchive, 'readEvents'>, origin: OriginFacts, sessionId: SessionId, event: ArchiveEvent,
): ShellResult<PackEntry | undefined> {
  const events = [event];
  const last = promptSpans(origin, Number.MAX_SAFE_INTEGER).get(event.seq);
  if (last !== undefined && last > event.seq) {
    const rest = archive.readEvents(p, sessionId, { afterSeq: event.seq, limit: last - event.seq, kinds: ['user', 'system'] });
    if (!rest.ok) return rest;
    events.push(...rest.value.events);
  }
  const [entry] = sessionEntries({ sessionId, origin, events, eventCount: Number.MAX_SAFE_INTEGER, complete: true });
  return ok(entry?.excluded === true ? undefined : entry);
}

/** Read a usable citation. `null` means an absent row. `undefined` means the source stays out. */
export function readCitationEntry(
  p: ProjectRef, archive: Pick<ArchivePort, 'readEvents' | 'resolveCitation'>, origin: OriginFacts | undefined,
  sessionId: SessionId, seq: number,
): ShellResult<PackEntry | null | undefined> {
  if (origin?.notes !== 'yes') return ok(undefined);
  const found = archive.resolveCitation(p, citeOf(sessionId, seq));
  if (!found.ok) return UNREADABLE_ROW.has(found.error.code) ? ok(null) : found;
  if ('deleted' in found.value) return ok(null);
  const entry = storedEntry(p, archive, origin, sessionId, found.value);
  if (!entry.ok) return UNREADABLE_ROW.has(entry.error.code) ? ok(null) : entry;
  return ok(entry.value !== undefined && isEligible(entry.value.event) ? entry.value : undefined);
}

/** The facts of one stored row, or `null` when the row can not be read. */
function rowFacts(
  p: ProjectRef, archive: Pick<FactsArchive, 'readEvents'>, origin: OriginFacts, sessionId: SessionId, seq: number,
): ShellResult<EventFacts | null> {
  const page = archive.readEvents(p, sessionId, { afterSeq: seq - 1, limit: 1 });
  if (!page.ok) return UNREADABLE_ROW.has(page.error.code) ? ok(null) : page;
  const [event] = page.value.events;
  if (event?.seq !== seq) return ok(null);
  const entry = storedEntry(p, archive, origin, sessionId, event);
  if (!entry.ok) return UNREADABLE_ROW.has(entry.error.code) ? ok(null) : entry;
  return ok(entry.value === undefined ? null : factsOf(entry.value));
}

/** True when a session of another agent is among the ids: only then can two sessions be copies. */
const anyOtherAgent = (ids: readonly SessionId[]): boolean => ids.some(isOtherAgent);

/** Claude Code sessions count separately. Other sessions can be copies. */
export function readSessionGroups(
  p: ProjectRef, archive: Pick<FactsArchive, 'copyGroups'>, ids: readonly SessionId[],
): ShellResult<ReadonlyMap<SessionId, SessionId>> | Promise<ShellResult<ReadonlyMap<SessionId, SessionId>>> {
  return anyOtherAgent(ids) ? archive.copyGroups(p, ids) : ok(new Map(ids.map(id => [id, id])));
}

export interface MaintenanceSources {
  /** The contradiction sessions of Claude Code, each as its own source. */
  readonly sessions: ReadonlyMap<SessionId, SourceGroup>;
  /** The sessions whose copy groups the maintenance needs. */
  readonly asked: readonly SessionId[];
}

/**
 * What the weekly maintenance needs to count contradictions. The groups are needed only when a note has two or more
 * contradictions and one is of another agent.
 */
export function maintenanceSources(items: readonly StoredItem[]): MaintenanceSources {
  const sessions = new Map<SessionId, SourceGroup>();
  const asked = new Set<SessionId>();
  for (const item of items) {
    const gone = new Set(item.sources.filter(source => source.gone).map(source => source.sessionId));
    const live = [...new Set(item.contradictionSessions)].filter(id => !gone.has(id));
    for (const id of live) if (!isOtherAgent(id)) sessions.set(id, { claude: true, group: id });
    const judged = (item.state === 'active' || item.state === 'deprecated') && !item.pinned;
    if (judged && live.length >= 2 && anyOtherAgent(live)) for (const id of live) asked.add(id);
  }
  return { sessions, asked: [...asked].slice(0, MAX_ASKED_SESSIONS) };
}

/** The sources with the copy group of each asked session. One that the archive gives no group for does not count. */
export async function readMaintenanceGroups(
  p: ProjectRef, archive: FactsArchive, { sessions, asked }: MaintenanceSources,
): Promise<ShellResult<ReadonlyMap<SessionId, SourceGroup>>> {
  const groups = await archive.copyGroups(p, asked);
  if (!groups.ok) return groups;
  const counted = new Map(sessions);
  for (const id of asked) {
    const group = groups.value.get(id);
    if (group === undefined) counted.delete(id);
    else counted.set(id, { claude: !isOtherAgent(id), group });
  }
  return ok(counted);
}

export interface ReplyFacts {
  /** The live sessions among the sources of the named notes and the cited sessions. */
  readonly sessions: ReadonlyMap<SessionId, SessionFacts>;
  /** The source links of each named note. */
  readonly links: ReadonlyMap<ItemId, readonly SourceLink[]>;
}

/**
 * The live sessions of `ids`, with the origin of each. A session is live when the archive gives its origin and, when a
 * session of another agent is among the ids, its copy group.
 */
async function liveSessions(p: ProjectRef, archive: FactsArchive, ids: readonly SessionId[]): Promise<ShellResult<{
  readonly sessions: ReadonlyMap<SessionId, SessionFacts>;
  readonly origins: ReadonlyMap<SessionId, OriginFacts>;
}>> {
  if (ids.length === 0) return ok({ sessions: new Map(), origins: new Map() });
  const origins = archive.sessionOrigins(p, ids);
  if (!origins.ok) return origins;
  const groups = await readSessionGroups(p, archive, ids);
  if (!groups.ok) return groups;
  const sessions = new Map<SessionId, SessionFacts>();
  for (const [id, origin] of origins.value) {
    const group = groups.value.get(id);
    if (group !== undefined) sessions.set(id, { claude: origin.prompts === null, trust: origin.class, group });
  }
  return ok({ sessions, origins: origins.value });
}

/** The mode and the changes of one reply. */
export interface JudgedReply {
  readonly mode: RunMode;
  readonly deltas: readonly CuratorDelta[];
  readonly waitingWishes?: ReadonlySet<ItemId>;
}

/** What the rules ask of the stored rows of a note: its time, or only its support. */
type RowUse = 'time' | 'support' | 'wish';

/**
 * The use of the rows of each named note. A change of the text of a note and a contradiction ask for its time, and a
 * `reinforce` for its support. A review asks no rule for a fact of a stored row.
 */
function rowUses({ mode, deltas, waitingWishes }: JudgedReply): ReadonlyMap<ItemId, RowUse> {
  const uses = new Map<ItemId, RowUse>();
  if (mode === 'review') return uses;
  for (const delta of deltas) {
    if (delta.kind === 'add' || delta.kind === 'applied') continue;
    if (delta.kind !== 'reinforce') uses.set(delta.itemId, 'time');
    else if (!uses.has(delta.itemId)) uses.set(delta.itemId, waitingWishes?.has(delta.itemId) ? 'wish' : 'support');
  }
  return uses;
}

/** Read class 1 rows for dates and for the typed message of a wish. Class 3 rows do not count. */
const needsRead = (trust: OriginFacts['class'], use: RowUse): boolean => trust === 2 || (trust === 1 && use !== 'support');

/**
 * The facts for the commit of one reply: the sessions of the stored sources of the named notes and the cited ones, and
 * the stored rows that a rule needs. The newest row of each session is read first. Only a row of Claude Code or the
 * first piece of a prompt can say anything, so no other row takes a read.
 */
export async function readReplyFacts(
  p: ProjectRef, archive: FactsArchive, stored: ReadonlyMap<ItemId, readonly StoredLink[]>, cited: readonly SessionId[],
  reply: JudgedReply,
): Promise<ShellResult<ReplyFacts>> {
  const rows = [...stored]
    .flatMap(([itemId, own]) => own.map(row => ({ ...row, itemId })))
    .toSorted((a, b) => a.rank - b.rank);
  const ids = [...new Set([...cited, ...rows.map(row => row.sessionId)])].slice(0, MAX_ASKED_SESSIONS);
  const live = await liveSessions(p, archive, ids);
  if (!live.ok) return live;
  const { sessions, origins } = live.value;
  const read = new Map<string, EventFacts | null>();
  const uses = rowUses(reply);
  for (const { itemId, sessionId, seq } of rows) {
    if (read.size >= MAX_SOURCE_READS) break;
    const use = uses.get(itemId);
    const origin = sessions.has(sessionId) ? origins.get(sessionId) : undefined;
    if (use === undefined || origin === undefined || !needsRead(origin.class, use)) continue;
    if (read.has(citeOf(sessionId, seq))) continue;
    if (origin.prompts !== null && !promptSpans(origin, Number.MAX_SAFE_INTEGER).has(seq)) continue;
    const facts = rowFacts(p, archive, origin, sessionId, seq);
    if (!facts.ok) return facts;
    read.set(citeOf(sessionId, seq), facts.value);
  }
  const links = new Map([...stored].map(([itemId, own]) =>
    [itemId, own.map(({ sessionId, seq }) => ({ sessionId, seq, facts: read.get(citeOf(sessionId, seq)) ?? null }))] as const));
  return ok({ sessions, links });
}

/** Read the evidence of the two notes before the writer takes its lock. */
export function readReplacementAge(
  p: ProjectRef, archive: Pick<FactsArchive, 'readEvents' | 'sessionOrigins'>,
  { candidate, original, links }: ReplacementSources, revision: number,
): ShellResult<ReplacementAge> {
  const ids = [...new Set([...links.values()].flatMap(rows => rows.map(row => row.sessionId)))];
  const origins = archive.sessionOrigins(p, ids);
  if (!origins.ok) return origins;
  const read = new Map<string, EventFacts | null>();
  const oldRows = links.get(original.id) ?? [];
  const newRows = links.get(candidate.id) ?? [];
  const shared = new Set(newRows.map(({ sessionId, seq }) => citeOf(sessionId, seq)));
  const marks = new Map([...origins.value].flatMap(([id, origin]) => {
    if (origin.prompts === null) return [];
    const spans = promptSpans(origin, Number.MAX_SAFE_INTEGER);
    return [[id, new Map(origin.prompts.filter(([seq]) => spans.has(seq)).map(([seq, , mark]) => [seq, mark]))] as const];
  }));
  const sideOf = (rows: readonly StoredLink[]) => ({ rows, strong: new Set<SessionId>(), typed: new Set<SessionId>(),
    support: [] as SourceLink[] });
  const next = sideOf(newRows);
  const previous = sideOf(oldRows);
  const sides = [next, previous];
  const against = new Set(original.contradictionSessions);
  let typedNew = false;
  let unreadStrong = false;
  let unreadTyped = false;
  // Alternate notes. Find the first dated strong and the first dated typed row of each session.
  for (let i = 0; i < Math.max(oldRows.length, newRows.length); i++) {
    for (const side of sides) {
      const row = side.rows[i];
      if (row === undefined) continue;
      const old = side === previous;
      const { sessionId, seq } = row;
      if (old && against.has(sessionId)) continue;
      const origin = origins.value.get(sessionId);
      if (origin === undefined) continue;
      const mark = origin.prompts === null ? 'typed' : marks.get(sessionId)?.get(seq) ?? null;
      const possible = { trust: origin.class, mark };
      const seekTyped = isTyped(possible) && !side.typed.has(sessionId);
      const seekStrong = isStrong(possible) && !side.strong.has(sessionId) && !(old && typedNew);
      if (!seekTyped && !seekStrong) continue;
      const key = citeOf(sessionId, seq);
      if (!read.has(key)) {
        if (read.size >= MAX_SOURCE_READS) {
          if (old && !shared.has(key)) {
            unreadStrong ||= seekStrong;
            unreadTyped ||= seekTyped;
          }
          continue;
        }
        const facts = rowFacts(p, archive, origin, sessionId, seq);
        if (!facts.ok) return facts;
        read.set(key, facts.value);
      }
      const facts = read.get(key);
      if (facts === undefined || facts === null || !isStrong(facts)) continue;
      side.support.push({ sessionId, seq, facts });
      if (!old && isTyped(facts)) typedNew = true;
      if (facts.atMs === null) continue;
      side.strong.add(sessionId);
      if (isTyped(facts)) side.typed.add(sessionId);
    }
  }
  const unreadOld = unreadTyped || (!typedNew && unreadStrong);
  return ok({ revision, older: unreadOld || replacementIsOlder(previous.support, next.support, []) });
}

/** The classes of the sources of a full waiting list. A source with no origin says nothing. */
export function readWaitingTrust(
  p: ProjectRef, archive: Pick<FactsArchive, 'sessionOrigins'>, sessions: readonly SessionId[],
): ShellResult<ReadonlyMap<SessionId, TrustClass>> {
  if (sessions.length > MAX_ASKED_SESSIONS) return curationErr('CURATION_LIMIT');
  if (sessions.length === 0) return ok(new Map());
  const origins = archive.sessionOrigins(p, sessions);
  return origins.ok ? ok(new Map([...origins.value].map(([id, origin]) => [id, origin.class]))) : origins;
}
