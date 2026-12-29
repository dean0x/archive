import { basename, dirname, join } from 'node:path';
import { err, ok, parseEvent, parseFeedbackEvent, parseProject } from '@internal/contract';
import type {
  ArchiveEvent, ErrorCode, FeedbackEvent, ProjectRef, Result, SessionHeader, SessionId, SideFile, SourceOffsets,
} from '@internal/contract';
import { isOtherAgent } from '../agents/copies.js';
import type { FormSource } from '../agents/form.js';
import { refitPieces, replayForm } from '../agents/ingest.js';
import type { Replay, ReplayedRow } from '../agents/ingest.js';
import { UNKNOWN_USE, toolTableOf, toolUseOf } from '../agents/tools.js';
import type { ToolUse } from '../agents/tools.js';
import { acceptedSourceFolders } from '../capture/backfill.js';
import { locateSession } from '../capture/session-source.js';
import { sourceRoot } from '../capture/source-root.js';
import type { RootCache } from '../capture/source-root.js';
import { MAX_RUNNERS } from '../capture/worker.js';
import { MAINTENANCE_HOLD_MS } from '../deadline.js';
import { appendPrivate, atomicWrite, createPrivate, removePrivate, renamePrivate, stagingName } from '../fsx.js';
import { PROJECT_PATH, guardPath, storePath } from '../guards.js';
import { prepareAndPublishAsync, rebuildIndex, runMaintenanceAsync, sampleGenerations } from '../index/generation.js';
import type { GenerationStep, Sample } from '../index/generation.js';
import type { MaintenanceHold } from '../index/rebuild.js';
import { REMOTE_CAP } from '../install/data-folder.js';
import { withLock } from '../lock.js';
import { BRANCH_CAP, CONTROL, CWD_CAP, TITLE_CHARS, capFor, parseSession, redactorOf } from '../parser/session.js';
import type { Redact, SessionSource } from '../parser/session.js';
import { readSideFile, writeSideTools } from '../store/agent-file.js';
import { findHeader, scanAllHeaders, writeHeader } from '../store/headers.js';
import { readJsonRecord, scanEventsFile, scanEventsFrom, scanJsonl } from '../store/jsonl.js';
import { FEEDBACK_PATH, pathsForHeader } from '../store/paths.js';
import type { SessionPaths } from '../store/paths.js';
import { removeMaintenanceTemps } from '../store/repair.js';
import { readSource, writeSource } from '../store/sources.js';
import { raiseRecordGeneration, readState, writeState } from '../store/state.js';
import { readTombstones } from '../store/tombstones.js';
import { LOCK_WAIT_MS } from '../store/writer.js';
import { createLateOutput, createRunningSessions } from './late-output.js';
import type { LateOutput, RunningSessions } from './late-output.js';
import { RULESET_ID, RULESET_VERSION } from './rules.js';
import { REDACTION_DROP, createRedactionRunner } from './runner.js';
import type { RedactedText, RedactionRunner, ThreadRunner } from './runner.js';
import { LISTED_FILE_DROP, judgeStoredAgentUse, judgeStoredToolUse } from './secret-files.js';

/** Events or feedback lines that are read, redacted and written in one step. */
export const RERUN_PAGE = 500;
/** A source with more text than this is not used for the replay: the stored text is redacted again instead. */
export const MAX_REPLAY_CHARS = 64 * 1024 * 1024;
const MAX_REPLAY_BATCHES = 50_000;
const MAX_PAGES = 100_000;
const NOTE_CAP = 500;
const PROJECT_MAX_BYTES = 64 * 1024;

/** The points of a rerun where a test observes the disk or stops the run, besides the index generation steps. */
export type RerunStep = GenerationStep | 'events' | 'headers' | 'feedback' | 'remote' | 'floor';

export interface Ruleset {
  readonly rules: string;
  readonly version: number;
}

/** The sources of a session as they are now. An error means that none exists, and the stored text stays the input. */
export type SourceLocator = (sessionId: SessionId, canRead?: () => boolean) => Result<readonly SessionSource[]>;

/** The source of a session of another agent. An error means that none exists, and the stored text stays the input. */
export type FormSourceLocator = (sessionId: SessionId, canRead?: () => boolean) => Result<FormSource>;

export interface RerunOptions {
  /** The rule set that the pass applies. The default is the current one. */
  readonly ruleset?: Ruleset;
  /** Makes the redaction runners. A spent runner is replaced, at most `MAX_RUNNERS` times in all. */
  readonly makeRunner?: () => ThreadRunner;
  /** Where the uncut text is. Without it, the stored text is redacted again. */
  readonly sources?: SourceLocator;
  /** Where the uncut text of a session of another agent is. */
  readonly formSources?: FormSourceLocator;
  /** Check the current consent or stand-alone mode before a source read. */
  readonly sourceGuard?: { readonly managed: boolean; readonly current: () => boolean };
  /** The clock of the hold deadline. */
  readonly clock?: () => number;
  /** Called before each step. */
  readonly onStep?: (step: RerunStep) => void;
}

export interface RerunReport {
  /** Sessions that the pass rewrote and whose floor it raised. */
  readonly sessions: number;
  /** Sessions that were already at the version of the rule set, and of the tool table of their agent. */
  readonly current: number;
  /** True if the pass rewrote the strings outside sessions: the feedback notes and the remote. */
  readonly strings: boolean;
  /** The index generation that the pass published, or null if it needed none. */
  readonly generation: number | null;
  /** Whether the run can still use source transcripts. */
  readonly sourceMode: 'source' | 'stored';
  /**
   * The sessions of other agents with tool calls that the pass could not judge, because their stored text was cut.
   * The results of those calls stay. Absent if there is none.
   */
  readonly cut?: readonly CutCalls[];
  /**
   * The sessions whose events the pass left as they are, because their offsets file can not be read. Their floor stays,
   * so a later run does them. Absent if there is none.
   */
  readonly unreadable?: readonly SessionId[];
}

