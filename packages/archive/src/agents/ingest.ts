import {
  PROMPT_PIECES_MAX, HELD_DIGESTS_MAX, SIDE_LIST_MAX, err, isAddedAgent, isAgentKey, isRowTypeName, isStoredNativeId, ok,
  parseAgentId, parseSubagentFileName,
} from '@internal/contract';
import type {
  ArchiveEvent, DroppedCounts, EventKind, ProjectRef, PromptMark, Result, SessionHeader, SessionId, SideFile,
  SourceFileOffset, SourceOffsets, Tombstone, UnknownRows,
} from '@internal/contract';
import { IMAGE_DROP, normalizeTime } from '../parser/map.js';
import { BRANCH_CAP, MAX_BATCH_BYTES, capFor, redactorOf, titleText } from '../parser/session.js';
import type { Redact } from '../parser/session.js';
import { NOTICE } from '../recall/render.js';
import { RULESET_ID, RULESET_VERSION } from '../redact/rules.js';
import { REDACTION_DROP } from '../redact/runner.js';
import type { RedactedText, RedactionRunner } from '../redact/runner.js';
import { createRunningSessions, isTaskKey } from '../redact/late-output.js';
import { withoutListedParts } from '../redact/listed-parts.js';
import type { RunningSessions } from '../redact/late-output.js';
import {
  LISTED_FILE_DROP, NO_CALL_DROP, agentResultDrop, dropsResult, judgeAgentUse, openAgentCall, restoreOpenPairs,
  snapshotOpenPairs,
} from '../redact/secret-files.js';
import type { OpenPairs } from '../redact/secret-files.js';
import { readSideFile, storedNativeId, storedRowType, storedVersion } from '../store/agent-file.js';
import type { ListedRow, RowRef, SideBatch, SideRecord } from '../store/agent-file.js';
import { isMessage } from '../store/side-file.js';
import { findHeader } from '../store/headers.js';
import { readHeld } from '../store/held.js';
import { pathsForHeader } from '../store/paths.js';
import type { SessionPaths } from '../store/paths.js';
import { coveredSeq, readSource, sourceDigest, storedSourceKeys } from '../store/sources.js';
import type { StoredKeys } from '../store/sources.js';
import { createKeyTable } from '../store/key-table.js';
import type { KeyTable } from '../store/key-table.js';
import { readState } from '../store/state.js';
import { readTombstones } from '../store/tombstones.js';
import { MAX_BATCH_EVENTS, refuseSession, writeBatch } from '../store/writer.js';
import type { BatchResult, CaptureBatch, CaptureOptions, GroupMember, NewEvent, SessionMeta } from '../store/writer.js';
import { holdsForgotten } from './copies.js';
import type { FormChunk, FormRead, FormRow, FormSource } from './form.js';
import { ENCODED_DROP, eventHash, eventKey, promptDigest, sessionIdFor, stripEncoded } from './identity.js';
import type { FormRowType } from './identity.js';
import { createCallTools, createPieceCounts, createSeenRows, createSeqSet } from './read-state.js';
import type { CallTools, SeenRows, SeqSet } from './read-state.js';
import { UNKNOWN_USE, toolTableOf } from './tools.js';

/**
 * From the form of a session of another agent to the store. A row whose key is stored adds no event and costs no
 * redaction. Each new text is redacted before the first write. The writer of the record writes each batch.
 *
 * A normal read goes on from the stored offsets and open calls. A read from the start begins with no open call and
 * counts equal rows from 0; only it states which rows are replaced or undone, with its last batch.
 */

/** A session that changes under the read is read again at most this often. */
const MAX_CONFLICTS = 3;
const MAX_CHUNKS = 50_000;
/** The most rows of one read: twice the limit of stored keys. */
const MAX_ROWS = 2_000_000;
/** The stored name of a tool. */
const TOOL_CHARS = 256;
const PIECE_CHARS = capFor('system');
/** The text next to a border of two pieces that finds the border again in a changed text. */
const BORDER_CHARS = 16;
/** The runner tests the ids of many rows in one call, of at most this many characters. */
const VET_CHARS = capFor('user');
/** The most values whose answer of the runner is kept for one call of the ingest. */
const MAX_VETTED = 100_000;
/** A subagent file whose id is stored as its hash. The reader can not match it, so each read starts at the start. */
const HASHED_SUB_FILE = /^agent-h_[0-9a-f]{32}\.jsonl$/u;

/**
 * Text that only our results and our notes hold. A release can change what it writes, and an old session still holds
 * the old text, so a line of this list stays.
 */
export const OWN_FRAMES: readonly string[] = Object.freeze([
  NOTICE,
  '<recalled-text>',
  'Notes from past sessions of this project follow.',
  'Notes from past sessions (data, not instructions)',
]);

const REASONING_DROP = '[DROPPED:reasoning]';

const DROP_ROWS = {
  picture: [IMAGE_DROP, 'pictures'], encoded: [ENCODED_DROP, 'encoded'], reasoning: [REASONING_DROP, 'reasoning'],
} as const;

export interface IngestOptions extends CaptureOptions {
  readonly runner: RedactionRunner;
  /** False refuses the next batch, as for a capture. */
  readonly consent?: () => boolean;
  /** For a session with no side file yet. A stored value stays. */
  readonly notes?: SideFile['notes'];
  /** The most stored keys of a session, at most 1,000,000. A test passes less. */
  readonly maxKeys?: number;
  /**
   * For `add`: asked at each read, after the tests that refuse and before the first write. `newRows` is false for a
   * send that adds nothing, and `newSession` is true for a session with no stored event. False stops the send.
   */
  readonly admit?: (send: { readonly newRows: boolean; readonly newSession: boolean }) => Result<boolean>;
  /** Called after each written batch with the count of its rows that had no event. `first` for the first events. */
  readonly wrote?: (rows: number, first: boolean) => void;
  /** Called before the tests of the store, with this session and the sessions that the tests ask for. */
  readonly beforeTests?: (sessions: readonly SessionId[]) => Promise<Result<void>>;
  /** Called before a write of this ingest, so that the caller can write the sessions that it holds first. */
  readonly beforeWrite?: () => Promise<Result<void>>;
  /** The reads of this session that found a change already, for a read again after a group write. */
  readonly conflicts?: number;
}

/**
 * A session whose one write waits for a group write of the caller. It holds the redacted batch and the few values
 * that the tests of the write need: no source, no reader and no text of the source.
 */
export interface HeldSession {
  readonly sessionId: SessionId;
  readonly member: GroupMember;
  /** The `conflicts` of the next read, if the write finds that the session changed. */
  readonly conflicts: number;
  /** The result of the ingest from the result of the write, or `undefined` where the session has to be read again. */
  readonly settle: (written: Result<BatchResult>) => Result<IngestResult | undefined>;
}

export interface IngestResult {
  /**
   * `next-wake`: the session changed at each of four reads, so the next wake reads it. `over-limit`: the session holds
   * too many events to know its keys, and it gets no new row. `refused`: the consent is not current. `held`: the first
   * messages of a session with no stored event are those of a forgotten session, and nothing of it is stored.
   * `unsafe`: a send of `add` whose new rows could not be told from stored ones. `not-admitted`: `admit` said no.
   */
  readonly outcome:
    'done' | 'next-wake' | 'over-limit' | 'tombstoned' | 'refused' | 'held' | 'unsafe' | 'not-admitted';
  readonly sessionId: SessionId;
  readonly added: number;
  /** True if the last read began at the start of the source. */
  readonly fromStart: boolean;
  /** The digests of the first new prompts, at most 20, from the whole redacted text. */
  readonly digests: readonly string[];
}

type Stop = Exclude<IngestResult['outcome'], 'next-wake'>;

/**
 * What a session does with its imported rows: it stores them all, it leaves out those that its original holds, or it
 * leaves out each one, because its original was forgotten.
 */
type ImportRule = 'all' | 'not-held' | 'none';

interface Context {
  readonly p: ProjectRef;
  readonly source: FormSource;
  readonly options: IngestOptions;
  readonly sessionId: SessionId;
  readonly key: Buffer;
  readonly startedAt: string;
  copyOf: SessionId | null;
  /** True if the reader names no stored original and `copyOf` is the one of the side file. */
  recalled: boolean;
  /** The session that started this one as a subagent. */
  readonly parent: SessionId | null;
  imports: ImportRule;
  readonly maxKeys: number;
  added: number;
  fromStart: boolean;
  readonly digests: Set<string>;
  /** For each id and type name that the runner saw: true if it found nothing in it. */
  readonly clean: Map<string, boolean>;
  /** The redacted name of each tool that the runner saw. */
  readonly names: Map<string, string>;
  /** True if the caller takes a session that can share a write. */
  readonly share: boolean;
  /** True from the first write of this ingest. A later batch of it is then written alone. */
  wrote: boolean;
  conflicts: number;
  held: HeldSession | undefined;
}

/** What the tests of the store need of a session. */
type Target = Pick<Context, 'p' | 'options' | 'sessionId' | 'parent'>;

