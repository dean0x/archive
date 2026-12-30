import { NAMES, ok, parseSessionId } from '@internal/contract';
import type { AgentWay, ErrorCode, ProjectRef, Result, SessionId } from '@internal/contract';
import { sessionFolderOwner } from '../capture/source-root.js';
import type { RootCache } from '../capture/source-root.js';
import { spawnWorker } from '../capture/spawn.js';
import type { SpawnFunction } from '../capture/spawn.js';
import { CAPTURE_HOLD_MS } from '../deadline.js';
import { createIndexer } from '../index/writer.js';
import { withLock } from '../lock.js';
import { createRedactionRunner, runnerPool } from '../redact/runner.js';
import type { RedactionRunner, ThreadRunner } from '../redact/runner.js';
import { findHeader } from '../store/headers.js';
import { appendHeld, readHeld } from '../store/held.js';
import { repairAtStart } from '../store/repair.js';
import { readState } from '../store/state.js';
import { readTombstones } from '../store/tombstones.js';
import { LOCK_WAIT_MS } from '../store/writer.js';
import type { Indexer, WriteStep } from '../store/writer.js';
import { readCache, updateCache, writeCache } from './cache.js';
import type { AddCount } from './cache.js';
import { isOtherAgent } from './copies.js';
import { readDecision } from './decision.js';
import type { FormSource } from './form.js';
import { cacheDigest, sessionIdFor } from './identity.js';
import { ingestSession } from './ingest.js';
import type { IngestOptions, IngestResult } from './ingest.js';
import { FORM_REASONS, parsePublicForm } from './public-form.js';
import type { FormRefusal, PublicSession } from './public-form.js';
import { raiseWake } from './wake.js';

/**
 * `archive add`: one send of one session in the public form. The tests run in this order: the caller, the form, the
 * folder, the decision, the second send and the limits of the day. No refusal writes anything.
 */

export const ADD_DAY_SESSIONS = 200;
export const ADD_DAY_BYTES = 64 * 1024 * 1024;

/** The line that says why a send is refused. It holds no value of the input. */
export const ADD_REFUSALS = Object.freeze({
  internal: 'a call inside the archive takes no add',
  otherFolder: 'line 1, field "folder": not a folder of this project',
  goneFolder: 'line 1, field "folder": the folder is not there',
  noGit: 'line 1, field "folder": Git gave no answer',
  managed: 'a managed project takes no add',
  damaged: 'agents.json can not be read',
  off: 'the off list of agents.json names this agent',
  forgotten: 'the session was forgotten',
  unsafe: 'new lines, a line with no id and no call, and another first line than the stored one: send the session from ' +
    'its first line, or give each line an id',
  dayLimit: 'the limit of add for one day is reached: 200 sessions and 64 MiB',
  tooLong: 'the session has too many events',
  changed: 'the session changed at each read',
  inactive: 'the project changed during the send',
});

export interface AddOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly makeRunner?: () => ThreadRunner;
  readonly clock?: () => number;
  readonly waitMs?: number;
  readonly indexer?: Indexer;
  readonly onStep?: (step: WriteStep) => void;
  /** A test seam: what Git answered for a folder. */
  readonly roots?: RootCache;
}

export type AddReport =
  | {
    readonly outcome: 'stored';
    readonly sessionId: SessionId;
    /** The lines that this send stored, and the lines that were there already. */
    readonly added: number;
    readonly known: number;
    /** The number of a cut last line that is left out, else null. */
    readonly cut: number | null;
  }
  | { readonly outcome: 'held'; readonly sessionId: SessionId; readonly cut: number | null }
  | {
    readonly outcome: 'refused';
    readonly code: ErrorCode;
    readonly detail: string | null;
    /** True if a batch of the send is stored. */
    readonly partial: boolean;
  };

type Refusal = { readonly code: ErrorCode; readonly detail: string };

const refused = (code: ErrorCode, detail: string | null = null, partial = false): AddReport =>
  ({ outcome: 'refused', code, detail, partial });

const LIMIT_REASONS: ReadonlySet<string> = new Set([FORM_REASONS.size, FORM_REASONS.lines, FORM_REASONS.longLine]);

function formRefused({ line, field, reason }: FormRefusal): AddReport {
  const where = field === null ? `line ${line}` : `line ${line}, field "${field}"`;
  return refused(LIMIT_REASONS.has(reason) ? 'INPUT_TOO_LARGE' : 'BAD_INPUT', `${where}: ${reason}`);
}

/** The refusal of the folder of the session line, or null for a folder of this project. */
function folderRefusal(p: ProjectRef, folder: string, roots: RootCache): Result<Refusal | null> {
  const cache = readCache(p);
  if (!cache.ok) return cache;
  const owner = sessionFolderOwner(p, folder, cache.value.folders, roots);
  if (!owner.ok) return ok({ code: owner.error.code, detail: ADD_REFUSALS.noGit });
  if (owner.value === 'this-project') return ok(null);
  return ok({ code: 'BAD_INPUT', detail: owner.value === 'gone' ? ADD_REFUSALS.goneFolder : ADD_REFUSALS.otherFolder });
}