export interface CutCalls {
  readonly sessionId: SessionId;
  readonly calls: number;
}

/** The sources of a session from the environment of the caller: the Claude Code folder that its variables name. */
export function sourceLocator(p: ProjectRef, env: NodeJS.ProcessEnv): SourceLocator {
  const root = sourceRoot(env);
  const cache: RootCache = new Map();
  let folders: Result<readonly string[]> | undefined;
  return (sessionId, canRead) => {
    if (!root.ok) return root;
    folders ??= acceptedSourceFolders(p, root.value);
    if (!folders.ok) return folders;
    const located = locateSession(p, root.value, folders.value, sessionId, cache, { canRead });
    return located.ok ? ok([located.value.main, ...located.value.subagents]) : located;
  };
}

interface Runners {
  /** The runner for the next text. A spent runner is replaced until the budget of runners is used up. */
  next(): RedactionRunner;
  close(): void;
}

function runnerPool(make: () => ThreadRunner): Runners {
  let current: ThreadRunner | undefined;
  let left = MAX_RUNNERS;
  return {
    next: () => {
      if (current !== undefined && (!current.spent() || left <= 0)) return current;
      current?.close();
      left -= 1;
      current = make();
      return current;
    },
    close: () => current?.close(),
  };
}

/**
 * Redact each text with the runner that the pool holds at that moment. The redactor of a parse remembers a failure and
 * then turns every later `IO_ERROR` into the marker. Here each text gets a new redactor, so a text that no thread could
 * try stops the run with `IO_ERROR`: the marker goes only to a text that a thread tried and failed, never over the
 * stored text because its runner is spent.
 */
function redactorOfPool(runners: Runners): Redact {
  return (text, cap) => redactorOf(runners.next())(text, cap);
}

interface Context {
  readonly p: ProjectRef;
  readonly hold: MaintenanceHold;
  readonly ruleset: Ruleset;
  readonly runners: Runners;
  sources: SourceLocator | undefined;
  formSources: FormSourceLocator | undefined;
  readonly options: RerunOptions;
}

/** Once the consent ends, the run has no source any more. */
function checkConsent(context: Context): void {
  if (context.sources === undefined && context.formSources === undefined) return;
  if (context.options.sourceGuard?.current() !== false) return;
  context.sources = undefined;
  context.formSources = undefined;
}

function sourcesFor(context: Context): SourceLocator | undefined {
  checkConsent(context);
  return context.sources;
}

function formSourcesFor(context: Context): FormSourceLocator | undefined {
  checkConsent(context);
  return context.formSources;
}

const step = (context: Context, name: RerunStep): void => context.options.onStep?.(name);
const holdClock = (context: Context) => (context.options.clock === undefined ? undefined : { clock: context.options.clock });
const lockedBy = <T>(context: Context, fn: () => Result<T>): Result<T> =>
  withLock(context.p, LOCK_WAIT_MS, MAINTENANCE_HOLD_MS, fn, holdClock(context));

/** A temp file next to its target, made empty and private, for the new bytes of the target. */
function newTemp(p: ProjectRef, target: string): Result<string> {
  const name = stagingName(basename(target));
  if (!name.ok) return name;
  const temp = join(dirname(target), name.value);
  const guard = guardPath(p, temp, 'write');
  if (!guard.ok) return guard;
  const created = createPrivate(storePath(p, temp), '');
  return created.ok ? ok(temp) : created;
}

function discardTemp(p: ProjectRef, temp: string): void {
  if (guardPath(p, temp, 'write').ok) removePrivate(storePath(p, temp));
}

interface Page<T> {
  readonly items: readonly T[];
  /** The byte offset after the last item. */
  readonly end: number;
}

/** Read up to a page of records with a scan that reports the offset after each line. */
function readPage<T>(scan: (visit: (value: T, end: number) => Result<boolean>) => Result<void>, offset: number): Result<Page<T>> {
  const items: T[] = [];
  let end = offset;
  const scanned = scan((value, after) => {
    items.push(value);
    end = after;
    return ok(items.length < RERUN_PAGE);
  });
  return scanned.ok ? ok({ items, end }) : scanned;
}

interface LogRewrite<T> {
  /** The page of records that starts at a byte offset. */
  readonly page: (offset: number) => Result<Page<T>>;
  /** The new line of a record, with its newline. Empty if the line comes with a later record. */
  readonly line: (item: T) => Promise<Result<string>>;
  /** The lines that `line` still holds at the end of the log. */
  readonly end?: () => Promise<Result<string>>;
}

/**
 * Write the new lines of a log into a temp file next to it, page by page, so a large log is never whole in memory.
 * A log that does not exist gives no temp file. A failure removes the temp file.
 */