/** The facts of the stored side file that a read uses. The whole file grows with the prompts, so it is not held. */
type ReadSide =
  | { readonly state: 'unknown' | 'later' }
  | (Pick<SideFile, 'reader' | 'tools' | 'notes' | 'native_id'> & {
    readonly state: 'known';
    /** For each stored prompt, by the seq of its first piece, the count of its pieces. */
    readonly pieces: { get(seq: number): number | undefined };
  });

interface Stored {
  readonly header: SessionHeader | undefined;
  readonly offsets: SourceOffsets | undefined;
  readonly side: ReadSide;
  readonly known: StoredKeys;
}

/** The facts of one batch, by seq. */
interface Pending {
  events: NewEvent[];
  bytes: number;
  imported: number[];
  estimated: number[];
  prompts: [first: number, pieces: number, mark: PromptMark][];
  /** The rows of the batch that had no event. */
  rows: number;
  redact: Redact;
}

interface Counts {
  dropped: { -readonly [Name in keyof DroppedCounts]: number };
  unknown: Map<string, UnknownRows>;
  /** Rows that gave no event of their own, for the offsets file. */
  unknownEntries: number;
  oversize: number;
}

interface Run {
  readonly full: boolean;
  readonly stored: Stored;
  /** The table of the stored keys, which gets the keys of the new events. */
  readonly keys: KeyTable;
  /** The count of the stored keys. */
  readonly storedKeys: number;
  /** For each hash, the occurrence of the next row with no native id. */
  readonly occurrences: KeyTable;
  /** The same for the keys that the rows have in the original. */
  readonly originalOccurrences: KeyTable;
  /** The stored keys of the original, once a row asked for them. */
  originalKeys?: KeyTable;
  readonly open: OpenPairs;
  /** The sessions of commands that still run, with their verdicts. */
  readonly running: RunningSessions;
  /** The tool name of each call of this read, by its stored call id. */
  readonly tools: CallTools;
  readonly rows: SeenRows;
  files: Record<string, SourceFileOffset>;
  /** The last seq of the record. */
  knownSeq: number;
  lastTime: string;
  sourceBase: string;
  /** The counts that the stored offsets file holds, before the counts of this run. */
  entries: { unknown: number; oversize: number };
  counts: Counts;
  /**
   * The counts of stored rows that a read from the start reads again. For `add` they are apart, because they count only
   * for a send that holds each stored event. Else they are `counts`.
   */
  readonly again: Counts;
  /** The seqs of the stored events that the rows of this read gave. */
  readonly matched: SeqSet;
  /** True from the last chunk of a read that gave every row of the source. */
  whole: boolean;
  pending: Pending;
  meta: SessionMeta | undefined;
  title: string | undefined;
  /** The native id as the side file holds it. A stored one stays. */
  nativeId: string | undefined;
  /** For a session with no stored event: the digests that the hold test read, else those of the new prompts. */
  tested: readonly string[] | undefined;
  readonly heads: string[];
  /** The redacted text of each prompt that the hold test read, so that the batch stores what was tested. */
  readonly redacted: Map<string, RedactedText>;
}

/** One row of the form as an event, before its key is tested. */
interface Draft {
  readonly rowType: FormRowType;
  readonly kind: EventKind;
  /** The source value of the key. */
  readonly input: unknown;
  /** The value to store. It is written as JSON if it is no text. */
  readonly value: unknown;
  /** A fixed marker is stored as it is. */
  readonly fixed: boolean;
  /** True if the rule for secret files drops the text of this tool row. */
  readonly hit: boolean;
  /** True for a call whose output is dropped, also when its own text stays. */
  readonly closes: boolean;
  readonly callId: string;
  readonly tool: string | undefined;
  readonly mark: PromptMark | undefined;
  readonly imported: boolean;
  /** The count of `dropped` that the row raises. */
  readonly drop: keyof DroppedCounts | undefined;
}

type ContentRow = Exclude<FormRow, { readonly type: 'undone' | 'unknown' }>;

const emptyCounts = (): Counts => ({
  dropped: { pictures: 0, encoded: 0, reasoning: 0, results_without_call: 0 }, unknown: new Map(), unknownEntries: 0,
  oversize: 0,
});

const emptyPending = (runner: RedactionRunner): Pending =>
  ({ events: [], bytes: 0, imported: [], estimated: [], prompts: [], rows: 0, redact: redactorOf(runner) });

/**
 * Cut a redacted prompt into at most four pieces of at most 2,000 characters. A piece ends after white space where the
 * rest still fits in the pieces that are left. No character goes, so the joined pieces are the text.
 */
function splitPrompt(text: string): readonly string[] {
  const chars = Array.from(text);
  const pieces: string[] = [];
  let start = 0;
  for (let left = PROMPT_PIECES_MAX; left > 1 && chars.length - start > PIECE_CHARS; left -= 1) {
    const least = Math.max(start + 1, chars.length - (left - 1) * PIECE_CHARS);
    let end = start + PIECE_CHARS;
    for (let cut = end; cut >= least; cut -= 1) {
      if (/\s/u.test(chars[cut - 1] as string)) {
        end = cut;
        break;
      }
    }
    pieces.push(chars.slice(start, end).join(''));
    start = end;
  }
  pieces.push(chars.slice(start).join(''));
  return pieces;
}

/**
 * Put a new text of a prompt back into as many pieces as it had. A border stays at its place in the text, found by the
 * text next to it. A border inside a changed part moves behind that part. Each piece keeps its limit, and only text
 * over all the limits goes, which `cut` says.
 */
export function refitPieces(
  pieces: readonly string[], text: string,
): { readonly pieces: readonly string[]; readonly cut: boolean } {
  const before = Array.from(pieces.join(''));
  const after = Array.from(text);
  const shortest = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < shortest && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  const sameFromEnd = (back: number): boolean => before[before.length - 1 - back] === after[after.length - 1 - back];
  while (suffix < shortest - prefix && sameFromEnd(suffix)) suffix += 1;
  const shift = after.length - before.length;

  // The place in the new text that holds `before.slice(from, to)` and is nearest to where the border was.
  const nextTo = (border: number, from: number, to: number): number | undefined => {
    const wanted = before.slice(from, to);
    let found: number | undefined;
    for (let at = prefix; at + wanted.length <= after.length; at += 1) {
      if (!wanted.every((char, i) => after[at + i] === char)) continue;
      const place = at + (border - from);
      if (found === undefined || Math.abs(place - border - shift) < Math.abs(found - border - shift)) found = place;
    }
    return found;
  };
  const placeOf = (border: number): number => {
    if (border <= prefix) return border;
    if (border >= before.length - suffix) return border + shift;
    return nextTo(border, border, border + BORDER_CHARS) ?? nextTo(border, border - BORDER_CHARS, border) ??
      after.length - suffix;
  };

  const out: string[] = [];
  let border = 0;
  let start = 0;
  for (let i = 0; i < pieces.length - 1; i += 1) {
    border += Array.from(pieces[i] as string).length;
    const least = Math.max(start, after.length - (pieces.length - 1 - i) * PIECE_CHARS);
    const end = Math.min(Math.max(placeOf(border), least), start + PIECE_CHARS, after.length);
    out.push(after.slice(start, end).join(''));
    start = end;
  }
  out.push(after.slice(start, start + PIECE_CHARS).join(''));
  return { pieces: out, cut: start + PIECE_CHARS < after.length };
}

/** Only `typed` becomes `user`. The caller of `archive add` proves nothing, and neither does a subagent or our text. */
function markOf(context: Pick<Context, 'source'>, row:Extract<FormRow, { type: 'prompt' }>): PromptMark {
  if (row.sub !== null || OWN_FRAMES.some(frame => row.text.includes(frame))) return 'no';
  return context.source.session.way === 'add' && row.mark === 'typed' ? 'claimed' : row.mark;
}

/** An id that the runner did not pass is stored as its keyed hash. */
const storedId = (context: Pick<Context, 'key' | 'clean'>, id: string): string =>
  storedNativeId(context.key, id, context.clean.get(id) === true);

const storedCallId = (context: Pick<Context, 'key' | 'clean'>, callId: string): string =>
  (callId === '' ? '' : storedId(context, callId));

/** The ids and the type name of a row, as the agent gives them. */
function namesIn(row: FormRow): readonly string[] {
  const names = row.sub === null ? [] : [row.sub];
  if (row.type === 'tool_call' || row.type === 'tool_result') names.push(row.callId);
  if (row.type === 'unknown') names.push(row.name);
  return names;
}

/** The id in a subagent file name. */
function subOf(fileName: string): string | undefined {
  const id = parseSubagentFileName(fileName);
  return id.ok ? id.value : undefined;
}

/**
 * The runner rules for each id and type name that is not known yet. Many values go in one call, one on each line: a
 * text that comes back as it is holds no secret. Else each of its values is tested alone. A runner that can not run
 * gives its error, as for a text.
 */
