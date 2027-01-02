import {
  EVENT_KINDS, err, ok, parseAgentId, parseCommitSha, parseSearchParams, parseSessionId, parseShowParams,
} from '@internal/contract';
import type { ArchiveEvent, EventKind, ProjectRef, Result, SessionId } from '@internal/contract';
import { readEvents, resolveCitation } from '../api.js';
import { openReader } from '../index/db.js';
import type { IndexReader, SqlRow, Statement } from '../index/db.js';
import { checkAccess } from '../access.js';
import { recheckProject } from '../project.js';
import { findHeader, readStartedHeader } from '../store/headers.js';
import { isOtherAgent } from '../store/side-file.js';
import { readTombstones } from '../store/tombstones.js';
import { agentRows, asStored, factsOf } from './agent-rows.js';
import type { RowView } from './agent-rows.js';
import { buildSearch } from './query.js';
import type { SearchQuery, SearchStatement } from './query.js';
import { waitForReader } from './reader-wait.js';
import type { ReaderWaitChoice } from './reader-wait.js';
import { renderDeleted, renderEntries } from './render.js';
import type { RecallEntry } from './render.js';

/** A page of candidate rows, and the most pages that one search reads. Forks and forgotten sessions cost candidates. */
const PAGE_ROWS = 32;
const MAX_PAGES = 16;
/** The most copies of one event that the fork check looks at. */
const MAX_COPIES = 256;
/** The most sessions that a short prefix may name before it counts as ambiguous. */
const MAX_PREFIX_MATCHES = 64;

// The oldest copy of an event is the one in the session with the earliest start (contract 11.3).
const COPIES = `SELECT e.session_id FROM events e JOIN sessions s ON s.session_id = e.session_id
WHERE e.source_uid = ? ORDER BY s.started_at, e.session_id LIMIT ?`;
// Every id that starts with the 8 hex digits sorts between `<prefix>-` and `<prefix>.`.
const PREFIX = 'SELECT session_id FROM sessions WHERE session_id >= ? AND session_id < ? ORDER BY session_id LIMIT ?';

function withReader<T>(p: ProjectRef, use: (reader: IndexReader) => Result<T>): Result<T> {
  const opened = openReader(p);
  if (!opened.ok) return opened;
  let result: Result<T>;
  try {
    result = use(opened.value);
  } catch {
    result = err('INTERNAL');
  }
  const closed = opened.value.close();
  return result.ok && !closed.ok ? closed : result;
}

function deletedSessions(p: ProjectRef): Result<ReadonlySet<string>> {
  const tombstones = readTombstones(p);
  return tombstones.ok ? ok(new Set(tombstones.value.map(tombstone => tombstone.session_id))) : tombstones;
}

function text(row: SqlRow, key: string): string | undefined {
  const value = row[key];
  return typeof value === 'string' ? value : undefined;
}
const eventKind = (value: string | undefined): EventKind | undefined => EVENT_KINDS.find(kind => kind === value);

interface Candidate {
  readonly entry: RecallEntry;
  readonly sessionId: SessionId;
  readonly sourceUid: string;
  /** The start time of the session, as the index holds it. */
  readonly startedAt: string;
}

/** An index row that does not read as an event is dropped, not shown. */
function toCandidate(row: SqlRow): Candidate | undefined {
  const session = parseSessionId(row['session_id']);
  const seq = row['seq'];
  const ts = text(row, 'ts');
  const kind = eventKind(text(row, 'kind'));
  const agent = text(row, 'agent');
  const sourceUid = text(row, 'source_uid');
  const body = text(row, 'text');
  const tool = row['tool'] === null ? null : text(row, 'tool');
  const head = row['head'] === null ? null : text(row, 'head');
  const branch = row['git_branch'] === null ? null : text(row, 'git_branch');
  if (!session.ok || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1 || ts === undefined ||
    kind === undefined || sourceUid === undefined || body === undefined || tool === undefined || branch === undefined) return undefined;
  if (agent === undefined || (agent !== 'main' && !(agent.startsWith('sub:') && parseAgentId(agent.slice(4)).ok))) return undefined;
  if (head === undefined || (head !== null && !parseCommitSha(head).ok)) return undefined;
  return {
    entry: { sessionId: session.value, seq, ts, kind, agent, tool, head, branch, text: body },
    sessionId: session.value, sourceUid, startedAt: text(row, 'started_at') ?? '',
  };
}

