import { err, ok, parseSessionId } from '@internal/contract';
import type {
  ArchiveEvent, ProjectRef, Result, SessionHeader, SessionId, SideFile, Tombstone,
} from '@internal/contract';
import { inspectPrivate } from '../fsx.js';
import { storePath } from '../guards.js';
import { recheckProject } from '../project.js';
import { storedNativeId } from '../store/agent-file.js';
import { scanAllHeaders } from '../store/headers.js';
import { readHeld } from '../store/held.js';
import { scanEventsFile } from '../store/jsonl.js';
import { pathsForHeader } from '../store/paths.js';
import { fullSideLists, isMessage, isOtherAgent, sideOf, within } from '../store/side-file.js';
import { readState } from '../store/state.js';
import { readTombstones } from '../store/tombstones.js';
import { promptDigest } from './identity.js';
import { askedHeaders, askedSessions, classOf } from './origin.js';
import { childrenOf, countBelow, deepestFirst, withBelow } from './subagents.js';
import type { Parents } from './subagents.js';

export { isOtherAgent, sideOf };

/**
 * Copies of sessions across agents. A certain copy has an import mark, a parent link or the same native id. Text alone
 * never makes one: two equal messages in a row only make a likely copy. A session from `archive add` joins neither.
 * A forget also takes the subagent sessions below each session that it deletes.
 */

/** What a forget of the named ids has to do, or the sessions that one native id fits. */
export type ForgetSelection =
  | {
    readonly kind: 'plan';
    /**
     * Each named session, each certain copy whose turns are all imported, and the sessions below them, in the order of
     * the delete: a session comes after all sessions below it.
     */
    readonly sessions: readonly SessionId[];
    /** The sessions in `sessions` that are below another one of them, and that the names do not give. */
    readonly subagents: readonly SessionId[];
    /**
     * The highest subagent sessions that stay below a deleted one, because of a limit, each with the count of the
     * sessions below it. A repeat of a forget also gives those below each forgotten session.
     */
    readonly left: readonly { readonly sessionId: SessionId; readonly below: number }[];
    /** The stored parents of deleted subagent sessions that stay. */
    readonly parents: readonly SessionId[];
    /** Sessions of other agents that stay and have no readable side file, so their parent is not known. */
    readonly unplaced: readonly SessionId[];
    /** Certain copies that hold turns of their own. */
    readonly kept: readonly SessionId[];
    readonly likely: readonly SessionId[];
    /** Newer sessions with imported text, which can hold the old chat in one message. */
    readonly possible: readonly SessionId[];
    /** The agent of each session in `sessions` that has a record, or empty for an agent that is not known. */
    readonly agents: readonly string[];
  }
  | { readonly kind: 'ambiguous'; readonly fits: readonly SessionId[] };

interface Session {
  readonly id: SessionId;
  readonly header: SessionHeader;
  /** A session of Claude Code has none. Another one can have lost its own. */
  readonly side: SideFile | undefined;
}

/** True if an event is the next piece of the prompt that `last` is a piece of. */
export const isNextPiece = (last: ArchiveEvent, event: ArchiveEvent): boolean =>
  event.seq === last.seq + 1 && event.kind === 'system' && event.tool_use_id === null && event.agent === last.agent &&
  event.ts === last.ts;

/** For each prompt that is stored in pieces, the count of its pieces, by the seq of the first one. */
export const pieceSizes = (side: SideFile | undefined): ReadonlyMap<number, number> =>
  new Map((side?.prompts ?? []).flatMap(([first, size]) => (size > 1 ? [[first, size] as const] : [])));

/**
 * The digest of each message of a person, in order, until `visit` returns false. The stored pieces of one prompt are
 * joined first. With no side file, only the `user` events are known to be messages of a person. An imported message
 * counts also with the mark `no`.
 */