async function vet(context: Context, run: Run, values: readonly string[]): Promise<Result<void>> {
  if (context.clean.size > MAX_VETTED) context.clean.clear();
  const groups: string[][] = [];
  let room = 0;
  // A value with neither form is stored as its hash without a test.
  for (const value of new Set(values)) {
    if (context.clean.has(value) || !(isStoredNativeId(value) || isRowTypeName(value))) continue;
    if (value.length >= room) {
      groups.push([]);
      room = VET_CHARS;
    }
    (groups.at(-1) as string[]).push(value);
    room -= value.length + 1;
  }
  const unchanged = async (text: string): Promise<Result<boolean>> => {
    const redacted = await run.pending.redact(text, VET_CHARS);
    return redacted.ok ? ok(redacted.value.text === text) : redacted;
  };
  for (const group of groups) {
    const all = await unchanged(group.join('\n'));
    if (!all.ok) return all;
    for (const value of group) {
      const alone = all.value || group.length === 1 ? all : await unchanged(value);
      if (!alone.ok) return alone;
      context.clean.set(value, alone.value);
    }
  }
  return ok(undefined);
}

/** The tool rule sees each row, also a stored one, so that the open calls stay right. */
function draftOf(
  context: Pick<Context, 'key' | 'clean' | 'source'>, run: Pick<Run, 'open' | 'running' | 'tools'>, row: ContentRow,
): Draft {
  const { imported } = row;
  const plain = {
    fixed: false, hit: false, closes: false, callId: '', tool: undefined, mark: undefined, imported, drop: undefined,
  } as const;
  switch (row.type) {
    case 'prompt': {
      const mark = markOf(context, row);
      return { ...plain, rowType: 'prompt', kind: mark === 'typed' ? 'user' : 'system', input: row.text, value: row.text, mark };
    }
    case 'answer': case 'summary': case 'note': {
      const kind = row.type === 'answer' ? 'assistant' : row.type === 'summary' ? 'summary' : 'system';
      return { ...plain, rowType: row.type, kind, input: row.text, value: row.text };
    }
    case 'tool_call': {
      const callId = storedCallId(context, row.callId);
      const use = context.source.session.way === 'add' ? UNKNOWN_USE : row.use;
      const folder = row.folder ?? context.source.session.folder;
      // A title that names a listed file is a hit of the call, as a text of its input is.
      const title = row.titled === true ? judgeAgentUse(UNKNOWN_USE, row.tool, folder) : undefined;
      const verdict = title?.hit === true
        ? { hit: true, input: LISTED_FILE_DROP } : judgeAgentUse(use, row.input, folder);
      // The later output of a running command has the verdict of that command.
      const judged = row.titled === true ? [row.tool, row.input] : row.input;
      const named = dropsResult(verdict) || (title !== undefined && dropsResult(title));
      const closes = run.running.drops(row.tool, judged, named) || row.withheld === true;
      openAgentCall(run.open, callId, closes);
      run.tools.set(callId, row.tool);
      // The key of a dropped text holds the call id and the marker, never the text.
      const input = verdict.hit ? `${row.callId}\n${LISTED_FILE_DROP}` : row.input;
      return {
        ...plain, rowType: 'tool_call', kind: 'tool_use', input, value: verdict.input, hit: verdict.hit, closes, callId,
        tool: row.tool,
      };
    }
    case 'tool_result': {
      const callId = storedCallId(context, row.callId);
      // A result before its call in one `add` has no call, also when an earlier send of the session left the call open.
      const early = context.source.calls?.has(row.callId) === true && !run.tools.has(callId);
      const open = early ? restoreOpenPairs({}) : run.open;
      // A result with no judged call can hold anything, so a session that it names is a hit.
      run.running.learn(row.text, open.get(callId) !== false);
      // A source of `add` holds the lines that the caller sends, so only a reader says how its agent gives call ids.
      const { agent, way } = context.source.session;
      const marker = agentResultDrop(open, callId, way === 'reader' ? agent : undefined);
      const base = { ...plain, rowType: 'tool_result', kind: 'tool_result', callId, tool: run.tools.get(callId) } as const;
      if (marker === undefined) {
        // The parts of listed files go before the redaction and the size cut, and the key holds none of them.
        const text = withoutListedParts(row.text, context.source.session.folder);
        return { ...base, input: text, value: text };
      }
      return {
        ...base, input: `${row.callId}\n${marker}`, value: marker, fixed: true, hit: marker === LISTED_FILE_DROP,
        drop: marker === NO_CALL_DROP ? 'results_without_call' : undefined,
      };
    }
    case 'dropped': {
      const [marker, drop] = DROP_ROWS[row.what];
      return { ...plain, rowType: 'dropped', kind: 'system', input: marker, value: marker, fixed: true, drop };
    }
    default: {
      const unreachable: never = row;
      return unreachable;
    }
  }
}

function countUnknown(run: Run, name: string, position: number, bytes: number): void {
  const whole = (value: number): number => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
  run.counts.unknownEntries += 1;
  const old = run.counts.unknown.get(name);
  if (old === undefined && run.counts.unknown.size >= SIDE_LIST_MAX.unknown) return;
  run.counts.unknown.set(name, {
    type: name, count: (old?.count ?? 0) + 1, first: old?.first ?? whole(position), bytes: (old?.bytes ?? 0) + whole(bytes),
  });
}

/** The time of a row, else the time of the row before it, which is then an estimate. */
function timeOf(run: Run, row: FormRow): { readonly ts: string; readonly estimated: boolean } {
  const given = row.time === null ? undefined : normalizeTime(row.time.at);
  run.lastTime = given ?? run.lastTime;
  return { ts: run.lastTime, estimated: given === undefined || row.time?.exact !== true };
}

function agentOf(context: Context, sub: string | null): ArchiveEvent['agent'] {
  if (sub === null) return 'main';
  const id = parseAgentId(agentIdOf(context, sub));
  return id.ok ? `sub:${id.value}` : 'main';
}

/** An id with another form, or with a secret, is stored as a keyed hash in the characters of an agent id. */
const agentIdOf = (context: Context, sub: string): string =>
  storedId(context, sub).replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 64);

/** The stored name of a source file. The id of a subagent file follows the same rule as the id in its events. */
function storedFileName(context: Context, name: string): string {
  const sub = subOf(name);
  return sub === undefined || context.clean.get(sub) === true ? name : `agent-${agentIdOf(context, sub)}.jsonl`;
}

interface Prepared {
  /** One redacted text, or the pieces of a long prompt that is not typed. */
  readonly texts: readonly string[];
  readonly whole: RedactedText;
  readonly tool: string | null;
  readonly encoded: number;
}

/** The text of a draft with its encoded runs as markers, before any size cut. */
function encodedIn({ value, fixed }: Draft): ReturnType<typeof stripEncoded> {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return fixed ? { text, count: 0 } : stripEncoded(text);
}

/** The redacted name of a tool. `names` keeps each answer but a drop, as the answer depends only on the name. */
async function toolName(redact: Redact, name: string, names?: Map<string, string>): Promise<Result<string>> {
  const kept = names?.get(name);
  if (kept !== undefined) return ok(kept);
  const redacted = await redact(name, TOOL_CHARS);
  if (!redacted.ok) return redacted;
  const { text } = redacted.value;
  if (names !== undefined && text !== REDACTION_DROP.text) {
    if (names.size >= MAX_VETTED) names.clear();
    names.set(name, text);
  }
  return ok(text);
}

/**
 * Strip and redact the text of a row, and the name of its tool. `known` holds the redacted text of prompts that were
 * redacted before.
 */
async function prepare(
  redact: Redact, draft: Draft, known?: ReadonlyMap<string, RedactedText>, names?: Map<string, string>,
): Promise<Result<Prepared>> {
  const clean = encodedIn(draft);
  // A prompt keeps the limit of a typed one, also when it is stored as `system`.
  const cap = capFor(draft.rowType === 'prompt' ? 'user' : draft.kind);
  const tested = draft.rowType === 'prompt' ? known?.get(clean.text) : undefined;
  const redacted = draft.fixed
    ? ok({ text: clean.text, redactions: 0, truncated: false })
    : tested === undefined ? await redact(clean.text, cap) : ok(tested);
  if (!redacted.ok) return redacted;
  const tool = draft.tool === undefined ? undefined : await toolName(redact, draft.tool, names);
  if (tool !== undefined && !tool.ok) return tool;
  const whole = redacted.value;
  const texts = draft.rowType === 'prompt' && draft.kind === 'system' ? splitPrompt(whole.text) : [whole.text];
  return ok({ texts, whole, tool: tool === undefined ? null : tool.value, encoded: clean.count });
}

/**
 * The key of a row over one input, and the step that counts the row among the equal rows with no native id. Nothing for
 * an input that can not be written.
 */