async function rewriteLog<T>(p: ProjectRef, target: string, log: LogRewrite<T>): Promise<Result<string | undefined>> {
  const guard = guardPath(p, target, 'write');
  if (!guard.ok) return guard;
  let temp: string | undefined;
  const abandon = (failure: Result<never>): Result<never> => {
    if (temp !== undefined) discardTemp(p, temp);
    return failure;
  };
  const finish = async (): Promise<Result<string | undefined>> => {
    if (temp === undefined || log.end === undefined) return ok(temp);
    const rest = await log.end();
    if (!rest.ok) return abandon(rest);
    const appended = appendPrivate(storePath(p, temp), rest.value);
    return appended.ok ? ok(temp) : abandon(appended);
  };
  let offset = 0;
  for (let pages = 0; pages < MAX_PAGES; pages += 1) {
    const read = log.page(offset);
    if (!read.ok) return read.error.code === 'NOT_FOUND' && temp === undefined ? ok(undefined) : abandon(read);
    const { items, end } = read.value;
    if (items.length === 0) return finish();
    if (temp === undefined) {
      const made = newTemp(p, target);
      if (!made.ok) return made;
      temp = made.value;
    }
    let text = '';
    for (const item of items) {
      const line = await log.line(item);
      if (!line.ok) return abandon(line);
      text += line.value;
    }
    const appended = appendPrivate(storePath(p, temp), text);
    if (!appended.ok) return abandon(appended);
    offset = end;
    if (items.length < RERUN_PAGE) return finish();
  }
  // The bound ended the loop with records left: a cut copy must never replace the log.
  return abandon(err('INPUT_TOO_LARGE'));
}

/** The text of an event as the pass leaves it, with the flags that go with it. */
type Fresh = Pick<RedactedText, 'text' | 'truncated' | 'redactions'>;

interface Replayed {
  readonly ts: string;
  readonly fresh: Fresh;
  readonly argsKey: string | undefined;
}

interface ReplayedSources {
  readonly rows: ReadonlyMap<string, Replayed>;
  /** The calls and the background tasks whose output the current rules drop, by their key in `open_tool_pairs`. */
  readonly dropped: ReadonlySet<string>;
}

const replayKey = (uid: string, ts: string, managed: boolean): string => managed ? `${uid}\0${ts}` : uid;

/**
 * Replay the sources of a session with the current rules (contract 7.3): the source has the uncut text. The rows map
 * each `source_uid` to its new text. A source that is gone, cannot be read, or is too large for the replay gives
 * none, and the stored text is the input then. It also gives none if consent ends before the last part is read.
 */
async function replaySources(context: Context, sessionId: SessionId): Promise<ReplayedSources | undefined> {
  const canRead = () => sourcesFor(context) !== undefined;
  const located = sourcesFor(context)?.(sessionId, canRead);
  if (located === undefined || !located.ok || located.value.length === 0) return undefined;
  const replayed = new Map<string, Replayed>();
  const dropped = new Set<string>();
  const managed = context.options.sourceGuard?.managed === true;
  const splits = new Map<string, string>();
  let chars = 0;
  let offsets: SourceOffsets | undefined;
  for (let batch = 0; batch < MAX_REPLAY_BATCHES; batch += 1) {
    splits.clear();
    const parsed = await parseSession({
      p: context.p, sessionId, sources: located.value, head: null, endedAt: null, runner: context.runners.next(),
      replay: { offsets, canRead, onCommandSplit: (uid, argsUid) => splits.set(uid, argsUid) },
    });
    if (!parsed.ok) return undefined;
    const { batch: parsedBatch, done } = parsed.value;
    for (const event of parsedBatch?.events ?? []) {
      chars += event.text.length;
      if (chars > MAX_REPLAY_CHARS) return undefined;
      // The source can already hold the result of a call that is still open in the archive.
      if (event.text === LISTED_FILE_DROP && event.tool_use_id !== null) dropped.add(event.tool_use_id);
      // The parse gives the marker to a text that no thread tried, too. Such a text keeps its stored text, redacted again.
      if (event.text === REDACTION_DROP.text) continue;
      const { text, truncated, redactions, source_uid, ts } = event;
      const argsUid = splits.get(source_uid);
      const argsKey = argsUid === undefined ? undefined : replayKey(argsUid, ts, managed);
      replayed.set(source_uid, { ts, fresh: { text, truncated, redactions }, argsKey });
    }
    for (const file of Object.values(parsedBatch?.source.files ?? {})) {
      for (const id of hitsOf(file.open_tool_pairs)) dropped.add(id);
    }
    if (done) return { rows: replayed, dropped };
    // A batch that is not the last must move the offsets on, else the loop would not end.
    if (parsedBatch === undefined) return undefined;
    offsets = parsedBatch.source;
  }
  return undefined;
}

/** The keys of the pairs whose output must be dropped. */
const hitsOf = (pairs: Readonly<Record<string, boolean>>): readonly string[] =>
  Object.entries(pairs).flatMap(([id, hit]) => (hit ? [id] : []));

/** What the stored events before this one say: the judged calls by agent and id, and the background tasks by agent. */
interface StoredRule {
  readonly calls: Map<string, boolean>;
  readonly tasks: Map<ArchiveEvent['agent'], LateOutput>;
  /** The calls and the tasks that are a hit, by their key in `open_tool_pairs`. */
  readonly dropped: Set<string>;
}

/** Apply rule 7 to a stored event. The events come in their order, so a tool use comes before its result. */
function judgeStored({ calls, tasks, dropped: hits }: StoredRule, event: ArchiveEvent): ArchiveEvent {
  const late = tasks.get(event.agent) ?? createLateOutput({});
  tasks.set(event.agent, late);
  const dropped: ArchiveEvent = { ...event, text: LISTED_FILE_DROP, truncated: false };
  if (event.kind === 'system') return late.isDroppedNotice(event.text) ? dropped : event;
  if (event.tool_use_id === null) return event;
  const key = `${event.agent}:${event.tool_use_id}`;
  if (event.kind === 'tool_use' && event.tool !== null) {
    const verdict = judgeStoredToolUse(event.tool, event.text);
    const hit = verdict.hit || late.isDropped(event.tool, event.text) || calls.get(key) === true;
    calls.set(key, hit);
    if (hit) hits.add(event.tool_use_id);
    return verdict.hit ? { ...event, text: JSON.stringify(verdict.input) } : event;
  }
  if (event.kind !== 'tool_result') return event;
  // The judgement stays, because an older store can hold a result two times.
  const hit = calls.get(key);
  if (hit !== undefined) {
    late.learn(event.text, undefined, hit);
    if (hit) for (const id of hitsOf(late.snapshot())) hits.add(id);
  }
  return hit === true ? dropped : event;
}