/** The refusal of the decision of the project for this agent, or null. No file is no refusal. */
export function decisionRefusal(p: ProjectRef, agent: string | undefined): Refusal | null {
  const read = readDecision(p);
  if (read.state === 'managed') return { code: 'NOT_ACTIVE', detail: ADD_REFUSALS.managed };
  if (read.state === 'damaged') return { code: 'UNTRUSTED_FILE', detail: ADD_REFUSALS.damaged };
  const off = read.state === 'valid' && agent !== undefined && read.decision.off.includes(agent);
  return off ? { code: 'NOT_ACTIVE', detail: ADD_REFUSALS.off } : null;
}

const dayOf = (now: number): string => new Date(now).toISOString().slice(0, 10);

const countOn = (count: AddCount | undefined, day: string): AddCount =>
  (count?.day === day ? count : { day, sessions: 0, bytes: 0 });

const fits = (count: AddCount, sessions: number, bytes: number): boolean =>
  count.sessions + sessions <= ADD_DAY_SESSIONS && count.bytes + bytes <= ADD_DAY_BYTES;

/** Test the limits of the day and count the send in one hold of the main lock. */
function takeQuota(p: ProjectRef, taken: AddCount, options: AddOptions): Result<boolean> {
  return updateCache(p, present => {
    const count = countOn(present.add, taken.day);
    if (!fits(count, taken.sessions, taken.bytes)) return { value: false };
    const add = { day: taken.day, sessions: count.sessions + taken.sessions, bytes: count.bytes + taken.bytes };
    return { cache: { ...present, add }, value: true };
  }, options);
}

/** Give back what a send did not use. A failure costs only the count, so it is not reported. */
function returnQuota(p: ProjectRef, unused: AddCount, options: AddOptions): void {
  if (unused.sessions === 0 && unused.bytes === 0) return;
  updateCache(p, present => {
    const count = present.add;
    if (count?.day !== unused.day) return { value: undefined };
    const add = {
      day: unused.day, sessions: Math.max(0, count.sessions - unused.sessions), bytes: Math.max(0, count.bytes - unused.bytes),
    };
    return { cache: { ...present, add }, value: undefined };
  }, options);
}

/** The send as a source of the ingest: each send is a read from the start, with no offset of a file. */
function sourceOf(session: PublicSession, now: number): FormSource {
  const first = session.rows.find(row => row.time !== null)?.time?.at;
  const none = '0'.repeat(64);
  const files = { main: { offset: 0, size: 0, mtime_ms: 0, head_fingerprint: none, tail_fingerprint: none } };
  return {
    session: {
      agent: session.agent, way: 'add', nativeId: session.session, folder: session.folder,
      startedAt: { at: first ?? new Date(now).toISOString(), exact: first !== undefined },
      productVersion: null, gitBranch: null, copyOf: null, parent: null,
    },
    reader: null,
    calls: session.calls,
    open: () => ok({ fromStart: true, next: () => ok({ rows: session.rows, files, oversize: 0, done: true }) }),
  };
}

/** What the ingest did, and the lines that this process stored. */
interface Sent {
  readonly result: Result<IngestResult>;
  readonly lines: number;
}

async function send(p: ProjectRef, source: FormSource, bytes: number, options: AddOptions): Promise<Sent> {
  const { clock = Date.now, waitMs, onStep } = options;
  const indexer = options.indexer ?? createIndexer();
  const seams = { indexer, clock, ...(waitMs === undefined ? {} : { waitMs }) };
  let lines = 0;
  let created = false;
  let taken: AddCount | undefined;
  const admit: NonNullable<IngestOptions['admit']> = ({ newRows, newSession }) => {
    if (newRows && taken === undefined) {
      const wanted = { day: dayOf(clock()), sessions: newSession ? 1 : 0, bytes };
      const granted = takeQuota(p, wanted, options);
      if (!granted.ok || !granted.value) return granted;
      taken = wanted;
    }
    // The repair runs before the first write, so that each capture number of the send is new.
    const repaired = repairAtStart(p, seams);
    return repaired.ok ? ok(true) : repaired;
  };
  const runners = runnerPool(options.makeRunner ?? (() => createRedactionRunner()));
  const runner: RedactionRunner = { redact: (text, cap) => runners.next().redact(text, cap), close: runners.close };
  try {
    const result = await ingestSession(p, source, {
      ...seams, runner, admit, ...(onStep === undefined ? {} : { onStep }),
      // The mode of a project and its off list can change during a send.
      consent: () => decisionRefusal(p, source.session.agent) === null,
      wrote: (rows, first) => {
        lines += rows;
        created ||= first;
      },
    });
    return { result, lines };
  } finally {
    runners.close();
    if (taken !== undefined) {
      // The session counts for the send that stored its first events.
      returnQuota(p, {
        day: taken.day, sessions: created ? 0 : taken.sessions, bytes: lines > 0 ? 0 : taken.bytes,
      }, options);
    }
  }
}