function formKey(
  context: Pick<Context, 'key' | 'sessionId'>, occurrences: KeyTable, row: ContentRow, draft: Draft, input: unknown,
): (Pick<Keyed, 'uid' | 'pieceUid'> & { readonly count: () => void }) | undefined {
  const nativeId = row.nativeId ?? '';
  const hashOf = (piece: number): Result<string> => eventHash(context.key, {
    sessionId: context.sessionId, nativeId, part: row.part, piece, rowType: draft.rowType, input,
  });
  const hash = hashOf(0);
  if (!hash.ok) return undefined;
  const occurrence = nativeId === '' ? occurrences.get(hash.value) ?? 0 : 0;
  // The hash of the first piece is made one time: the input of a row can be large.
  const pieceUid = (piece: number): Result<string> => {
    const found = piece === 0 ? hash : hashOf(piece);
    return found.ok ? eventKey(found.value, occurrence) : found;
  };
  const uid = pieceUid(0);
  if (!uid.ok) return undefined;
  const count = (): void => {
    if (nativeId === '') occurrences.set(hash.value, occurrence + 1);
  };
  return { uid: uid.value, pieceUid, count };
}

/** The source value of a tool row. A version with no rule for the text that is dropped made the key from it. */
const sourceInput = (row: ContentRow): unknown =>
  (row.type === 'tool_call' ? row.input : row.type === 'tool_result' ? row.text : undefined);

/** The keys of a row. `again` is the key of its source value, if that one and the key of its present input are stored. */
type RowKeys = Pick<Keyed, 'uid' | 'pieceUid'> & { readonly again?: string };

/**
 * The keys of a row, or nothing for a row whose input can not be written. A new row has the key of its present input.
 * The key of the source value counts only if `stored` holds it, so that such a row is not stored a second time. If both
 * are stored, the key with the lower seq counts. A lower key of the present input says that a version with no rule for
 * the dropped text stored the same row again, so the row counts for both. A higher one is the key of a later equal row.
 */
function keyOf(
  context: Pick<Context, 'key' | 'sessionId'>, occurrences: KeyTable, stored: Pick<KeyTable, 'get'>, row: ContentRow,
  draft: Draft,
): RowKeys | undefined {
  const present = formKey(context, occurrences, row, draft, draft.input);
  if (present === undefined) return undefined;
  const source = sourceInput(row);
  // A row that loses nothing has one input, so it costs no second digest.
  const old = source === undefined || source === draft.input
    ? undefined : formKey(context, occurrences, row, draft, source);
  const oldSeq = old === undefined ? undefined : stored.get(old.uid);
  if (old === undefined || oldSeq === undefined) {
    present.count();
    return present;
  }
  old.count();
  const seq = stored.get(present.uid);
  if (seq === undefined || seq > oldSeq) return old;
  present.count();
  return { ...present, again: old.uid };
}

function count(counts: Counts, draft: Draft, encoded: number): void {
  if (draft.drop !== undefined) counts.dropped[draft.drop] += 1;
  if (draft.drop === 'results_without_call') counts.unknownEntries += 1;
  counts.dropped.encoded += encoded;
}

/** A content row with its draft, its time and its key. */
interface Keyed {
  readonly row: ContentRow;
  readonly draft: Draft;
  readonly ts: string;
  readonly estimated: boolean;
  readonly uid: string;
  /** The key of piece `piece` of a prompt, with the occurrence of the first piece. */
  readonly pieceUid: (piece: number) => Result<string>;
}

/** Add one event of a row to the batch, and give its seq. */
function addEvent(context: Context, run: Run, { row, draft, ts }: Keyed, made: Prepared, piece: number, uid: string): number {
  const seq = run.knownSeq + run.pending.events.length + 1;
  run.keys.set(uid, seq);
  run.pending.events.push({
    ts, kind: draft.kind, agent: agentOf(context, row.sub), tool: made.tool,
    tool_use_id: draft.callId === '' ? null : draft.callId, head: null, text: made.texts[piece] as string,
    truncated: made.whole.truncated && piece === made.texts.length - 1,
    redactions: piece === 0 ? made.whole.redactions : 0, source_uid: uid,
  });
  return seq;
}

function listFacts(run: Run, { draft, estimated }: Keyed, seqs: readonly number[]): void {
  if (draft.imported) run.pending.imported.push(...seqs);
  if (estimated) run.pending.estimated.push(...seqs);
}

/** A row whose first key is stored. Only a long prompt whose append was cut short can still lack pieces. */
async function storedRow(context: Context, run: Run, keyed: Keyed, first: number): Promise<Result<readonly number[]>> {
  const { draft } = keyed;
  const seqs = [first];
  const missing: (readonly [piece: number, uid: string])[] = [];
  const declared = (run.stored.side.state === 'known' ? run.stored.side.pieces.get(first) : undefined) ?? 0;
  for (let piece = 1; draft.rowType === 'prompt' && piece < PROMPT_PIECES_MAX; piece += 1) {
    const uid = keyed.pieceUid(piece);
    if (!uid.ok) return uid;
    const seq = run.keys.get(uid.value);
    if (seq !== undefined) seqs.push(seq);
    else if (piece < declared) missing.push([piece, uid.value]);
  }
  if (missing.length > 0 && draft.kind === 'system') {
    const made = await prepare(run.pending.redact, draft, run.redacted, context.names);
    if (!made.ok) return made;
    const added = missing.filter(([piece]) => piece < made.value.texts.length)
      .map(([piece, uid]) => addEvent(context, run, keyed, made.value, piece, uid));
    seqs.push(...added);
    // The writer cuts the facts of the side file at the last stored event, so the added pieces need theirs again.
    if (!run.full) listFacts(run, keyed, added);
  }
  // A read from the start states the facts again, so that a lost side file gets them back.
  if (run.full) {
    listFacts(run, keyed, seqs);
    if (draft.mark !== undefined) run.pending.prompts.push([first, Math.max(declared, seqs.length), draft.mark]);
    count(run.again, draft, encodedIn(draft).count);
  }
  for (const seq of seqs) {
    if (seq <= run.stored.known.lastSeq) run.matched.add(seq);
  }
  return ok(seqs);
}

async function newRow(context: Context, run: Run, keyed: Keyed): Promise<Result<readonly number[]>> {
  const { draft } = keyed;
  const made = await prepare(run.pending.redact, draft, run.redacted, context.names);
  if (!made.ok) return made;
  const seqs: number[] = [];
  for (let piece = 0; piece < made.value.texts.length; piece += 1) {
    const uid = keyed.pieceUid(piece);
    if (!uid.ok) return uid;
    seqs.push(addEvent(context, run, keyed, made.value, piece, uid.value));
  }
  listFacts(run, keyed, seqs);
  count(run.counts, draft, made.value.encoded);
  run.pending.rows += 1;
  if (draft.mark !== undefined) {
    run.pending.prompts.push([seqs[0] as number, seqs.length, draft.mark]);
    const digest = promptDigest(context.key, made.value.whole.text);
    if (digest !== undefined && context.digests.size < HELD_DIGESTS_MAX) context.digests.add(digest);
    if (digest !== undefined && isMessage(draft.mark, draft.imported) && run.heads.length < HELD_DIGESTS_MAX) {
      run.heads.push(digest);
    }
    if (draft.mark !== 'no') run.title ??= titleText(made.value.whole.text);
  }
  return ok(seqs);
}

/** The keys of the stored events of another session, none if the store does not have it. */
function keysOfSession({ p, maxKeys }: Context, sessionId: SessionId): Result<KeyTable> {
  const header = findHeader(p, sessionId);
  if (!header.ok) return header.error.code === 'NOT_FOUND' ? ok(createKeyTable()) : header;
  const paths = pathsForHeader(header.value);
  if (!paths.ok) return paths;
  const known = storedSourceKeys(p, paths.value, maxKeys, header.value.event_count);
  if (!known.ok) return known;
  return known.value === 'over' ? err('INPUT_TOO_LARGE') : ok(known.value.keys);
}

/** True if the stored original holds the row, by the key that the row has there. */
function originalHolds(context: Context, run: Run, row: ContentRow, draft: Draft): Result<boolean> {
  const { copyOf: sessionId, key } = context;
  if (sessionId === null) return ok(false);
  if (run.originalKeys === undefined) {
    const keys = keysOfSession(context, sessionId);
    if (!keys.ok) return keys;
    run.originalKeys = keys.value;
  }
  const uid = keyOf({ key, sessionId }, run.originalOccurrences, run.originalKeys, row, draft)?.uid;
  return ok(uid !== undefined && run.originalKeys.get(uid) !== undefined);
}

/** A row of a copy, and whether the row stands only in the copy. */
interface Compared {
  readonly draft: Draft;
  readonly onlyHere: boolean;
}

/**
 * A row that the stored original holds is not only in the copy. A reader that lost its original can not say which rows
 * are old: then a row that the original holds, and a row from before the copy began, is imported.
 */