/** One event with its text as the replay or the stored text, redacted again, gives it. Seq, time and links stay. */
async function rewriteEvent(redact: Redact, event: ArchiveEvent, fresh: Fresh | undefined): Promise<Result<string>> {
  let next: Fresh;
  if (fresh !== undefined) {
    next = fresh;
  } else {
    const redacted = await redact(event.text, capFor(event.kind));
    if (!redacted.ok) return redacted;
    next = {
      text: redacted.value.text, truncated: event.truncated || redacted.value.truncated,
      redactions: event.redactions + redacted.value.redactions,
    };
  }
  const parsed = parseEvent({ ...event, ...next });
  return parsed.ok ? ok(`${JSON.stringify(parsed.value)}\n`) : err('IO_ERROR');
}

interface Built {
  readonly temp: string;
  readonly target: string;
}

/** What the pass does to the events of one session, which come in their order. */
interface Pass extends Required<Pick<LogRewrite<ArchiveEvent>, 'line'>>, Pick<LogRewrite<ArchiveEvent>, 'end'> {
  /** The calls and the background tasks whose output goes, by their key in `open_tool_pairs`. */
  readonly dropped: ReadonlySet<string>;
  /** The calls of another agent that the pass could not judge, after the last event. */
  readonly cut: () => number;
}

interface BuiltEvents extends Built {
  readonly paths: SessionPaths;
  readonly dropped: ReadonlySet<string>;
  readonly cut: number;
}

/** Find split args with no stored event. Keep only the keys of args that the replay moved. */
function missingCommandArgs(
  p: ProjectRef, target: string, replayed: ReadonlyMap<string, Replayed> | undefined, managed: boolean,
): Result<ReadonlySet<string>> {
  const missing = new Set<string>();
  for (const { argsKey } of replayed?.values() ?? []) {
    if (argsKey !== undefined) missing.add(argsKey);
  }
  if (missing.size === 0) return ok(missing);
  const scanned = scanEventsFile(p, target, event => {
    missing.delete(replayKey(event.source_uid, event.ts, managed));
    return ok(missing.size > 0);
  });
  return scanned.ok || scanned.error.code === 'NOT_FOUND' ? ok(missing) : scanned;
}

/** The pass of a session of Claude Code. */
async function claudePass(context: Context, sessionId: SessionId, target: string): Promise<Result<Pass>> {
  const { p } = context;
  const replayed = await replaySources(context, sessionId);
  const managed = context.options.sourceGuard?.managed === true;
  const missing = missingCommandArgs(p, target, replayed?.rows, managed);
  if (!missing.ok) return missing;
  const freshOf = (event: ArchiveEvent): Fresh | undefined => {
    const found = replayed?.rows.get(event.source_uid);
    // In managed mode, an entry with another time is not the entry that the archive stored.
    if (found === undefined || (managed && found.ts !== event.ts)) return undefined;
    // The older parser stored the args in the original blocks. Keep their text if there is no separate args event.
    return found.argsKey !== undefined && missing.value.has(found.argsKey) ? undefined : found.fresh;
  };
  const redact = redactorOfPool(context.runners);
  const rule: StoredRule = { calls: new Map(), tasks: new Map(), dropped: new Set(replayed?.dropped) };
  return ok({
    line: event => rewriteEvent(redact, judgeStored(rule, event), freshOf(event)), dropped: rule.dropped, cut: () => 0,
  });
}

/** The side file of a session of another agent. A missing, damaged or later file gives nothing: no known agent. */
function sideOfSession(p: ProjectRef, paths: SessionPaths): Result<SideFile | undefined> {
  const record = readSideFile(p, paths);
  return record.ok ? ok(record.value.state === 'known' ? record.value.side : undefined) : record;
}

/** The stored events of a session of another agent as its source gives them now, or nothing. */
async function replaySource(
  context: Context, sessionId: SessionId, paths: SessionPaths, side: SideFile,
): Promise<Replay | undefined> {
  const canRead = () => formSourcesFor(context) !== undefined;
  const located = formSourcesFor(context)?.(sessionId, canRead);
  if (located === undefined || !located.ok) return undefined;
  return replayForm(context.p, {
    paths, sessionId, source: located.value, canRead,
    // A session with no imported range holds none of the imported rows of its source.
    skipImported: side.imported.length === 0,
    redact: redactorOfPool(context.runners), maxChars: MAX_REPLAY_CHARS, maxChunks: MAX_REPLAY_BATCHES,
  });
}

interface Judged {
  readonly event: ArchiveEvent;
  readonly fresh: Fresh | undefined;
  /** True for a call that could not be judged, because its stored text was cut. */
  readonly cut: boolean;
}

/** How the pass judges a stored call of one session, with what its earlier events said. */
interface AgentRule {
  readonly useOf: (tool: string, input: unknown) => ToolUse;
  readonly running: RunningSessions;
  /** The calls and the running sessions whose output goes, by their key in `open_tool_pairs`. */
  readonly hits: Set<string>;
}