/** The key of a held session of `add` in the cache. No reader has this first part. */
const heldKey = (hmac: Buffer, sessionId: SessionId): string => cacheDigest(hmac, ['add', sessionId]);

/** A held session goes on the held list, for `add --held`. A stored one leaves it. */
function noteHeld(
  p: ProjectRef, session: PublicSession, sessionId: SessionId, held: boolean, options: AddOptions,
): Result<void> {
  const state = readState(p);
  if (!state.ok) return state;
  const key = heldKey(Buffer.from(state.value.hmac_key, 'hex'), sessionId);
  const cache = readCache(p);
  if (!cache.ok) return cache;
  if (held === cache.value.sessions.has(key)) return ok(undefined);
  if (held) {
    const written = writeCache(p, {
      sessions: new Map([[key, {
        kind: 'ours', id: sessionId, start: '', from: [], state: 'held', sig: '', cover: '', pass: '', agent: session.agent,
      }]]),
      folders: [], stamp: null, listed: new Set([key]),
    }, options);
    return written.ok ? ok(undefined) : written;
  }
  return updateCache(p, present => {
    const sessions = new Map(present.sessions);
    sessions.delete(key);
    return { cache: { ...present, sessions }, value: undefined };
  }, options);
}

function reportOf(
  p: ProjectRef, session: PublicSession, sent: Sent, options: AddOptions,
): AddReport {
  const { result, lines } = sent;
  const partial = lines > 0;
  if (!result.ok) return refused(result.error.code, null, partial);
  const { outcome, sessionId } = result.value;
  switch (outcome) {
    case 'done': case 'held': {
      const noted = noteHeld(p, session, sessionId, outcome === 'held', options);
      if (!noted.ok) return refused(noted.error.code, null, partial);
      return outcome === 'held'
        ? { outcome, sessionId, cut: session.cut }
        : { outcome: 'stored', sessionId, added: lines, known: session.rows.length - lines, cut: session.cut };
    }
    case 'unsafe': return refused('BAD_INPUT', ADD_REFUSALS.unsafe, partial);
    // Only the limits of the day stop a send.
    case 'not-admitted': return refused('INPUT_TOO_LARGE', ADD_REFUSALS.dayLimit, partial);
    case 'tombstoned': return refused('BAD_INPUT', ADD_REFUSALS.forgotten, partial);
    case 'over-limit': return refused('INPUT_TOO_LARGE', ADD_REFUSALS.tooLong, partial);
    case 'next-wake': return refused('CONCURRENT_CHANGE', ADD_REFUSALS.changed, partial);
    case 'refused': return refused('NOT_ACTIVE', ADD_REFUSALS.inactive, partial);
    default: {
      const unreachable: never = outcome;
      return unreachable;
    }
  }
}

/** Refuse a session with a tombstone, and make the store ready for a first send, after the tests of the day. */
function prepareStore(p: ProjectRef, sessionId: SessionId, bytes: number, options: AddOptions): Result<Refusal | null> {
  const tombstones = readTombstones(p);
  if (!tombstones.ok) return tombstones;
  if (tombstones.value.some(tombstone => tombstone.session_id === sessionId)) {
    return ok({ code: 'BAD_INPUT', detail: ADD_REFUSALS.forgotten });
  }
  const state = readState(p);
  if (state.ok) return ok(null);
  if (state.error.code !== 'NOT_FOUND') return state;
  // With no state there is no key and no stored session. The ingest needs the key before its first read.
  const cache = readCache(p);
  if (!cache.ok) return cache;
  if (!fits(countOn(cache.value.add, dayOf((options.clock ?? Date.now)())), 1, bytes)) {
    return ok({ code: 'INPUT_TOO_LARGE', detail: ADD_REFUSALS.dayLimit });
  }
  const repaired = repairAtStart(p, { indexer: options.indexer ?? createIndexer() });
  return repaired.ok ? ok(null) : repaired;
}

/**
 * Store one send of one session. `p` is the project of the process folder. It never throws for its input, and a failure
 * is a report with its code.
 */