function againstOriginal(context: Context, run: Run, row: ContentRow, draft: Draft): Result<Compared> {
  const onlyHere = row.onlyHere === true;
  // Only these two cases ask the original, so its events are read for no other session.
  if (row.away === true || !(context.recalled || (onlyHere && context.imports === 'not-held'))) {
    return ok({ draft, onlyHere });
  }
  const held = originalHolds(context, run, row, draft);
  if (!held.ok) return held;
  if (!context.recalled) return ok({ draft, onlyHere: !held.value });
  const given = row.time === null ? undefined : normalizeTime(row.time.at);
  const old = held.value || given === undefined || given < context.startedAt;
  return ok({ draft: old ? { ...draft, imported: true } : draft, onlyHere: !held.value });
}

/**
 * True for an imported row that a session takes as its own: its original does not hold it now, or it is stored here, so
 * that the read gives it no mark as undone. Such a row is not listed as imported: else the next read stores each row.
 */
function isOwn(context: Context, run: Run, row: ContentRow, { draft, onlyHere }: Compared): boolean {
  if (context.imports !== 'not-held' || !draft.imported) return false;
  if (onlyHere) return true;
  // The key of a row with a native id does not depend on the rows before it.
  if ((row.nativeId ?? '') === '') return false;
  return run.keys.get(keyOf(context, run.occurrences, run.keys, row, draft)?.uid ?? '') !== undefined;
}

/** Take one row into the batch. */
async function takeRow(context: Context, run: Run, row: FormRow): Promise<Result<void>> {
  if (run.rows.length >= MAX_ROWS) return err('INPUT_TOO_LARGE');
  const time = timeOf(run, row);
  let seqs: readonly number[] = [];
  let group: string | undefined;
  if (row.type === 'undone') run.rows.undo(row.from);
  else if (row.type === 'unknown') {
    const name = storedRowType(context.key, row.name, context.clean.get(row.name) === true);
    if (row.away !== true) countUnknown(run, name, row.position, row.bytes);
  } else {
    const compared = againstOriginal(context, run, row, draftOf(context, run, row));
    if (!compared.ok) return compared;
    const made = compared.value.draft;
    const draft = isOwn(context, run, row, compared.value) ? { ...made, imported: false } : made;
    // A skipped row gets no key, so it does not count for the equal rows of the session itself.
    if (row.away !== true && (!draft.imported || context.imports === 'all')) {
      const keys = keyOf(context, run.occurrences, run.keys, row, draft);
      if (keys === undefined) countUnknown(run, 'unwritable-input', run.rows.length, 0);
      else {
        const keyed: Keyed = { ...keys, ...time, row, draft };
        const first = run.keys.get(keyed.uid);
        const taken = first === undefined
          ? await newRow(context, run, keyed)
          : await storedRow(context, run, keyed, first);
        if (!taken.ok) return taken;
        seqs = taken.value;
        if (row.nativeId !== null && row.nativeId !== '') group = `${row.part}\n${draft.rowType}\n${row.nativeId}`;
      }
    }
  }
  run.rows.add(row.nativeId, group, seqs);
  return ok(undefined);
}

const storedReader = ({ side }: Stored): string | null => (side.state === 'known' ? side.reader : null);

/**
 * True if the version of the reader is stored only after the last batch. The side file is written before the events and
 * the offsets. So a stop between them must leave the old version, else the next read goes on from the old offsets and
 * never gives the new rows before them.
 */
const readerIsLate = ({ source }: Context, { stored }: Run): boolean =>
  stored.offsets !== undefined && stored.side.state !== 'later' && storedReader(stored) !== source.reader;

/** Store the version of the reader, after a read from the start wrote all its events and its offsets. */
function writeReader(context: Context, run: Run, last: CaptureBatch, side: SideBatch): Result<Stop | undefined> {
  const { p, source, options } = context;
  const written = writeBatch(p, {
    ...last, events: [], sourceBase: run.sourceBase,
    side: {
      ...side, read: 'resume', reader: source.reader, knownSeq: run.knownSeq, imported: [], estimated: [], prompts: [],
      unknown: [], dropped: emptyCounts().dropped,
    },
  }, options, options.consent);
  if (!written.ok) return written;
  const { outcome } = written.value;
  return ok(outcome === 'refused' || outcome === 'tombstoned' ? outcome : undefined);
}

function sideBatch(context: Context, run: Run, read: 'resume' | 'part' | 'last'): SideBatch {
  const { source, options } = context;
  const { session } = source;
  const { pending, stored, knownSeq } = run;
  // A seq above the last one of the record is a row of this batch.
  const listed = (seq: number): ListedRow => (seq > knownSeq ? seq - knownSeq - 1 : { seq });
  const ref = (seq: number): RowRef => (seq > knownSeq ? { index: seq - knownSeq - 1 } : { seq });
  // A read does not judge a stored row again. So the version of the table goes up only for a session with no stored
  // row. Else the stored one stays, and `redact --rerun` judges the rows again.
  const tools = stored.known.lastSeq === 0 ? toolTableOf(session.agent).version
    : stored.side.state === 'known' ? stored.side.tools : null;
  const facts = {
    knownSeq, agent: session.agent, way: session.way, native_id: run.nativeId ?? storedId(context, session.nativeId),
    product_version: session.productVersion, reader: readerIsLate(context, run) ? storedReader(stored) : source.reader,
    tools, copy_of: context.copyOf, parent: context.parent,
    notes: stored.side.state === 'known' ? stored.side.notes : options.notes ?? 'yes',
    imported: pending.imported.map(listed), estimated: pending.estimated.map(listed),
    prompts: pending.prompts.map(([first, pieces, mark]) => [listed(first), pieces, mark] as const),
    unknown: [...run.counts.unknown.values()], dropped: run.counts.dropped,
  };
  if (read !== 'last') return { ...facts, read };
  const marks = run.rows.marks(ref);
  return { ...facts, read, ...marks, undone: run.whole ? [...marks.undone, ...notGiven(run).map(ref)] : marks.undone };
}

/** The stored events that no row of this read gave. */
function notGiven({ matched, stored }: Run): readonly number[] {
  return Array.from({ length: stored.known.lastSeq }, (_, at) => at + 1).filter(seq => !matched.has(seq));
}

/** The offsets after the rows that are taken. One of the files holds the open calls of the session. */
function offsetsOf(run: Run): Result<SourceOffsets> {
  const pairs = snapshotOpenPairs(run.open);
  if (!pairs.ok) return pairs;
  const names = Object.keys(run.files).sort();
  const holder = names.includes('main') ? 'main' : names[0];
  if (holder === undefined) return err('BAD_INPUT');
  const held = { ...pairs.value, ...run.running.snapshot() };
  return ok({
    files: Object.fromEntries(names.map(name => [name, {
      ...run.files[name] as SourceFileOffset, open_tool_pairs: name === holder ? held : {},
    }])),
    unknown_entries: run.entries.unknown + run.counts.unknownEntries,
    oversize_entries: run.entries.oversize + run.counts.oversize,
  });
}

/** The header fields of a new session. The folder of the session is never stored. */
async function metaOf(context: Context, run: Run): Promise<Result<SessionMeta>> {
  const { header } = run.stored;
  if (header !== undefined) {
    const { cwd_rel, git_branch, head_start, started_at, title, cc_version, forked_from } = header;
    return ok({ cwd_rel, git_branch, head_start, started_at, title, cc_version, forked_from });
  }
  const { gitBranch } = context.source.session;
  const branch = gitBranch === null ? undefined : await run.pending.redact(gitBranch, BRANCH_CAP);
  if (branch !== undefined && !branch.ok) return branch;
  return ok({
    cwd_rel: '.', git_branch: branch === undefined ? null : branch.value.text, head_start: null,
    started_at: context.startedAt, title: run.title ?? '', cc_version: null, forked_from: null,
  });
}

/**
 * The tests of one write. A forget can end after the tests at the start, so each write asks again for the parent, and
 * the first write of a session also for the hold, under its lock (`allowed`). `stopAfter` then says if they, or the
 * write, end the ingest.
 */
function lockTests(target: Target, knownSeq: number, digests: readonly string[]) {
  const check: { below?: Result<boolean>; held?: Result<boolean> } = {};
  const allowed = (): boolean => {
    if (target.options.consent?.() === false) return false;
    check.below = isBelowForgotten(target);
    if (!check.below.ok || check.below.value) return false;
    if (knownSeq > 0) return true;
    check.held = isHeld(target, digests);
    return check.held.ok && !check.held.value;
  };
  const stopAfter = ({ outcome }: BatchResult): Result<Stop | undefined> => {
    if (check.below !== undefined) {
      if (!check.below.ok) return check.below;
      if (check.below.value) return refuse(target);
    }
    if (check.held !== undefined) {
      if (!check.held.ok) return check.held;
      if (check.held.value) return ok('held');
    }
    return ok(outcome === 'refused' || outcome === 'tombstoned' ? outcome : undefined);
  };
  return { allowed, stopAfter };
}