function walkDigests(p: ProjectRef, session: Session, key: Buffer, visit: (digest: string) => boolean): Result<void> {
  const paths = pathsForHeader(session.header);
  if (!paths.ok) return paths;
  const { side } = session;
  const prompts = side === undefined ? undefined : new Map(side.prompts.map(([first, pieces, mark]) => [first, { pieces, mark }]));
  const emit = (text: string): boolean => {
    const digest = promptDigest(key, text);
    return digest === undefined || visit(digest);
  };
  let open: { left: number; text: string } | undefined;
  const scanned = scanEventsFile(p, paths.value.events, event => {
    if (side === undefined || prompts === undefined) {
      return ok(event.kind !== 'user' || event.agent !== 'main' || emit(event.text));
    }
    const prompt = prompts.get(event.seq);
    if (prompt !== undefined && isMessage(prompt.mark, within(side.imported, event.seq))) {
      open = { left: prompt.pieces, text: '' };
    }
    if (open === undefined) return ok(true);
    open.text += event.text;
    open.left -= 1;
    if (open.left > 0) return ok(true);
    const { text } = open;
    open = undefined;
    return ok(emit(text));
  });
  return scanned.ok || scanned.error.code === 'NOT_FOUND' ? ok(undefined) : scanned;
}

const agentOf = ({ id, side }: Pick<Session, 'id' | 'side'>): string =>
  (isOtherAgent(id) ? side?.agent ?? '' : 'claude-code');

/** The agent of each session, without repeats: `claude-code`, a source key, an added name, or empty if not known. */
export function agentsOf(p: ProjectRef, headers: readonly SessionHeader[]): readonly string[] {
  return [...new Set(headers.map(header => agentOf({ id: header.session_id, side: sideOf(p, header) })))];
}

export interface FirstDigests {
  readonly held: readonly { readonly sessionId: SessionId; readonly digests: readonly string[] }[];
  /**
   * The sessions of another agent that give no digest and whose side file can not be read, so the messages of a person
   * in them are not known.
   */
  readonly unrecognized: readonly SessionId[];
}

/**
 * The first `max` digests of each session that has a record, for `held.jsonl`. A session that can not be read gives
 * the digests up to that point, so that damaged text can still be forgotten.
 */
export function firstDigests(p: ProjectRef, ids: readonly SessionId[], max: number): FirstDigests {
  const headers = scanAllHeaders(p);
  const state = readState(p);
  if (!headers.ok || !state.ok) return { held: [], unrecognized: [] };
  const key = Buffer.from(state.value.hmac_key, 'hex');
  const wanted = new Set(ids);
  const held: FirstDigests['held'][number][] = [];
  const unrecognized: SessionId[] = [];
  for (const header of headers.value.filter(one => wanted.has(one.session_id))) {
    const digests: string[] = [];
    const session = { id: header.session_id, header, side: sideOf(p, header) };
    walkDigests(p, session, key, digest => digests.push(digest) < max);
    if (digests.length > 0) held.push({ sessionId: session.id, digests });
    else if (isOtherAgent(session.id) && session.side === undefined) unrecognized.push(session.id);
  }
  return { held, unrecognized };
}

/** True if two digests in a row are both digests of one forgotten session. */
export function holdsForgotten(forgotten: readonly (readonly string[])[], digests: readonly string[]): boolean {
  return forgotten.some(line => digests.some((first, i) => {
    const second = digests[i + 1];
    if (second === undefined || !line.includes(first)) return false;
    return second === first ? line.indexOf(first) !== line.lastIndexOf(first) : line.includes(second);
  }));
}

const addOnly = (session: Session): boolean => session.side?.way === 'add';

/** The links of a session to others. Each link joins the sessions that share it. */
function linksOf(session: Session, key: Buffer): readonly string[] {
  if (addOnly(session)) return [];
  const { id, header, side } = session;
  const native = isOtherAgent(id) ? side?.native_id : id;
  return [
    `id:${id}`,
    // A subagent that started as a fork of its parent is not a copy of it: else its siblings would join by the parent.
    ...[side?.copy_of, header.forked_from].flatMap(original =>
      (original === null || original === undefined || original === side?.parent ? [] : [`id:${original}`])),
    // A plain native id and its stored hash are one link.
    ...(native === undefined ? [] : [`native:${native.startsWith('h:') ? native : storedNativeId(key, native, false)}`]),
  ];
}