type ViewOf = (id: SessionId, startedAt: string) => RowView;

/** How the rows of each session show. The facts of a session of another agent are read one time. */
function sessionViews(p: ProjectRef): ViewOf {
  const views = new Map<SessionId, RowView>();
  return (id, startedAt) => {
    if (!isOtherAgent(id)) return asStored;
    let view = views.get(id);
    if (view === undefined) {
      // The start time gives the path of the header, so no other header is read.
      const header = readStartedHeader(p, id, startedAt);
      view = agentRows(id, header.ok ? factsOf(p, header.value) : undefined);
      views.set(id, view);
    }
    return view;
  };
}

/** The session that holds the oldest copy of an event, among the sessions that were not deleted. */
function oldestCopy(copies: Statement, sourceUid: string, deleted: ReadonlySet<string>): Result<string | undefined> {
  const rows = copies.all(sourceUid, MAX_COPIES);
  if (!rows.ok) return rows;
  return ok(rows.value.map(row => text(row, 'session_id')).find(id => id !== undefined && !deleted.has(id)));
}

interface Filter {
  readonly limit: number;
  readonly kinds: readonly EventKind[] | undefined;
  readonly deleted: ReadonlySet<string>;
  readonly viewOf: ViewOf;
}

/** True if the asked kinds hold the kind that a row shows. A prompt counts as `user`, however it is stored. */
const asked = (kinds: Filter['kinds'], kind: RecallEntry['kind']): boolean =>
  kinds === undefined || kinds.length === 0 || kinds.includes(kind === 'prompt' ? 'user' : kind);

/** A hit and its place in the order of the search: the rank, then the event id. */
interface Hit {
  readonly entry: RecallEntry;
  readonly rank: number;
  readonly id: number;
}

const byOrder = (a: Hit, b: Hit): number => a.rank - b.rank || a.id - b.id;

/** The first hits of one statement, in its order, from pages of its own. */
function hitsOf(
  reader: IndexReader, statement: SearchStatement, copies: Statement, { limit, kinds, deleted, viewOf }: Filter,
): Result<Hit[]> {
  const page = reader.db.prepare(statement.sql);
  if (!page.ok) return page;
  const hits: Hit[] = [];
  for (let n = 0; n < MAX_PAGES && hits.length < limit; n += 1) {
    const rows = page.value.all(...statement.params, PAGE_ROWS, n * PAGE_ROWS);
    if (!rows.ok) return rows;
    for (const row of rows.value) {
      const candidate = toCandidate(row);
      if (candidate === undefined || deleted.has(candidate.sessionId)) continue;
      const oldest = oldestCopy(copies, candidate.sourceUid, deleted);
      if (!oldest.ok) return oldest;
      if (oldest.value !== candidate.sessionId) continue;
      const shown = viewOf(candidate.sessionId, candidate.startedAt)(candidate.entry);
      if (shown.replaced || !asked(kinds, shown.entry.kind)) continue;
      hits.push({ entry: shown.entry, rank: Number(row['rank']), id: Number(row['id']) });
      if (hits.length === limit) break;
    }
    if (rows.value.length < PAGE_ROWS) break;
  }
  return ok(hits);
}

/** The hits of each statement of the query, merged by their order and cut at the limit. */
function collect(reader: IndexReader, query: SearchQuery, filter: Filter): Result<RecallEntry[]> {
  const copies = reader.db.prepare(COPIES);
  if (!copies.ok) return copies;
  const hits: Hit[] = [];
  for (const statement of query.prompts === undefined ? [query] : [query, query.prompts]) {
    const found = hitsOf(reader, statement, copies.value, filter);
    if (!found.ok) return found;
    hits.push(...found.value);
  }
  return ok(hits.sort(byOrder).slice(0, filter.limit).map(hit => hit.entry));
}

/**
 * The hits of a search. The tombstones come from the record for each query, because the reader may sit on an index
 * generation that still holds the rows of a forgotten session. They are read again after the query, so a session that
 * was forgotten during it does not show.
 */
function readable(p: ProjectRef): Result<void> {
  const project = recheckProject(p);
  return project.ok ? checkAccess(p.storeDir) : project;
}