/**
 * Apply the rule for secret files to a stored event of another agent. The verdict on a call that the source gives
 * counts, because the source has the whole input. A hit on a call id drops each copy of its output, and each later
 * output of a command that it left running.
 */
function judgeAgentStored(
  { useOf, running, hits }: AgentRule, event: ArchiveEvent, row: ReplayedRow | undefined,
): Judged {
  const id = event.tool_use_id;
  const fresh = row === undefined || row.split ? undefined : row.fresh;
  const kept = { event, fresh, cut: false };
  if (row?.hit === true && id !== null) hits.add(id);
  if (event.kind === 'tool_result') {
    if (id === null) return kept;
    // The header of a stored result names the session of its command.
    running.learn(event.text, hits.has(id));
    if (!hits.has(id)) return kept;
    return { event: { ...event, text: LISTED_FILE_DROP, truncated: false }, fresh: undefined, cut: false };
  }
  const { tool } = event;
  if (event.kind !== 'tool_use' || tool === null) return kept;
  if (row !== undefined) {
    running.drops(tool, event.text, row.hit);
    return kept;
  }
  const verdict = judgeStoredAgentUse(input => useOf(tool, input), event.text);
  const closes = running.drops(tool, event.text, verdict.hit);
  if (closes && id !== null) hits.add(id);
  if (!verdict.hit) return { event, fresh: undefined, cut: !closes && event.truncated };
  const text = typeof verdict.input === 'string' ? verdict.input : JSON.stringify(verdict.input);
  return { event: { ...event, text }, fresh: undefined, cut: false };
}

/**
 * The new lines of the pieces of one prompt. The rules read the joined text, so they find a secret over a border. The
 * new text goes back into the same events.
 */
async function rewritePieces(
  redact: Redact, pieces: readonly ArchiveEvent[], replayed: Fresh | undefined,
): Promise<Result<string>> {
  const texts = pieces.map(piece => piece.text);
  let whole = replayed;
  if (whole === undefined) {
    const redacted = await redact(texts.join(''), pieces.length * capFor('system'));
    if (!redacted.ok) return redacted;
    whole = {
      text: redacted.value.text,
      truncated: redacted.value.truncated || pieces.some(piece => piece.truncated),
      redactions: pieces.reduce((sum, piece) => sum + piece.redactions, redacted.value.redactions),
    };
  }
  const fitted = refitPieces(texts, whole.text);
  let lines = '';
  for (const [i, piece] of pieces.entries()) {
    const line = await rewriteEvent(redact, piece, {
      text: fitted.pieces[i] as string, truncated: i === pieces.length - 1 && (whole.truncated || fitted.cut),
      redactions: i === 0 ? whole.redactions : 0,
    });
    if (!line.ok) return line;
    lines += line.value;
  }
  return ok(lines);
}

/** True if an event is the next piece of the prompt that `last` is a piece of. */
const isNextPiece = (last: ArchiveEvent, event: ArchiveEvent): boolean =>
  event.seq === last.seq + 1 && event.kind === 'system' && event.tool_use_id === null && event.agent === last.agent &&
  event.ts === last.ts;

/** The pieces of one prompt that were read so far. */
interface Held {
  readonly size: number;
  readonly pieces: [ArchiveEvent, ...ArchiveEvent[]];
}

/** The pass of a session of another agent. */
async function agentPass(context: Context, sessionId: SessionId, paths: SessionPaths): Promise<Result<Pass>> {
  const found = sideOfSession(context.p, paths);
  if (!found.ok) return found;
  const side = found.value;
  const replayed = side === undefined ? undefined : await replaySource(context, sessionId, paths, side);
  // With no known agent, and for `archive add`, each call is in the strict class.
  const useOf = (tool: string, input: unknown): ToolUse =>
    (side === undefined || side.way === 'add' ? UNKNOWN_USE : toolUseOf(side.agent, tool, input));
  // For each prompt that is stored in pieces, the count of its pieces, by the seq of the first one.
  const sizes = new Map((side?.prompts ?? []).flatMap(([first, size]) => (size > 1 ? [[first, size] as const] : [])));
  const redact = redactorOfPool(context.runners);
  const hits = new Set(replayed?.dropped);
  // With no known agent, the rule for the later output of a command holds too.
  const rule: AgentRule = { useOf, hits, running: createRunningSessions(side?.agent ?? 'codex', {}) };
  let cut = 0;
  let held: Held | undefined;
  const release = async (): Promise<Result<string>> => {
    if (held === undefined) return ok('');
    const { size, pieces } = held;
    held = undefined;
    // The whole text of the source goes into the pieces only if all of them are here.
    const whole = pieces.length === size ? replayed?.rows.get(pieces[0].source_uid)?.fresh : undefined;
    return rewritePieces(redact, pieces, whole);
  };
  const line = async (event: ArchiveEvent): Promise<Result<string>> => {
    if (held !== undefined && isNextPiece(held.pieces.at(-1) as ArchiveEvent, event)) {
      held.pieces.push(event);
      return held.pieces.length < held.size ? ok('') : release();
    }
    const released = await release();
    if (!released.ok) return released;
    const size = event.kind === 'system' ? sizes.get(event.seq) : undefined;
    if (size !== undefined) {
      held = { size, pieces: [event] };
      return released;
    }
    const judged = judgeAgentStored(rule, event, replayed?.rows.get(event.source_uid));
    if (judged.cut) cut += 1;
    const rewritten = await rewriteEvent(redact, judged.event, judged.fresh);
    return rewritten.ok ? ok(released.value + rewritten.value) : rewritten;
  };
  const end = async (): Promise<Result<string>> => {
    for (const [key, hit] of Object.entries(rule.running.snapshot())) {
      if (hit) hits.add(key);
    }
    return release();
  };
  return ok({ line, end, dropped: hits, cut: () => cut });
}