/** The named ids and each session that links join to them. Each link is walked once, so a circle ends the walk. */
function familyOf(sessions: ReadonlyMap<SessionId, Session>, named: ReadonlySet<SessionId>, key: Buffer): readonly Session[] {
  const linked = new Map<string, Session[]>();
  for (const session of sessions.values()) {
    for (const link of linksOf(session, key)) linked.set(link, [...(linked.get(link) ?? []), session]);
  }
  const queue = [...named].flatMap(id => {
    const session = sessions.get(id);
    return session === undefined ? [`id:${id}`] : linksOf(session, key);
  });
  const seen = new Set(queue);
  const family = new Map<SessionId, Session>();
  // The queue holds each link once, so it has at most as many entries as there are links.
  for (let at = 0; at < queue.length; at += 1) {
    for (const session of linked.get(queue[at] as string) ?? []) {
      if (named.has(session.id) || family.has(session.id)) continue;
      family.set(session.id, session);
      for (const link of linksOf(session, key)) {
        if (!seen.has(link)) queue.push(link);
        seen.add(link);
      }
    }
  }
  return [...family.values()];
}

/**
 * True if the session holds imported turns and no turn of its own. A message of a person, an answer, a summary and a
 * tool row that is not imported is its own. A session that can not be read, or whose list of imported turns or prompts
 * is full, counts as one with its own turns.
 */
function onlyImported(p: ProjectRef, session: Session): boolean {
  const { side } = session;
  const paths = pathsForHeader(session.header);
  if (side === undefined || side.imported.length === 0 || !paths.ok) return false;
  if (fullSideLists(side).some(list => list === 'imported' || list === 'prompts')) return false;
  const messages = new Set(side.prompts.filter(([, , mark]) => mark !== 'no')
    .flatMap(([first, pieces]) => Array.from({ length: pieces }, (_, i) => first + i)));
  let own = false;
  const scanned = scanEventsFile(p, paths.value.events, event => {
    own = !within(side.imported, event.seq) && (event.kind !== 'system' || messages.has(event.seq));
    return ok(!own);
  });
  return scanned.ok && !own;
}

/**
 * Each two messages of a person in a row, in order, until `visit` returns false. A session that can not be read gives
 * the pairs up to that point, and the error.
 */
function walkPairs(p: ProjectRef, session: Session, key: Buffer, visit: (pair: string) => boolean): Result<void> {
  let previous: string | undefined;
  return walkDigests(p, session, key, digest => {
    const goOn = previous === undefined || visit(`${previous} ${digest}`);
    previous = digest;
    return goOn;
  });
}

/** The other sessions that hold two messages in a row of one of the deleted sessions. */
function likelyCopies(
  p: ProjectRef, deleted: readonly Session[], others: readonly Session[], key: Buffer,
): readonly Session[] {
  const pairs = new Set<string>();
  for (const session of deleted.filter(one => !addOnly(one))) {
    walkPairs(p, session, key, pair => {
      pairs.add(pair);
      return true;
    });
  }
  if (pairs.size === 0) return [];
  return others.filter(session => {
    let found = false;
    if (!addOnly(session)) {
      walkPairs(p, session, key, pair => {
        found = pairs.has(pair);
        return !found;
      });
    }
    return found;
  });
}

// A native id can be given as the agent wrote it, or as the store holds it.
function fitting(sessions: ReadonlyMap<SessionId, Session>, name: string, key: Buffer): readonly SessionId[] {
  const forms = new Set([name, storedNativeId(key, name, false)]);
  return [...sessions.values()].filter(session => session.side !== undefined && forms.has(session.side.native_id))
    .map(session => session.id);
}

interface Store {
  readonly p: ProjectRef;
  readonly sessions: ReadonlyMap<SessionId, Session>;
  readonly tombstones: readonly Tombstone[];
  readonly parents: Parents;
}

const parentsOf = (sessions: ReadonlyMap<SessionId, Session>): Parents => new Map([...sessions.values()]
  .flatMap(({ id, side }) => (side === undefined || side.parent === null ? [] : [[id, side.parent] as const])));

/**
 * The subagent sessions and other sessions that can hold text of the forget and are not deleted. A session with a
 * tombstone is deleted already.
 */