function findHits(p: ProjectRef, input: unknown): Result<{ readonly entries: RecallEntry[]; readonly terms: readonly string[] }> {
  const params = parseSearchParams(input);
  if (!params.ok) return params;
  const project = readable(p);
  if (!project.ok) return project;
  const deleted = deletedSessions(p);
  if (!deleted.ok) return deleted;
  const query = buildSearch(params.value);
  // One read transaction keeps the pages of the search on one snapshot of the index.
  const filter = { limit: params.value.limit, kinds: params.value.kinds, deleted: deleted.value, viewOf: sessionViews(p) };
  const found = withReader(p, reader => reader.db.transaction('read', () => collect(reader, query, filter)));
  if (!found.ok) return found;
  const latest = deletedSessions(p);
  if (!latest.ok) return latest;
  return ok({ entries: found.value.filter(entry => !latest.value.has(entry.sessionId)), terms: query.terms });
}

/** Search the index (contract 11). The result is the text of the fixed output form. */
export function search(p: ProjectRef, input: unknown, waiting = 0): Result<string> {
  const found = findHits(p, input);
  return found.ok ? ok(renderEntries(found.value.entries, found.value.terms, { waiting })) : found;
}

/**
 * `search` for a caller that can wait. When a reader of other agents has work, it gets a short time first, and the
 * result says how many sessions still wait. A wrong input or project never waits.
 */
export async function searchAfterWait(p: ProjectRef, input: unknown, choice: ReaderWaitChoice = {}): Promise<Result<string>> {
  const params = parseSearchParams(input);
  if (!params.ok) return params;
  const project = recheckProject(p);
  if (!project.ok) return project;
  return search(p, input, await waitForReader(p, choice));
}

/** A short prefix names a session through the index only. An ambiguous prefix is an error, never a guess. */
function resolvePrefix(p: ProjectRef, prefix: string): Result<SessionId> {
  const deleted = deletedSessions(p);
  if (!deleted.ok) return deleted;
  const rows = withReader(p, reader => {
    const statement = reader.db.prepare(PREFIX);
    return statement.ok ? statement.value.all(`${prefix}-`, `${prefix}.`, MAX_PREFIX_MATCHES + 1) : statement;
  });
  if (!rows.ok) return rows;
  if (rows.value.length > MAX_PREFIX_MATCHES) return err('AMBIGUOUS_PREFIX');
  const live = rows.value.flatMap(row => {
    const id = parseSessionId(row['session_id']);
    return id.ok && !deleted.value.has(id.value) ? [id.value] : [];
  });
  if (live.length > 1) return err('AMBIGUOUS_PREFIX');
  const [found] = live;
  return found === undefined ? err('NOT_FOUND') : ok(found);
}

function neighbours(p: ProjectRef, id: SessionId, seq: number, context: number): Result<ArchiveEvent[]> {
  const before = Math.floor(context / 2);
  const after = context - before;
  const page = readEvents(p, id, { afterSeq: Math.max(0, seq - before - 1), limit: before + after + 1 });
  return page.ok ? ok(page.value.events.filter(event => event.seq <= seq + after)) : page;
}

/**
 * Show one event of the record and, with `context`, its neighbours by seq (half before, half after). A full session
 * id reads the record only. A short prefix is resolved through the index first.
 */
export function show(p: ProjectRef, input: unknown): Result<string> {
  const params = parseShowParams(input);
  if (!params.ok) return params;
  const project = readable(p);
  if (!project.ok) return project;
  const [name = '', digits = ''] = params.value.citation.split('#');
  const seq = Number(digits);
  const full = parseSessionId(name);
  const resolved = full.ok ? full : resolvePrefix(p, name);
  if (!resolved.ok) return resolved;
  const id = resolved.value;
  const target = resolveCitation(p, `${id}#${seq}`);
  if (!target.ok) return target;
  if ('deleted' in target.value) return ok(renderDeleted());
  const header = findHeader(p, id);
  if (!header.ok) return header;
  const context = params.value.context ?? 0;
  const events = context === 0 ? ok([target.value]) : neighbours(p, id, seq, context);
  if (!events.ok) return events;
  const side = isOtherAgent(id) ? factsOf(p, header.value) : undefined;
  const view = isOtherAgent(id) ? agentRows(id, side) : asStored;
  const entries = events.value.map(({ seq: at, ts, kind, agent, tool, head, text: body }) =>
    view({ sessionId: id, seq: at, ts, kind, agent, tool, head, branch: header.value.git_branch, text: body }).entry);
  return ok(renderEntries(entries, [], side === undefined ? {} : { native: { agent: side.agent, id: side.native_id } }));
}