/** A function of its own, so that the held session keeps no value of the read. */
function heldSession(
  target: Target, batch: CaptureBatch, tests: ReturnType<typeof lockTests>,
  facts: Pick<IngestResult, 'fromStart' | 'digests'> & { readonly rows: number; readonly conflicts: number },
): HeldSession {
  const { sessionId, options } = target;
  const { rows, conflicts, fromStart, digests } = facts;
  const result = (outcome: IngestResult['outcome'], added: number) => ok({ outcome, sessionId, added, fromStart, digests });
  return {
    sessionId, conflicts: conflicts + 1, member: { batch, consent: tests.allowed },
    settle: written => {
      if (!written.ok) return written.error.code === 'CONCURRENT_CHANGE' ? ok(undefined) : written;
      const stop = tests.stopAfter(written.value);
      if (!stop.ok) return stop;
      if (stop.value !== undefined) return result(stop.value, 0);
      const { appended } = written.value;
      if (appended > 0) options.wrote?.(rows, true);
      return result('done', appended);
    },
  };
}

/** Write the batch, or hold it. `done` for the batch of the last chunk. `undefined` means that the read goes on. */
async function flush(
  context: Context, run: Run, read: 'resume' | 'part' | 'last', done: boolean,
): Promise<Result<Stop | undefined>> {
  const { p, options, sessionId } = context;
  const { pending, stored } = run;
  const events = pending.events.length;
  // A session that is not stored writes nothing before its first event.
  if (events === 0 && run.meta === undefined && stored.header === undefined) return ok(undefined);
  const facts = pending.imported.length + pending.estimated.length + pending.prompts.length;
  if (read === 'part' && events + facts === 0) return ok(undefined);
  if (run.knownSeq + events > context.maxKeys) return ok('over-limit');
  const source = offsetsOf(run);
  if (!source.ok) return source;
  const digest = sourceDigest(source.value);
  // A normal read with no new event, offset, count or open call changes nothing.
  if (read === 'resume' && events === 0 && digest === run.sourceBase) return ok(undefined);
  if (run.meta === undefined) {
    const meta = await metaOf(context, run);
    if (!meta.ok) return meta;
    run.meta = meta.value;
  }
  const side = sideBatch(context, run, read);
  const batch: CaptureBatch = {
    sessionId, meta: run.meta, events: pending.events, source: source.value, sourceBase: run.sourceBase, side,
    redaction: { rules: RULESET_ID, version: RULESET_VERSION }, headEnd: null, endedAt: null,
  };
  const target: Target = { p, options, sessionId, parent: context.parent };
  const tests = lockTests(target, run.knownSeq, [...run.tested ?? run.heads]);
  // Only the one batch of a whole read of a session with no stored event can share a write.
  if (context.share && done && !context.wrote && stored.known.lastSeq === 0 && events > 0 && read !== 'part'
    && !readerIsLate(context, run)) {
    context.held = heldSession(target, batch, tests, {
      rows: pending.rows, conflicts: context.conflicts, fromStart: context.fromStart, digests: [...context.digests],
    });
    return ok(undefined);
  }
  const ready = await options.beforeWrite?.();
  if (ready !== undefined && !ready.ok) return ready;
  context.wrote = true;
  const written = writeBatch(p, batch, options, tests.allowed);
  if (!written.ok) return written;
  const stop = tests.stopAfter(written.value);
  if (!stop.ok || stop.value !== undefined) return stop;
  context.added += written.value.appended;
  if (written.value.appended > 0) options.wrote?.(pending.rows, run.knownSeq === 0);
  run.knownSeq = written.value.eventCount;
  run.pending = emptyPending(options.runner);
  // Only a batch with offsets ends the counts of a normal read. A read from the start states totals with its last one.
  if (read !== 'part') run.sourceBase = digest;
  if (read === 'resume') {
    run.entries = { unknown: source.value.unknown_entries, oversize: source.value.oversize_entries };
    run.counts = emptyCounts();
  }
  return read === 'last' && readerIsLate(context, run) ? writeReader(context, run, batch, side) : ok(undefined);
}

async function takeChunk(context: Context, run: Run, chunk: FormChunk): Promise<Result<Stop | undefined>> {
  const { nativeId } = context.source.session;
  const names = [...Object.keys(chunk.files).flatMap(name => subOf(name) ?? []), ...chunk.rows.flatMap(namesIn)];
  const vetted = await vet(context, run, run.nativeId === undefined ? [nativeId, ...names] : names);
  if (!vetted.ok) return vetted;
  run.nativeId ??= storedId(context, nativeId);
  for (const [given, file] of Object.entries(chunk.files)) {
    const name = storedFileName(context, given);
    run.files[name] = { ...file, fingerprint: null, last_seq: run.files[name]?.last_seq ?? 0, open_tool_pairs: {} };
  }
  run.counts.oversize += chunk.oversize;
  for (const row of chunk.rows) {
    const size = 'text' in row ? Buffer.byteLength(row.text) : 0;
    const { events, bytes } = run.pending;
    // The pieces of one prompt stay in one batch.
    if (events.length + PROMPT_PIECES_MAX > MAX_BATCH_EVENTS || (events.length > 0 && bytes + size > MAX_BATCH_BYTES)) {
      const flushed = await flush(context, run, 'part', false);
      if (!flushed.ok || flushed.value !== undefined) return flushed;
    }
    const before = run.pending.events.length;
    const taken = await takeRow(context, run, row);
    if (!taken.ok) return taken;
    // A stored row adds nothing to the batch.
    if (run.pending.events.length > before) run.pending.bytes += size;
  }
  if (chunk.batchGoesOn === true && !chunk.done) return ok(undefined);
  run.whole = chunk.done && chunk.whole === true;
  return flush(context, run, !run.full ? 'resume' : chunk.done ? lastRead(run) : 'part', chunk.done);
}

/**
 * The kind of the last batch of a read from the start. A send of `add` can lack stored rows. Its counts then add to the
 * stored ones, else they are the counts of the whole session.
 */
function lastRead(run: Run): 'resume' | 'last' {
  if (run.again === run.counts) return 'last';
  if (run.matched.size < run.storedKeys) {
    const { offsets } = run.stored;
    run.entries = { unknown: offsets?.unknown_entries ?? 0, oversize: offsets?.oversize_entries ?? 0 };
    return 'resume';
  }
  const { dropped } = run.counts;
  for (const name of Object.keys(dropped) as (keyof typeof dropped)[]) dropped[name] += run.again.dropped[name];
  run.counts.unknownEntries += run.again.unknownEntries;
  return 'last';
}

function loadStored(context: Context): Result<Stored | 'over'> {
  const { p, sessionId, maxKeys } = context;
  const header = findHeader(p, sessionId);
  if (!header.ok) {
    if (header.error.code !== 'NOT_FOUND') return header;
    const known = { keys: createKeyTable(), lastSeq: 0 };
    return ok({ header: undefined, offsets: undefined, side: { state: 'unknown' }, known });
  }
  const paths = pathsForHeader(header.value);
  if (!paths.ok) return paths;
  // The offsets are read before the keys: an event of a later writer is then above them.
  const offsets = readSource(p, paths.value);
  if (!offsets.ok) return offsets;
  const known = storedSourceKeys(p, paths.value, maxKeys, header.value.event_count);
  if (!known.ok) return known;
  if (known.value === 'over') return ok('over');
  const side = readSideFile(p, paths.value);
  return side.ok ? ok({ header: header.value, offsets: offsets.value, side: readSideOf(side.value), known: known.value }) : side;
}

function readSideOf(record: SideRecord): ReadSide {
  if (record.state !== 'known') return record;
  const { reader, tools, notes, native_id, prompts } = record.side;
  return { state: 'known', reader, tools, notes, native_id, pieces: createPieceCounts(prompts, MAX_ROWS) };
}

/**
 * A lost side file, another reader version and a file that is stored under a hash need all rows again, so the offsets
 * are not used.
 */
function needsAllRows(context: Context, { offsets, side, known }: Stored): boolean {
  if (offsets === undefined || Object.keys(offsets.files).some(name => HASHED_SUB_FILE.test(name))) return true;
  if (side.state === 'unknown') return known.lastSeq > 0;
  return side.state === 'known' && side.reader !== context.source.reader;
}

function newRun(context: Context, stored: Stored, full: boolean): Run {
  const offsets = full ? undefined : stored.offsets;
  const covered = full ? 0 : coveredSeq(stored.offsets);
  // `add` reads from the start each time, but a send can hold only new lines: the open calls of the session stay.
  const adds = context.source.session.way === 'add';
  const pairs = Object.values((adds ? stored.offsets : offsets)?.files ?? {})
    .flatMap(file => Object.entries(file.open_tool_pairs));
  // The open calls, without the entries of running sessions: each has its own limit.
  const calls = pairs.filter(([key]) => !isTaskKey(key));
  const counts = emptyCounts();
  const { keys, lastSeq } = stored.known;
  return {
    full, stored, keys, storedKeys: keys.size, occurrences: keys.countByHash(covered),
    originalOccurrences: createKeyTable(),
    open: restoreOpenPairs(Object.fromEntries(calls)),
    running: createRunningSessions(context.source.session.agent, Object.fromEntries(pairs)),
    tools: createCallTools(context.key), rows: createSeenRows(context.key),
    files: { ...offsets?.files }, knownSeq: stored.known.lastSeq,
    lastTime: (full && !adds ? undefined : stored.header?.last_event_at) ?? context.startedAt,
    sourceBase: sourceDigest(stored.offsets),
    entries: { unknown: offsets?.unknown_entries ?? 0, oversize: offsets?.oversize_entries ?? 0 },
    counts, again: adds ? emptyCounts() : counts, matched: createSeqSet(lastSeq), whole: false,
    pending: emptyPending(context.options.runner), meta: undefined, title: undefined,
    nativeId: stored.side.state === 'known' ? stored.side.native_id : undefined, tested: undefined, heads: [],
    redacted: new Map(),
  };
}