function staying(
  { p, sessions, tombstones, parents }: Store, named: ReadonlySet<SessionId>, ids: readonly SessionId[],
): Pick<Extract<ForgetSelection, { kind: 'plan' }>, 'left' | 'parents' | 'unplaced'> {
  const doomed = new Set(ids);
  const dead = new Set(tombstones.map(tombstone => tombstone.session_id));
  const stays = (id: SessionId): boolean => !doomed.has(id) && !dead.has(id);
  // A repeat of a forget can not reach below a session that has no record now. A subagent session that was let in
  // stays by the choice of the person.
  const repeat = [...named].some(id => dead.has(id));
  const forgotten = new Set(repeat
    ? tombstones.filter(tombstone => tombstone.reason === 'forget').map(tombstone => tombstone.session_id)
    : []);
  const held = repeat ? readHeld(p) : undefined;
  const letIn: ReadonlySet<string> = held?.ok === true ? held.value.letIn : new Set();
  const children = childrenOf(parents);
  const left = [...sessions.keys()].filter(id => {
    const parent = parents.get(id);
    if (parent === undefined || !stays(id)) return false;
    return doomed.has(parent) || (forgotten.has(parent) && !letIn.has(id));
  });
  const stored = ids.flatMap(id => parents.get(id) ?? []).filter(id => sessions.has(id) && stays(id));
  const unplaced = ids.some(isOtherAgent)
    ? [...sessions.values()].filter(({ id, side }) => isOtherAgent(id) && side === undefined && stays(id))
    : [];
  return {
    left: left.map(sessionId => ({ sessionId, below: countBelow(children, sessionId, stays) })),
    parents: [...new Set(stored)],
    unplaced: unplaced.map(session => session.id),
  };
}

function planOf(store: Store, named: ReadonlySet<SessionId>, key: Buffer, maxSessions: number): ForgetSelection {
  const { p, sessions, parents } = store;
  const family = familyOf(sessions, named, key);
  const imported = family.filter(session => onlyImported(p, session));
  // A named session and a certain copy take all sessions below them.
  const roots = [...named, ...imported.map(session => session.id)];
  const ids = deepestFirst(parents, withBelow(childrenOf(parents), roots, maxSessions));
  const doomed = new Set(ids);
  const deleted = ids.flatMap(id => sessions.get(id) ?? []);
  const kept = family.filter(session => !doomed.has(session.id));
  const rest = [...sessions.values()].filter(session => !doomed.has(session.id) && !kept.includes(session));
  const likely = likelyCopies(p, deleted, rest, key);
  const oldest = Math.min(...deleted.map(session => Date.parse(session.header.started_at)));
  const possible = rest.filter(session => !likely.includes(session) && (session.side?.imported.length ?? 0) > 0
    && Date.parse(session.header.started_at) > oldest);
  const idsOf = (list: readonly Session[]): readonly SessionId[] => list.map(session => session.id);
  const subagents = ids.filter(id => {
    const parent = parents.get(id);
    return !named.has(id) && parent !== undefined && doomed.has(parent);
  });
  return {
    kind: 'plan', sessions: ids, subagents, kept: idsOf(kept), likely: idsOf(likely), possible: idsOf(possible),
    agents: [...new Set(deleted.map(agentOf))], ...staying(store, named, ids),
  };
}

/**
 * Turn the named ids into the sessions of a forget. A name is a full session id, or the native id of one session. A
 * full session id of a session or of a tombstone is taken as it is, and so is a session id that fits nothing. With no
 * session of another agent, only session ids are names, and no copy and no subagent is looked for. The subagents do
 * not bring the sessions of the plan above `maxSessions`.
 */
export function selectForget(p: ProjectRef, names: readonly string[], maxSessions: number): Result<ForgetSelection> {
  const headers = scanAllHeaders(p);
  if (!headers.ok) return headers;
  if (!headers.value.some(header => isOtherAgent(header.session_id))) {
    const ids = new Set<SessionId>();
    for (const name of names) {
      const id = parseSessionId(name);
      if (!id.ok) return id;
      ids.add(id.value);
    }
    return ok({
      kind: 'plan', sessions: [...ids], subagents: [], kept: [], likely: [], possible: [], agents: [], left: [],
      parents: [], unplaced: [],
    });
  }
  const state = readState(p);
  if (!state.ok) return state;
  const tombstones = readTombstones(p);
  if (!tombstones.ok) return tombstones;
  const key = Buffer.from(state.value.hmac_key, 'hex');
  // The scan gives the order of the file system. A plan has one order on each machine, also when a limit cuts it.
  const ordered = headers.value.toSorted((a, b) => (a.session_id < b.session_id ? -1 : 1));
  const sessions = new Map(ordered.map(header =>
    [header.session_id, { id: header.session_id, header, side: sideOf(p, header) }] as const));
  const ours = new Set<string>([...sessions.keys(), ...tombstones.value.map(tombstone => tombstone.session_id)]);
  const named = new Set<SessionId>();
  for (const name of names) {
    const id = parseSessionId(name);
    if (id.ok && ours.has(id.value)) {
      named.add(id.value);
      continue;
    }
    const fits = fitting(sessions, name, key);
    if (fits.length > 1) return ok({ kind: 'ambiguous', fits });
    const found = fits[0] ?? (id.ok ? id.value : undefined);
    if (found === undefined) return err('BAD_INPUT');
    named.add(found);
  }
  const store: Store = { p, sessions, tombstones: tombstones.value, parents: parentsOf(sessions) };
  return ok(planOf(store, named, key, maxSessions));
}

