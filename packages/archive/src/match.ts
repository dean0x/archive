import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { PROMPT_PIECES_MAX, err, ok } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, Result, SessionHeader, SessionId, SideFile } from '@internal/contract';
import { agentsOf, isNextPiece, isOtherAgent, pieceSizes, sideOf } from './agents/copies.js';
import { recheckProject } from './project.js';
import { scanAllHeaders } from './store/headers.js';
import { scanEventsFrom } from './store/jsonl.js';
import { pathsForHeader } from './store/paths.js';

/** The longest regex source and the longest run that a caller can ask for. */
export const MAX_MATCH_SOURCE_CHARS = 1_024;
export const MAX_MATCH_MS = 300_000;
const PAGE_EVENTS = 500;
const PAGE_CHARS = 1024 * 1024;
const MAX_PAGES = 100_000;
const WORKER_LIMITS = Object.freeze({ maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 });

// Under Vitest this module runs from its `.ts` source and Node strips the types of the worker file. After the build both
// files are `.js`, side by side in the same folder.
const WORKER_FILE = import.meta.url.endsWith('.ts') ? './match-worker.ts' : './match-worker.js';
const DEFAULT_WORKER = new URL(WORKER_FILE, import.meta.url);

export interface MatchReport {
  /** The sessions with at least one matching event, in id order. Ids only: never the matched text. */
  readonly sessions: readonly SessionId[];
  /** False if some text was not scanned: the deadline passed, a thread failed or a file could not be read. */
  readonly complete: boolean;
  /** The agent of each listed session, or empty if not known. Only if a listed session is of another agent. */
  readonly agents?: readonly string[];
}

export interface MatchOptions {
  /** A test seam: the regex thread file. The default sits next to this module. */
  readonly workerUrl?: URL;
}

interface Request {
  readonly source: string;
  readonly flags: string;
  readonly budgetMs: number;
}

/** Parse the regex and the time budget at the boundary. A global or sticky flag would make `test` depend on its history. */
function parseRequest(regex: unknown, budgetMs: unknown): Result<Request> {
  try {
    if (!(regex instanceof RegExp) || regex.source.length > MAX_MATCH_SOURCE_CHARS) return err('BAD_INPUT');
    if (typeof budgetMs !== 'number' || !Number.isFinite(budgetMs) || budgetMs <= 0) return err('BAD_INPUT');
    const flags = [...regex.flags].filter(flag => flag !== 'g' && flag !== 'y').join('');
    return ok({ source: regex.source, flags, budgetMs: Math.min(budgetMs, MAX_MATCH_MS) });
  } catch {
    return err('BAD_INPUT');
  }
}

interface Pending {
  readonly id: number;
  readonly timer: NodeJS.Timeout;
  readonly resolve: (result: Result<boolean>) => void;
}

/** A regex thread that takes one batch of texts at a time. A failed batch ends the thread: nothing is retried. */
interface Matcher {
  /** True if the regex matches any text. Fails when the thread answers badly, stops, or misses the wait. */
  test(texts: readonly string[], waitMs: number): Promise<Result<boolean>>;
  close(): void;
}

function readReply(reply: unknown, id: number | undefined): Result<boolean> {
  if (typeof reply !== 'object' || reply === null) return err('IO_ERROR');
  const { id: replied, hit } = reply as Record<string, unknown>;
  return replied === id && typeof hit === 'boolean' ? ok(hit) : err('IO_ERROR');
}

function startMatcher(url: URL, request: Request): Result<Matcher> {
  let worker: Worker;
  try {
    worker = new Worker(url, {
      workerData: { source: request.source, flags: request.flags },
      env: {},
      stdout: true,
      stderr: true,
      resourceLimits: WORKER_LIMITS,
    });
  } catch {
    return err('IO_ERROR');
  }
  // Discard all thread output, so that text never reaches the output of the caller.
  worker.stdout.resume();
  worker.stderr.resume();
  worker.unref();
  let pending: Pending | undefined;
  let nextId = 0;
  let dead = false;

  function settle(result: Result<boolean>): void {
    const job = pending;
    pending = undefined;
    if (job === undefined) return;
    clearTimeout(job.timer);
    job.resolve(result);
  }

  function fail(): void {
    dead = true;
    settle(err('IO_ERROR'));
  }

  worker.on('message', (reply: unknown) => settle(readReply(reply, pending?.id)));
  worker.on('messageerror', fail);
  worker.on('error', fail);
  worker.on('exit', fail);

  return ok({
    test(texts, waitMs) {
      const wait = Math.floor(waitMs);
      if (dead || !(wait >= 1) || pending !== undefined) return Promise.resolve(err('IO_ERROR'));
      return new Promise(resolve => {
        const id = nextId;
        nextId += 1;
        pending = { id, resolve, timer: setTimeout(() => settle(err('IO_ERROR')), wait) };
        try {
          worker.postMessage({ id, texts });
        } catch {
          settle(err('IO_ERROR'));
        }
      });
    },
    close() {
      settle(err('IO_ERROR'));
      void worker.terminate();
    },
  });
}

interface Page {
  readonly texts: readonly string[];
  /** The byte offset after the last event, and the count of events in the page. */
  readonly end: number;
  readonly events: number;
  /** False when the file has no more events after this page. */
  readonly more: boolean;
}