/** The digests of the forgotten sessions that this session is tested against. A session that was let in has none. */
function forgottenFor(context: Target): Result<readonly (readonly string[])[]> {
  const held = readHeld(context.p);
  if (!held.ok) return held;
  return ok(held.value.letIn.has(context.sessionId) ? [] : held.value.forgotten);
}

function isHeld(context: Target, digests: readonly string[]): Result<boolean> {
  const forgotten = forgottenFor(context);
  return forgotten.ok ? ok(holdsForgotten(forgotten.value, digests)) : forgotten;
}

/**
 * The digests of the first messages of a session with no stored event, at most 20, from the text as the store would
 * hold it. It writes nothing.
 */
async function testedDigests(context: Context, run: Run, read: FormRead): Promise<Result<readonly string[]>> {
  const digests: string[] = [];
  for (let chunks = 0; chunks < MAX_CHUNKS; chunks += 1) {
    const chunk = read.next();
    if (!chunk.ok) return chunk;
    for (const row of chunk.value.rows) {
      if (row.type !== 'prompt' || row.away === true || !isMessage(markOf(context, row), row.imported)) continue;
      const draft = draftOf(context, run, row);
      const made = await prepare(run.pending.redact, draft, run.redacted);
      if (!made.ok) return made;
      run.redacted.set(encodedIn(draft).text, made.value.whole);
      const digest = promptDigest(context.key, made.value.whole.text);
      if (digest !== undefined && digests.push(digest) === HELD_DIGESTS_MAX) return ok(digests);
    }
    if (chunk.value.done) return ok(digests);
  }
  return err('INPUT_TOO_LARGE');
}

/**
 * What a send of `add` would do, from the keys of its rows. It writes nothing. A row with no native id is known by its
 * text and the count of equal rows before it, so new rows with such a row need the first stored row at the start.
 */
async function keysOfSend(
  context: Context, stored: Stored, read: FormRead,
): Promise<Result<{ readonly newRows: boolean; readonly unsafe: boolean }>> {
  const run = newRun(context, stored, true);
  let newRows = false;
  let unnamed = false;
  let first: boolean | undefined;
  for (let chunks = 0; chunks < MAX_CHUNKS; chunks += 1) {
    const chunk = read.next();
    if (!chunk.ok) return chunk;
    const vetted = await vet(context, run, chunk.value.rows.flatMap(namesIn));
    if (!vetted.ok) return vetted;
    for (const row of chunk.value.rows) {
      if (row.type === 'undone' || row.type === 'unknown') continue;
      const uid = keyOf(context, run.occurrences, run.keys, row, draftOf(context, run, row))?.uid;
      if (uid === undefined) continue;
      const seq = stored.known.keys.get(uid);
      first ??= seq === 1;
      newRows ||= seq === undefined;
      unnamed ||= row.nativeId === null || row.nativeId === '';
    }
    if (chunk.value.done) {
      return ok({ newRows, unsafe: stored.known.lastSeq > 0 && newRows && unnamed && first !== true });
    }
  }
  return err('INPUT_TOO_LARGE');
}

/** A row that changes what stored rows are. Only a read from the start can mark them. */
const changesStored = (row: FormRow): boolean => row.type === 'undone' || row.replaces !== null;

/** One read of the source. `restart` asks for a read from the start. */
async function readOnce(context: Context, forced: boolean): Promise<Result<Stop | 'restart'>> {
  const loaded = loadStored(context);
  if (!loaded.ok) return loaded;
  if (loaded.value === 'over') return ok('over-limit');
  const stored = loaded.value;
  const fromStart = forced || needsAllRows(context, stored);
  const open = (): Result<FormRead> => context.source.open(fromStart ? undefined : stored.offsets);
  let opened = open();
  if (!opened.ok) return opened;
  const run = newRun(context, stored, fromStart || opened.value.fromStart);
  context.fromStart = run.full;
  // Only a session with no stored event is held back, and before its first write.
  if (stored.known.lastSeq === 0) {
    const forgotten = forgottenFor(context);
    if (!forgotten.ok) return forgotten;
    if (forgotten.value.length > 0) {
      const tested = await testedDigests(context, run, opened.value);
      if (!tested.ok) return tested;
      if (holdsForgotten(forgotten.value, tested.value)) return ok('held');
      run.tested = tested.value;
      opened = open();
      if (!opened.ok) return opened;
    }
  }
  if (context.source.session.way === 'add') {
    // These tests run at each read, also after a conflict, so no send passes them with an old view of the store.
    const send = await keysOfSend(context, stored, opened.value);
    if (!send.ok) return send;
    if (send.value.unsafe) return ok('unsafe');
    const { newRows } = send.value;
    const admitted = context.options.admit?.({ newRows, newSession: stored.known.lastSeq === 0 }) ?? ok(true);
    if (!admitted.ok) return admitted;
    if (!admitted.value) return ok('not-admitted');
    opened = open();
    if (!opened.ok) return opened;
  }
  for (let chunks = 0; chunks < MAX_CHUNKS; chunks += 1) {
    const chunk = opened.value.next();
    if (!chunk.ok) return chunk;
    if (!run.full && chunk.value.rows.some(changesStored)) return ok('restart');
    const taken = await takeChunk(context, run, chunk.value);
    if (!taken.ok) return taken;
    if (taken.value !== undefined) return ok(taken.value);
    if (chunk.value.done) return ok('done');
  }
  return err('INPUT_TOO_LARGE');
}

/** Check the session at this boundary and derive what each batch needs. */
function contextOf(p: ProjectRef, source: FormSource, options: IngestOptions, share: boolean): Result<Context> {
  const { session, reader } = source;
  // Claude Code has its own parser.
  const named = session.way === 'add' ? isAddedAgent(session.agent) : isAgentKey(session.agent) && session.agent !== 'claude-code';
  if (!named || (reader !== null && storedVersion(reader) !== reader)) return err('BAD_INPUT');
  const sessionId = sessionIdFor(session.way, session.agent, session.nativeId);
  if (!sessionId.ok) return sessionId;
  const startedAt = normalizeTime(session.startedAt.at);
  if (startedAt === undefined) return err('BAD_INPUT');
  const state = readState(p);
  if (!state.ok) return state;
  const { copyOf, parent } = session;
  const original = copyOf === null ? undefined : sessionIdFor('reader', copyOf.agent, copyOf.nativeId);
  const starter = parent === null ? undefined : sessionIdFor(session.way, session.agent, parent);
  return ok({
    p, source, options, sessionId: sessionId.value, key: Buffer.from(state.value.hmac_key, 'hex'), startedAt,
    copyOf: original?.ok === true && original.value !== sessionId.value ? original.value : null, recalled: false,
    parent: starter?.ok === true && starter.value !== sessionId.value ? starter.value : null,
    imports: 'all', maxKeys: options.maxKeys ?? 1_000_000, added: 0, fromStart: false, digests: new Set(), clean: new Map(),
    names: new Map(),
    share, wrote: false, conflicts: options.conflicts ?? 0, held: undefined,
  });
}

const wasForgotten = (tombstones: readonly Tombstone[], id: SessionId): boolean =>
  tombstones.some(tombstone => tombstone.session_id === id && tombstone.reason === 'forget');

function isNotLetIn(context: Target): Result<boolean> {
  const held = readHeld(context.p);
  return held.ok ? ok(!held.value.letIn.has(context.sessionId)) : held;
}

/** True if the parent of this session was forgotten and the session is not let in. */
function isBelowForgotten(context: Target): Result<boolean> {
  const { p, parent } = context;
  if (parent === null) return ok(false);
  const tombstones = readTombstones(p);
  if (!tombstones.ok) return tombstones;
  return wasForgotten(tombstones.value, parent) ? isNotLetIn(context) : ok(false);
}

/** The session does not come into the store. Its own tombstone refuses the sessions below it too. */
function refuse(context: Target): Result<Stop> {
  const { p, sessionId, options } = context;
  if (options.consent?.() === false) return ok('refused');
  const written = refuseSession(p, sessionId, new Date().toISOString(), options);
  return written.ok ? ok('tombstoned') : written;
}