// `walkDigests` reads a missing events file as a session with no message.
function lostEvents(p: ProjectRef, header: SessionHeader): boolean {
  if (header.event_count === 0) return false;
  const paths = pathsForHeader(header);
  if (!paths.ok) return true;
  const file = inspectPrivate(storePath(p, paths.value.events), 'file');
  return !file.ok || file.value === undefined;
}

interface Shared {
  readonly keys: ReadonlySet<string>;
  /** False if the events can not be read to the end. */
  readonly whole: boolean;
}

/** The links of a session and each two of its messages in a row, from one read of its events. */
function sharedBy(p: ProjectRef, session: Session, key: Buffer): Shared {
  const keys = new Set(linksOf(session, key));
  const read = walkPairs(p, session, key, pair => {
    keys.add(pair);
    return true;
  });
  return { keys, whole: read.ok && !lostEvents(p, session.header) };
}

/**
 * The counted sessions, each with the lowest counted id of its group. The sessions that share a key are one group, if
 * one of them is of another agent. A session that is not counted still joins those that share its keys.
 */
function groupsOf(
  counted: readonly SessionId[], sharers: Iterable<readonly SessionId[]>,
): ReadonlyMap<SessionId, SessionId> {
  const above = new Map<SessionId, SessionId>();
  const rootOf = (id: SessionId): SessionId => {
    let root = id;
    // Each step goes up a tree with no circle, because only a root gets an entry, so the walk ends.
    for (let up = above.get(root); up !== undefined; up = above.get(root)) root = up;
    if (root !== id) above.set(id, root);
    return root;
  };
  for (const ids of sharers) {
    if (!ids.some(isOtherAgent)) continue;
    for (let at = 1; at < ids.length; at += 1) {
      const first = rootOf(ids[0] as SessionId);
      const next = rootOf(ids[at] as SessionId);
      if (first !== next) above.set(next, first);
    }
  }
  const lowest = new Map<SessionId, SessionId>();
  return new Map(counted.toSorted().map(id => {
    const root = rootOf(id);
    const first = lowest.get(root) ?? id;
    lowest.set(root, first);
    return [id, first] as const;
  }));
}

/**
 * Which of 1 to 1,000 sessions count as one source: each with the lowest session id of its group among them. A session
 * with no published header or with a tombstone, one of class 3 and one whose events can not be read to the end are not
 * in the map. With no session of another agent among the ids, each id is its own group and the store is not read.
 */
export function copyGroups(p: ProjectRef, input: unknown): Result<ReadonlyMap<SessionId, SessionId>> {
  const ids = askedSessions(input);
  if (!ids.ok) return ids;
  if (![...ids.value].some(isOtherAgent)) {
    const project = recheckProject(p);
    return project.ok ? ok(new Map([...ids.value].map(id => [id, id]))) : project;
  }
  const headers = askedHeaders(p, ids.value);
  if (!headers.ok) return headers;
  const state = readState(p);
  if (!state.ok) return state;
  const key = Buffer.from(state.value.hmac_key, 'hex');
  const counted: SessionId[] = [];
  const sharers = new Map<string, SessionId[]>();
  for (const header of headers.value) {
    const session = { id: header.session_id, header, side: sideOf(p, header) };
    // A session from `add` is never compared, and one of an agent that is not known can not be.
    if (addOnly(session) || (isOtherAgent(session.id) && session.side === undefined)) continue;
    const { keys, whole } = sharedBy(p, session, key);
    for (const shared of keys) {
      const list = sharers.get(shared);
      if (list === undefined) sharers.set(shared, [session.id]);
      else list.push(session.id);
    }
    if (whole && (session.side === undefined || classOf(session.side) !== 3)) counted.push(session.id);
  }
  return ok(groupsOf(counted, sharers.values()));
}