/** The joined text of the pieces of a prompt that ends at this event, or nothing. It takes each event in order. */
type Joiner = (event: ArchiveEvent) => string | undefined;

/**
 * A joiner for one session of another agent, whose long prompts are stored in pieces. With a side file, it joins the
 * pieces of each prompt that the file lists. With a lost one, it joins adjacent events that can be pieces, the last
 * `PROMPT_PIECES_MAX` at most. It keeps the pieces across pages, so the end of a page parts no prompt.
 */
function promptJoiner(side: SideFile | undefined): Joiner {
  const sizes = side === undefined ? undefined : pieceSizes(side);
  let held: readonly ArchiveEvent[] = [];
  let size = 0;
  return event => {
    const last = held.at(-1);
    if (last !== undefined && isNextPiece(last, event) && (sizes === undefined || held.length < size)) {
      held = [...held, event].slice(-PROMPT_PIECES_MAX);
      return held.map(piece => piece.text).join('');
    }
    const declared = sizes === undefined ? PROMPT_PIECES_MAX : sizes.get(event.seq);
    held = event.kind === 'system' && declared !== undefined ? [event] : [];
    size = declared ?? 0;
    return undefined;
  };
}

/** The texts of the next events of a file, up to a bounded size, and each joined prompt that ends among them. */
function readPage(
  p: ProjectRef, path: string, from: { readonly offset: number; readonly seq: number }, join: Joiner,
): Result<Page> {
  const texts: string[] = [];
  let end = from.offset;
  let events = 0;
  let chars = 0;
  let more = false;
  const scanned = scanEventsFrom(p, path, from, (event: ArchiveEvent, after: number) => {
    texts.push(event.text);
    const joined = join(event);
    if (joined !== undefined) texts.push(joined);
    chars += event.text.length;
    events += 1;
    end = after;
    more = events >= PAGE_EVENTS || chars >= PAGE_CHARS;
    return ok(!more);
  });
  return scanned.ok ? ok({ texts, end, events, more }) : scanned;
}

/** `hit`: a match. `clean`: no match in the whole file. `unread`: the file failed, the run goes on. `stopped`: the run ends. */
type Verdict = 'hit' | 'clean' | 'unread' | 'stopped';

async function scanSession(p: ProjectRef, header: SessionHeader, matcher: Matcher, endsAt: number): Promise<Verdict> {
  const paths = pathsForHeader(header);
  if (!paths.ok) return 'unread';
  // A session of Claude Code stores each prompt whole, so it has nothing to join.
  const join = isOtherAgent(header.session_id) ? promptJoiner(sideOf(p, header)) : () => undefined;
  let from = { offset: 0, seq: 1 };
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const read = readPage(p, paths.value.events, from, join);
    if (!read.ok) return read.error.code === 'NOT_FOUND' ? 'clean' : 'unread';
    if (read.value.texts.length > 0) {
      const tested = await matcher.test(read.value.texts, endsAt - performance.now());
      if (!tested.ok) return 'stopped';
      if (tested.value) return 'hit';
    }
    if (!read.value.more) return 'clean';
    from = { offset: read.value.end, seq: from.seq + read.value.events };
  }
  return 'unread';
}

/**
 * List the sessions whose stored events still match a regex (contract 7.5). The text of every event is tested, also
 * of a session that is not published or that has a tombstone and leftover files. The joined pieces of a prompt are
 * tested too, so `^` and `$` hold at the ends of each event and of a joined text. The regex runs in a thread that the
 * run ends at the deadline, so a regex that never returns costs the budget and nothing more. A deadline that passes,
 * a thread that fails and a file that cannot be read give `complete: false` with the hits found so far: the caller
 * reports not clean. The result holds session ids only. The run reads the record and changes nothing.
 */
export async function matchSessions(
  p: ProjectRef, regex: unknown, budgetMs: unknown, options: MatchOptions = {},
): Promise<Result<MatchReport>> {
  const request = parseRequest(regex, budgetMs);
  if (!request.ok) return request;
  const project = recheckProject(p);
  if (!project.ok) return project;
  const headers = scanAllHeaders(p);
  if (!headers.ok) return headers;
  const endsAt = performance.now() + request.value.budgetMs;
  const started = startMatcher(options.workerUrl ?? DEFAULT_WORKER, request.value);
  if (!started.ok) return ok({ sessions: [], complete: false });
  const matcher = started.value;
  const sessions: SessionId[] = [];
  let complete = true;
  try {
    const ordered = [...headers.value].sort((a, b) => (a.session_id < b.session_id ? -1 : 1));
    for (const header of ordered) {
      if (performance.now() >= endsAt) {
        complete = false;
        break;
      }
      const verdict = await scanSession(p, header, matcher, endsAt);
      if (verdict === 'hit') sessions.push(header.session_id);
      if (verdict === 'unread') complete = false;
      if (verdict === 'stopped') {
        complete = false;
        break;
      }
    }
  } finally {
    matcher.close();
  }
  if (!sessions.some(isOtherAgent)) return ok({ sessions, complete });
  const listed = new Set(sessions);
  return ok({ sessions, complete, agents: agentsOf(p, headers.value.filter(header => listed.has(header.session_id))) });
}