export async function addSession(p: ProjectRef, bytes: Uint8Array, options: AddOptions): Promise<AddReport> {
  if (options.env[NAMES.internalEnv] === '1') return refused('NOT_ACTIVE', ADD_REFUSALS.internal);
  const parsed = parsePublicForm(bytes);
  if (!parsed.ok) return formRefused(parsed.error);
  const session = parsed.value;

  const folder = folderRefusal(p, session.folder, options.roots ?? new Map());
  if (!folder.ok) return refused(folder.error.code);
  const barred = folder.value ?? decisionRefusal(p, session.agent);
  if (barred !== null) return refused(barred.code, barred.detail);

  const sessionId = sessionIdFor('add', session.agent, session.session);
  if (!sessionId.ok) return refused(sessionId.error.code);
  const ready = prepareStore(p, sessionId.value, bytes.length, options);
  if (!ready.ok) return refused(ready.error.code);
  if (ready.value !== null) return refused(ready.value.code, ready.value.detail);

  const sent = await send(p, sourceOf(session, (options.clock ?? Date.now)()), bytes.length, options);
  return reportOf(p, session, sent, options);
}

/** The line that says why a session is not let in. */
export const HELD_REFUSALS = Object.freeze({
  id: 'add --held takes one full session id of another agent',
  notHeld: 'the session is not held',
  stored: 'the session has stored events',
});

export interface LetInOptions {
  readonly env: NodeJS.ProcessEnv;
  /** The absolute path of the bin that the worker runs. */
  readonly entry: string;
  readonly spawn?: SpawnFunction;
  readonly waitMs?: number;
  readonly clock?: () => number;
}

export type LetInReport =
  | {
    readonly outcome: 'let-in';
    readonly sessionId: SessionId;
    /** A held session of `add` has no source that the worker can read, so it is sent again. */
    readonly way: AgentWay;
    /** False if the worker did not start. The line stays, and the next worker sees it. */
    readonly started: boolean;
  }
  | { readonly outcome: 'refused'; readonly code: ErrorCode; readonly detail: string | null };

type Barred = Refusal | { readonly way: AgentWay };

/** Each test that can change, and the one write. The caller holds the main lock. */
function writeLetIn(p: ProjectRef, sessionId: SessionId): Result<Barred> {
  const cache = readCache(p);
  if (!cache.ok) return cache;
  const entry = [...cache.value.sessions.values()].find(
    found => found.kind === 'ours' && found.state === 'held' && found.id === sessionId,
  );
  const agent = entry?.kind === 'ours' ? entry.agent : undefined;
  const barred = decisionRefusal(p, agent);
  if (barred !== null) return ok(barred);
  if (entry === undefined) return ok({ code: 'NOT_FOUND', detail: HELD_REFUSALS.notHeld });
  const header = findHeader(p, sessionId);
  if (!header.ok && header.error.code !== 'NOT_FOUND') return header;
  if (header.ok && header.value.event_count > 0) return ok({ code: 'BAD_INPUT', detail: HELD_REFUSALS.stored });
  const tombstones = readTombstones(p);
  if (!tombstones.ok) return tombstones;
  if (tombstones.value.some(tombstone => tombstone.session_id === sessionId)) {
    return ok({ code: 'BAD_INPUT', detail: ADD_REFUSALS.forgotten });
  }
  const held = readHeld(p);
  if (!held.ok) return held;
  if (!held.value.letIn.has(sessionId)) {
    const written = appendHeld(p, [{ v: 1, let_in: sessionId }]);
    if (!written.ok) return written;
  }
  return ok({ way: agent === undefined ? 'reader' : 'add' });
}

/** `add --held`: let one held session in and start the worker. It reads no input. */
export function letInSession(p: ProjectRef, id: unknown, options: LetInOptions): LetInReport {
  const no = (code: ErrorCode, detail: string | null = null): LetInReport => ({ outcome: 'refused', code, detail });
  if (options.env[NAMES.internalEnv] === '1') return no('NOT_ACTIVE', ADD_REFUSALS.internal);
  const parsed = parseSessionId(id);
  if (!parsed.ok || !isOtherAgent(parsed.value)) return no('BAD_INPUT', HELD_REFUSALS.id);
  const sessionId = parsed.value;
  // A test that refuses takes no lock first.
  const early = decisionRefusal(p, undefined);
  if (early !== null) return no(early.code, early.detail);
  const { waitMs = LOCK_WAIT_MS, clock } = options;
  const done = withLock(
    p, waitMs, CAPTURE_HOLD_MS, () => writeLetIn(p, sessionId), clock === undefined ? undefined : { clock },
  );
  if (!done.ok) return no(done.error.code);
  if ('code' in done.value) return no(done.value.code, done.value.detail);
  const { way } = done.value;
  // The scan reads a session of a reader when a full scan is due, and the flag makes the worker wait for it.
  if (way === 'reader') raiseWake(p);
  const { entry, env, spawn } = options;
  const started = spawnWorker(p, { entry, env, reason: 'command', ...(spawn === undefined ? {} : { spawn }) });
  return { outcome: 'let-in', sessionId, way, started: started.ok };
}