/** The new events file of a session, in a temp file. A session with no events file has none. */
async function buildEvents(context: Context, header: SessionHeader): Promise<Result<BuiltEvents | undefined>> {
  const { p } = context;
  const paths = pathsForHeader(header);
  if (!paths.ok) return paths;
  const target = paths.value.events;
  const { session_id: sessionId } = header;
  const pass = isOtherAgent(sessionId)
    ? await agentPass(context, sessionId, paths.value)
    : await claudePass(context, sessionId, target);
  if (!pass.ok) return pass;
  const { line, end, dropped, cut } = pass.value;
  let seq = 1;
  const temp = await rewriteLog<ArchiveEvent>(p, target, {
    page: offset => {
      const page = readPage<ArchiveEvent>(visit => scanEventsFrom(p, target, { offset, seq }, visit), offset);
      if (page.ok) seq += page.value.items.length;
      return page;
    },
    line, ...(end === undefined ? {} : { end }),
  });
  if (!temp.ok) return temp;
  if (temp.value === undefined) return ok(undefined);
  return ok({ temp: temp.value, target, paths: paths.value, dropped, cut: cut() });
}

/** The codes of an offsets file whose own content or bytes can not be read. It concerns one session only. */
const UNREADABLE_OFFSETS: readonly ErrorCode[] = ['IO_ERROR', 'INPUT_TOO_LARGE'];

/**
 * Mark each open call in `dropped` as a hit in the stored offsets, so that a result that is read later goes too. The
 * caller holds the main lock. False if the offsets file of the session can not be read, with nothing written.
 */
function closeOpenCalls(p: ProjectRef, paths: SessionPaths, dropped: ReadonlySet<string>): Result<boolean> {
  if (dropped.size === 0) return ok(true);
  const offsets = readSource(p, paths);
  if (!offsets.ok) return UNREADABLE_OFFSETS.includes(offsets.error.code) ? ok(false) : offsets;
  if (offsets.value === undefined) return ok(true);
  const files = Object.entries(offsets.value.files);
  const opened = ([id, hit]: readonly [string, boolean]): boolean => !hit && dropped.has(id);
  if (!files.some(([, file]) => Object.entries(file.open_tool_pairs).some(opened))) return ok(true);
  const close = (pairs: Readonly<Record<string, boolean>>): Record<string, boolean> =>
    Object.fromEntries(Object.entries(pairs).map(([id, hit]) => [id, hit || dropped.has(id)]));
  const closed = Object.fromEntries(files.map(([name, file]) =>
    [name, { ...file, open_tool_pairs: close(file.open_tool_pairs) }]));
  const written = writeSource(p, paths, { ...offsets.value, files: closed });
  return written.ok ? ok(true) : written;
}

/**
 * Replace the events file under the main lock if the record is the sampled one. Seqs stay: only the text changed.
 * False if the session has to stay as it is, because its offsets file can not be read.
 */
function publishEvents(context: Context, built: BuiltEvents, sample: Sample): Result<boolean> {
  const { p } = context;
  return lockedBy(context, () => {
    const state = readState(p);
    if (!state.ok) return state;
    if (state.value.gen_record !== sample.gen_record) return err('CONCURRENT_CHANGE');
    step(context, 'events');
    const raised = raiseRecordGeneration(p);
    if (!raised.ok) return raised;
    for (const path of [built.temp, built.target]) {
      const guard = guardPath(p, path, 'write');
      if (!guard.ok) return guard;
    }
    const closed = closeOpenCalls(p, built.paths, built.dropped);
    if (!closed.ok || !closed.value) return closed;
    const renamed = renamePrivate(storePath(p, built.temp), storePath(p, built.target));
    return renamed.ok ? ok(true) : renamed;
  });
}

/**
 * Rewrite the events of a session. The result is the count of the calls that could not be judged, or nothing for a
 * session whose events stay as they are.
 */
async function rewriteEvents(context: Context, header: SessionHeader): Promise<Result<number | undefined>> {
  return prepareAndPublishAsync<BuiltEvents | undefined, number | undefined>(context.p, {
    prepare: () => buildEvents(context, header),
    publish: (built, sample) => {
      if (built === undefined) return ok(0);
      const published = publishEvents(context, built, sample);
      if (!published.ok) return published;
      if (published.value) return ok(built.cut);
      discardTemp(context.p, built.temp);
      return ok(undefined);
    },
    discard: built => { if (built !== undefined) discardTemp(context.p, built.temp); },
    onStep: name => step(context, name),
  });
}

type HeaderStrings = Pick<SessionHeader, 'title' | 'cwd_rel' | 'git_branch'>;

/** The strings of a header, redacted again (contract 7.2, rule 9). */
async function redactHeader(redact: Redact, header: SessionHeader): Promise<Result<HeaderStrings>> {
  const title = await redact(header.title, TITLE_CHARS * 2);
  if (!title.ok) return title;
  const cwd = await redact(header.cwd_rel, CWD_CAP);
  if (!cwd.ok) return cwd;
  const branch = header.git_branch === null ? undefined : await redact(header.git_branch, BRANCH_CAP);
  if (branch !== undefined && !branch.ok) return branch;
  const cwdText = cwd.value.text;
  return ok({
    title: Array.from(title.value.text).slice(0, TITLE_CHARS).join(''),
    cwd_rel: cwdText === '' || CONTROL.test(cwdText) ? '.' : cwdText,
    git_branch: branch === undefined ? null : branch.value.text,
  });
}