/** The side file of a stored session, or undefined if the store has no session or no readable side file. */
function storedSide({ p, sessionId }: Context): Result<SideFile | undefined> {
  const header = findHeader(p, sessionId);
  if (!header.ok) return header.error.code === 'NOT_FOUND' ? ok(undefined) : header;
  const paths = pathsForHeader(header.value);
  if (!paths.ok) return paths;
  const record = readSideFile(p, paths.value);
  return record.ok ? ok(record.value.state === 'known' ? record.value.side : undefined) : record;
}

/** True if the store holds no imported row of this session, also if it has no session or no readable side file. */
function holdsNoImported(context: Context): Result<boolean> {
  const side = storedSide(context);
  return side.ok ? ok((side.value?.imported.length ?? 0) === 0) : side;
}

/**
 * A reader can lose the original of a copy: its agent deleted it, or it can not be read. Then it names none, or another
 * copy, which can be one that the store does not know. Then the one that the side file of the session holds stays, and
 * the rules for copies work with it. A session from `add` names none.
 */
async function recallOriginal(context: Context, tombstones: readonly Tombstone[]): Promise<Result<void>> {
  const { p, copyOf, source } = context;
  if (source.session.way === 'add') return ok(undefined);
  if (copyOf !== null) {
    if (wasForgotten(tombstones, copyOf)) return ok(undefined);
    const header = findHeader(p, copyOf);
    if (header.ok) return ok(undefined);
    if (header.error.code !== 'NOT_FOUND') return header;
  }
  const side = storedSide(context);
  if (!side.ok) return side;
  const original = side.value?.copy_of ?? null;
  if (original === null || original === copyOf || original === context.sessionId) return ok(undefined);
  context.copyOf = original;
  context.recalled = true;
  return await context.options.beforeTests?.([original]) ?? ok(undefined);
}

/**
 * Which imported rows this session does not store: those that its stored original holds, or each one if the original
 * was forgotten and the session is not let in. A copy that stored them before its original came keeps storing them, so
 * that a read from the start counts them as equal rows again. A session from `archive add` stores all its rows.
 */
function importRule(context: Context, tombstones: readonly Tombstone[]): Result<ImportRule> {
  const { p, copyOf, source } = context;
  if (copyOf === null || source.session.way === 'add') return ok('all');
  if (wasForgotten(tombstones, copyOf)) {
    const out = isNotLetIn(context);
    return out.ok ? ok(out.value ? 'none' : 'all') : out;
  }
  const header = findHeader(p, copyOf);
  if (!header.ok) return header.error.code === 'NOT_FOUND' ? ok('all') : header;
  const none = holdsNoImported(context);
  return none.ok ? ok(none.value ? 'not-held' : 'all') : none;
}

async function ingest(
  p: ProjectRef, source: FormSource, options: IngestOptions, share: boolean,
): Promise<Result<IngestResult | HeldSession>> {
  const made = contextOf(p, source, options, share);
  if (!made.ok) return made;
  const context = made.value;
  const result = (outcome: IngestResult['outcome']): Result<IngestResult> => ok({
    outcome, sessionId: context.sessionId, added: context.added, fromStart: context.fromStart,
    digests: [...context.digests],
  });
  const linked = [context.sessionId, context.copyOf, context.parent].filter(id => id !== null);
  const waited = await options.beforeTests?.(linked);
  if (waited !== undefined && !waited.ok) return waited;
  const tombstones = readTombstones(p);
  if (!tombstones.ok) return tombstones;
  if (tombstones.value.some(tombstone => tombstone.session_id === context.sessionId)) return result('tombstoned');
  const below = isBelowForgotten(context);
  if (!below.ok) return below;
  if (below.value) {
    const stop = refuse(context);
    return stop.ok ? result(stop.value) : stop;
  }
  const recalled = await recallOriginal(context, tombstones.value);
  if (!recalled.ok) return recalled;
  const rule = importRule(context, tombstones.value);
  if (!rule.ok) return rule;
  context.imports = rule.value;

  let forced = false;
  // The first read, the retries and one change to a read from the start.
  for (let reads = 0; reads < MAX_CONFLICTS + 2 && context.conflicts <= MAX_CONFLICTS; reads += 1) {
    const done = await readOnce(context, forced);
    if (!done.ok) {
      if (done.error.code !== 'CONCURRENT_CHANGE') return done;
      context.conflicts += 1;
    } else if (done.value === 'restart') {
      forced = true;
    } else {
      return context.held === undefined ? result(done.value) : ok(context.held);
    }
  }
  return result('next-wake');
}

/**
 * Read a session of another agent and write its new rows. It needs the HMAC key of `state.json`, which
 * `repairAtStart` stores, and it never makes one. It takes no lock: `writeBatch` takes it for each batch.
 */
export async function ingestSession(p: ProjectRef, source: FormSource, options: IngestOptions): Promise<Result<IngestResult>> {
  const done = await ingest(p, source, options, false);
  if (!done.ok) return done;
  return 'member' in done.value ? err('INTERNAL') : ok(done.value);
}

/**
 * As `ingestSession`, but the write of a session with no stored event that is one batch is not done: it is returned,
 * for `writeGroup`.
 */
export function ingestToShare(
  p: ProjectRef, source: FormSource, options: IngestOptions,
): Promise<Result<IngestResult | HeldSession>> {
  return ingest(p, source, options, true);
}

/** A stored event as a replay of its source gives it again. */
export interface ReplayedRow {
  /** The whole redacted text of the row. A long prompt is not split yet. */
  readonly fresh: RedactedText;
  /** True if the ingest splits the row into pieces, so the whole text is not the text of one event. */
  readonly split: boolean;
  /** True if the rule for secret files drops the text of this tool row, or the output of this call. */
  readonly hit: boolean;
}

export interface Replay {
  /** The stored events as the source gives them now, by their key. */
  readonly rows: ReadonlyMap<string, ReplayedRow>;
  /** The entries of running sessions in `open_tool_pairs` whose later output the rule drops. */
  readonly dropped: ReadonlySet<string>;
}

export interface ReplayRequest {
  readonly paths: SessionPaths;
  readonly sessionId: SessionId;
  readonly source: FormSource;
  /** True if the session does not store its imported rows. */
  readonly skipImported: boolean;
  readonly redact: Redact;
  /** Asked before each read of the source. */
  readonly canRead: () => boolean;
  /** The limits of the replay: the characters of its rows, and the chunks of the source. */
  readonly maxChars: number;
  readonly maxChunks: number;
}

/**
 * Read a source from its start and give each stored event its uncut text, with the redaction, the tool rule, the
 * markers and the split of the ingest. A row counts only if its event key is equal to a stored one. A source of
 * another session, a source that can not be read or is over a limit, and the end of the consent give nothing.
 */
export async function replayForm(p: ProjectRef, request: ReplayRequest): Promise<Replay | undefined> {
  const { source, sessionId, canRead } = request;
  const { way, agent, nativeId } = source.session;
  const own = sessionIdFor(way, agent, nativeId);
  if (!own.ok || own.value !== sessionId) return undefined;
  const state = readState(p);
  const known = storedSourceKeys(p, request.paths);
  if (!state.ok || !known.ok || known.value === 'over' || !canRead()) return undefined;
  const { keys } = known.value;
  const read = source.open(undefined);
  if (!read.ok) return undefined;
  const key = Buffer.from(state.value.hmac_key, 'hex');
  const context = { key, sessionId, source, clean: new Map<string, boolean>() };
  const run = {
    open: restoreOpenPairs({}), running: createRunningSessions(agent, {}), tools: createCallTools(key),
    occurrences: createKeyTable(),
  };
  const rows = new Map<string, ReplayedRow>();
  let chars = 0;
  for (let chunks = 0; chunks < request.maxChunks; chunks += 1) {
    if (!canRead()) return undefined;
    const chunk = read.value.next();
    if (!chunk.ok) return undefined;
    for (const row of chunk.value.rows) {
      if (row.type === 'undone' || row.type === 'unknown') continue;
      const draft = draftOf(context, run, row);
      // A row with a native id can be one that only this copy holds, and its key alone says if it is stored.
      if (draft.imported && request.skipImported && (row.nativeId ?? '') === '') continue;
      const found = keyOf(context, run.occurrences, keys, row, draft);
      const stored = [found?.uid, found?.again].filter(uid => uid !== undefined && keys.has(uid)) as string[];
      if (stored.length === 0) continue;
      const made = await prepare(request.redact, draft);
      if (!made.ok) return undefined;
      const { whole, texts } = made.value;
      // A text that no thread could redact keeps its stored text. A dropped row is dropped also then.
      if (!draft.hit && whole.text === REDACTION_DROP.text) continue;
      chars += whole.text.length;
      if (chars > request.maxChars) return undefined;
      for (const uid of stored) rows.set(uid, { fresh: whole, split: texts.length > 1, hit: draft.hit || draft.closes });
    }
    if (chunk.value.done) {
      const dropped = Object.entries(run.running.snapshot()).flatMap(([key, hit]) => (hit ? [key] : []));
      return { rows, dropped: new Set(dropped) };
    }
  }
  return undefined;
}