/** Change the header of a session under the main lock, from the header as it is then. */
function updateHeader(context: Context, sessionId: SessionId, change: (found: SessionHeader) => SessionHeader): Result<void> {
  const { p } = context;
  return lockedBy(context, () => {
    const found = findHeader(p, sessionId);
    // A session that left meanwhile has nothing to change.
    if (!found.ok) return found.error.code === 'NOT_FOUND' ? ok(undefined) : found;
    const raised = raiseRecordGeneration(p);
    if (!raised.ok) return raised;
    return writeHeader(p, change(found.value));
  });
}

/**
 * The present version of the tool table of a session of another agent whose side file holds another one, or nothing.
 * A session with no side file holds no version.
 */
function staleTools(p: ProjectRef, header: SessionHeader): Result<string | undefined> {
  if (!isOtherAgent(header.session_id)) return ok(undefined);
  const paths = pathsForHeader(header);
  if (!paths.ok) return paths;
  const side = sideOfSession(p, paths.value);
  if (!side.ok || side.value === undefined) return side.ok ? ok(undefined) : side;
  const { version } = toolTableOf(side.value.agent);
  return ok(side.value.tools === version ? undefined : version);
}

/** Say in the side file that the present tool table judged every stored row, under the main lock. */
function storeTools(context: Context, header: SessionHeader, tools: string): Result<void> {
  const { p } = context;
  const paths = pathsForHeader(header);
  if (!paths.ok) return paths;
  return lockedBy(context, () => {
    const raised = raiseRecordGeneration(p);
    if (!raised.ok) return raised;
    return writeSideTools(p, paths.value, tools);
  });
}

/** A session that the pass rewrites. */
interface Due {
  readonly header: SessionHeader;
  /** The tool table version to store at the end, or nothing. */
  readonly tools: string | undefined;
}

/** A session whose floor is below the version of the rule set, or whose tool table is not the present one. */
function dueSessions(p: ProjectRef, live: readonly SessionHeader[], ruleset: Ruleset): Result<readonly Due[]> {
  const due: Due[] = [];
  for (const header of live) {
    const tools = staleTools(p, header);
    if (!tools.ok) return tools;
    if (header.redaction_floor < ruleset.version || tools.value !== undefined) due.push({ header, tools: tools.value });
  }
  return ok(due.toSorted(({ header: a }, { header: b }) =>
    a.started_at.localeCompare(b.started_at) || a.session_id.localeCompare(b.session_id)));
}

/** The feedback log with each note redacted again, in a temp file. */
async function buildFeedback(context: Context): Promise<Result<Built | undefined>> {
  const { p } = context;
  const redact = redactorOfPool(context.runners);
  const temp = await rewriteLog<FeedbackEvent>(p, FEEDBACK_PATH, {
    page: offset => readPage<FeedbackEvent>(visit => scanJsonl(p, FEEDBACK_PATH, parseFeedbackEvent, visit, offset), offset),
    line: async event => {
      const note = await redact(event.note, NOTE_CAP);
      if (!note.ok) return note;
      const parsed = parseFeedbackEvent({ ...event, note: note.value.text });
      return parsed.ok ? ok(`${JSON.stringify(parsed.value)}\n`) : err('IO_ERROR');
    },
  });
  if (!temp.ok) return temp;
  return ok(temp.value === undefined ? undefined : { temp: temp.value, target: FEEDBACK_PATH });
}

/** Replace the feedback log under the main lock if no note was appended since the sample (contract 7.3). */
function publishFeedback(context: Context, built: Built, sample: Sample): Result<void> {
  const { p } = context;
  return lockedBy(context, () => {
    const state = readState(p);
    if (!state.ok) return state;
    if (state.value.gen_feedback !== sample.gen_feedback) return err('CONCURRENT_CHANGE');
    step(context, 'feedback');
    // The generation goes up first, so a crash never leaves a changed log under an old generation.
    const raised = writeState(p, { ...state.value, gen_feedback: state.value.gen_feedback + 1 });
    if (!raised.ok) return raised;
    for (const path of [built.temp, built.target]) {
      const guard = guardPath(p, path, 'write');
      if (!guard.ok) return guard;
    }
    return renamePrivate(storePath(p, built.temp), storePath(p, built.target));
  });
}

async function rewriteFeedback(context: Context): Promise<Result<void>> {
  return prepareAndPublishAsync<Built | undefined, void>(context.p, {
    prepare: () => buildFeedback(context),
    publish: (built, sample) => (built === undefined ? ok(undefined) : publishFeedback(context, built, sample)),
    discard: built => { if (built !== undefined) discardTemp(context.p, built.temp); },
    onStep: name => step(context, name),
  });
}

/** The `remote` of `project.json`, redacted again. The `project_id` and the other fields stay. */
async function rewriteRemote(context: Context): Promise<Result<void>> {
  const { p } = context;
  const guard = guardPath(p, PROJECT_PATH, 'read');
  if (!guard.ok) return guard;
  const project = readJsonRecord(p, PROJECT_PATH, PROJECT_MAX_BYTES, parseProject);
  if (!project.ok) return project;
  const { remote } = project.value;
  if (remote === null) return ok(undefined);
  const redacted = await redactorOfPool(context.runners)(remote, REMOTE_CAP);
  if (!redacted.ok) return redacted;
  if (redacted.value.text === remote) return ok(undefined);
  step(context, 'remote');
  return lockedBy(context, () => {
    const current = readJsonRecord(p, PROJECT_PATH, PROJECT_MAX_BYTES, parseProject);
    if (!current.ok) return current;
    if (current.value.project_id !== p.projectId) return err('NOT_ACTIVE');
    const writable = guardPath(p, PROJECT_PATH, 'write');
    if (!writable.ok) return writable;
    return atomicWrite(storePath(p, PROJECT_PATH), `${JSON.stringify({ ...current.value, remote: redacted.value.text })}\n`);
  });
}

/** The strings outside sessions (contract 7.3). The floor goes up last, after every one of them is rewritten. */
async function rewriteStrings(context: Context): Promise<Result<void>> {
  const feedback = await rewriteFeedback(context);
  if (!feedback.ok) return feedback;
  const remote = await rewriteRemote(context);
  if (!remote.ok) return remote;
  step(context, 'floor');
  return lockedBy(context, () => {
    const state = readState(context.p);
    if (!state.ok) return state;
    return writeState(context.p, { ...state.value, strings_redaction_floor: context.ruleset.version });
  });
}

async function run(context: Context): Promise<Result<RerunReport>> {
  const { p, ruleset } = context;
  // The state file exists before anything reads it: a project that captured nothing still has strings to redact.
  const sampled = sampleGenerations(p);
  if (!sampled.ok) return sampled;
  const swept = removeMaintenanceTemps(p);
  if (!swept.ok) return swept;
  const tombstones = readTombstones(p);
  if (!tombstones.ok) return tombstones;
  const dead = new Set<string>(tombstones.value.map(item => item.session_id));
  const headers = scanAllHeaders(p);
  if (!headers.ok) return headers;
  const live = headers.value.filter(header => !dead.has(header.session_id));
  // A session that is due gets the whole pass again (the pass is idempotent).
  const due = dueSessions(p, live, ruleset);
  if (!due.ok) return due;
  const todo = due.value;

  const redact = redactorOfPool(context.runners);
  const cut: CutCalls[] = [];
  const unreadable: SessionId[] = [];
  for (const { header } of todo) {
    const rewritten = await rewriteEvents(context, header);
    if (!rewritten.ok) return rewritten;
    if (rewritten.value === undefined) unreadable.push(header.session_id);
    else if (rewritten.value > 0) cut.push({ sessionId: header.session_id, calls: rewritten.value });
    // The new index takes the branch from the header, so the strings of the header are rewritten before it is built.
    const strings = await redactHeader(redact, header);
    if (!strings.ok) return strings;
    const written = updateHeader(context, header.session_id, found => ({ ...found, ...strings.value }));
    if (!written.ok) return written;
  }
  let generation: number | null = null;
  if (todo.length > 0) {
    const rebuilt = rebuildIndex(p, context.hold, context.options.onStep === undefined ? {} : { onStep: context.options.onStep });
    if (!rebuilt.ok) return rebuilt;
    generation = rebuilt.value.generation;
  }

  // The tool table version of the side file, `redaction` and `redaction_floor` go up last, per session, after its
  // events, its header strings and the index are done.
  step(context, 'headers');
  // A session whose events stayed keeps its floor and its tool table version, so a later run does it.
  const finished = todo.filter(({ header }) => !unreadable.includes(header.session_id));
  for (const { header, tools } of finished) {
    const stored = tools === undefined ? ok(undefined) : storeTools(context, header, tools);
    if (!stored.ok) return stored;
    const raised = updateHeader(context, header.session_id, found => ({
      ...found, redaction: { rules: ruleset.rules, version: ruleset.version }, redaction_floor: ruleset.version,
    }));
    if (!raised.ok) return raised;
  }

  const state = readState(p);
  if (!state.ok) return state;
  const strings = state.value.strings_redaction_floor < ruleset.version;
  if (strings) {
    const done = await rewriteStrings(context);
    if (!done.ok) return done;
  }
  checkConsent(context);
  const sourceMode = context.sources === undefined && context.formSources === undefined ? 'stored' : 'source';
  return ok({
    sessions: finished.length, current: live.length - todo.length, strings, generation, sourceMode,
    ...(cut.length === 0 ? {} : { cut }), ...(unreadable.length === 0 ? {} : { unreadable }),
  });
}

function parseRuleset(input: Ruleset | undefined): Result<Ruleset> {
  const ruleset = input ?? { rules: RULESET_ID, version: RULESET_VERSION };
  const valid = typeof ruleset.rules === 'string' && ruleset.rules.length > 0 && Number.isSafeInteger(ruleset.version) && ruleset.version >= 0;
  return valid ? ok(ruleset) : err('BAD_INPUT');
}

/**
 * `redact --rerun` (contract 7.3). A maintenance run that applies the rule set to every stored string: the events of
 * each session (from the source when it still exists), the strings of its header, the feedback notes and the remote of
 * `project.json`. It also judges each stored tool pair again. It rewrites each events file by a temp file and a rename
 * under the main lock, keeps every seq, writes the new strings of each header, builds a new index generation from them,
 * and sets the tool table version of a side file, `redaction` and `redaction_floor` last. A session whose floor or
 * tool table version is not the present one gets the whole pass again, so a run that stopped goes on where it was. The
 * strings outside sessions have their own floor, raised after all of them are written.
 */
export async function rerunRedaction(p: ProjectRef, options: RerunOptions = {}): Promise<Result<RerunReport>> {
  const ruleset = parseRuleset(options.ruleset);
  if (!ruleset.ok) return ruleset;
  const runners = runnerPool(options.makeRunner ?? (() => createRedactionRunner()));
  try {
    return await runMaintenanceAsync(p, hold => run({
      p, hold, ruleset: ruleset.value, runners, sources: options.sources, formSources: options.formSources, options,
    }));
  } finally {
    runners.close();
  }
}
