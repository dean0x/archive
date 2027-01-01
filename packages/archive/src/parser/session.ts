import { isAbsolute, relative } from 'node:path';
import { NAMES, err, ok, parseJson, parseSessionId, parseSubagentFileName } from '@internal/contract';
import type {
  ArchiveEvent, EventKind, ProjectRef, Result, SessionHeader, SessionId, SourceFileOffset, SourceOffsets,
} from '@internal/contract';
import { jsonText } from '../json-text.js';
import { createLateOutput, isTaskKey } from '../redact/late-output.js';
import type { LateOutput } from '../redact/late-output.js';
import { withoutListedParts } from '../redact/listed-parts.js';
import { RULESET_ID, RULESET_VERSION } from '../redact/rules.js';
import { REDACTION_DROP } from '../redact/runner.js';
import type { RedactedText, RedactionRunner } from '../redact/runner.js';
import {
  LISTED_FILE_DROP, dropsResult, judgeToolUse, restoreOpenPairs, snapshotOpenPairs,
} from '../redact/secret-files.js';
import type { OpenPairs } from '../redact/secret-files.js';
import { findHeader } from '../store/headers.js';
import { pathsForHeader } from '../store/paths.js';
import type { SessionPaths } from '../store/paths.js';
import { coveredSeq, knownSourceUids, readSource, sourceDigest } from '../store/sources.js';
import { readState } from '../store/state.js';
import { MAX_BATCH_EVENTS } from '../store/writer.js';
import type { CaptureBatch, NewEvent, SessionMeta } from '../store/writer.js';
import { entryConsent, mapEntry, normalizeTime } from './map.js';
import type { EntryMeta, MappedBlock } from './map.js';
import { readSourceLines } from './source-reader.js';
import type { SourceLine } from './source-reader.js';

/** One batch holds at most this many bytes of source lines that give events. */
export const MAX_BATCH_BYTES = 16 * 1024 * 1024;

const MAIN = 'main';
const LONG_CAP = 8_000;
const SHORT_CAP = 2_000;
export const CWD_CAP = 1_024;
export const BRANCH_CAP = 256;
export const TITLE_CHARS = 120;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/;
export const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;

export interface SessionSource {
  /** `main`, or the subagent file name `agent-<id>.jsonl`. */
  readonly key: string;
  /** The absolute path. The caller computes it from ids, never from a queue item. */
  readonly path: string;
}

export interface ParseRequest {
  readonly p: ProjectRef;
  readonly sessionId: SessionId;
  /** The sources to read now. The stored offsets of any other source stay as they are. */
  readonly sources: readonly SessionSource[];
  /** HEAD of the checkout of the work item. Every event of the batch gets it. */
  readonly head: string | null;
  /** The time of a `SessionEnd` capture, else null. */
  readonly endedAt: string | null;
  readonly runner: RedactionRunner;
  readonly clock?: () => number;
  /** The UTC cutoff for managed capture. Replay does not apply the capture cutoff. */
  readonly consentAt?: string;
  /**
   * Read the sources from their start and ignore the stored events and offsets (contract 7.3, `redact --rerun`). The
   * result is a replay: the caller writes nothing of it. `offsets` are the ones of the batch that the last call
   * returned, or undefined for the first call; call again while `done` is false.
   */
  readonly replay?: {
    readonly offsets: SourceOffsets | undefined;
    readonly canRead?: () => boolean;
    readonly onCommandSplit?: (sourceUid: string, argsUid: string) => void;
  };
}

export interface ParsedSession {
  /** Undefined if there is nothing to write: no event, no new offsets and no status change. */
  readonly batch: CaptureBatch | undefined;
  /** False if the batch stopped at a size bound. Call again for the rest. */
  readonly done: boolean;
  readonly refused?: true;
  readonly skippedSummaries: number;
}

interface Draft {
  readonly kind: EventKind;
  readonly ts: string;
  readonly agent: ArchiveEvent['agent'];
  readonly tool: string | null;
  readonly toolUseId: string | null;
  readonly text: string;
  /** A fixed marker is stored as it is. Any other text goes through the redaction runner. */
  readonly fixed: boolean;
  readonly sourceUid: string;
}

interface Stored {
  readonly header: SessionHeader | undefined;
  readonly paths: SessionPaths | undefined;
  readonly offsets: SourceOffsets | undefined;
}

interface Collected {
  readonly drafts: Draft[];
  readonly files: Record<string, SourceFileOffset>;
  /** Every `source_uid` that must not be stored again, including the ones of this batch. */
  readonly seen: Set<string>;
  unknown: number;
  oversize: number;
  skippedSummaries: number;
  bytes: number;
  done: boolean;
  refused: boolean;
  firstTime: string | undefined;
  meta: EntryMeta;
}

interface FileContext {
  readonly acc: Collected;
  readonly consentAt: string | undefined;
  readonly onCommandSplit: NonNullable<ParseRequest['replay']>['onCommandSplit'];
  readonly agent: ArchiveEvent['agent'];
  readonly now: string;
  readonly open: OpenPairs;
  late: LateOutput;
  readonly names: Map<string, string>;
}

export function capFor(kind: EventKind): number {
  return kind === 'user' || kind === 'assistant' || kind === 'summary' ? LONG_CAP : SHORT_CAP;
}

function sourceName(sessionId: SessionId, key: string): string {
  return key === MAIN ? `${sessionId}${NAMES.jsonlSuffix}` : `${sessionId}/${NAMES.subagentsDir}/${key}`;
}

function byKey(a: SessionSource, b: SessionSource): number {
  if (a.key === MAIN || b.key === MAIN) return Number(b.key === MAIN) - Number(a.key === MAIN);
  return a.key < b.key ? -1 : Number(a.key > b.key);
}

function agentOf(key: string): Result<ArchiveEvent['agent']> {
  if (key === MAIN) return ok(MAIN);
  const id = parseSubagentFileName(key);
  return id.ok ? ok(`sub:${id.value}` as const) : id;
}

/** Take the first value of each session fact. Later entries do not change them. */
function takeMeta(acc: Collected, time: string | undefined, meta: EntryMeta): void {
  acc.firstTime ??= time;
  acc.meta = {
    cwd: acc.meta.cwd ?? meta.cwd, gitBranch: acc.meta.gitBranch ?? meta.gitBranch,
    version: acc.meta.version ?? meta.version, forkedFrom: acc.meta.forkedFrom ?? meta.forkedFrom,
  };
}

/** Rule 7 sees every block, also the ones that an earlier capture stored. Only a new block gives a draft. */
function blockDraft(ctx: FileContext, block: MappedBlock, uid: string, ts: string, cwd: string | undefined): Draft {
  const { agent, open, late, names } = ctx;
  const base = { ts, agent, sourceUid: uid };
  switch (block.type) {
    case 'text': {
      const dropped = block.kind === 'system' && late.isDroppedNotice(block.text);
      return {
        ...base, kind: block.kind, tool: null, toolUseId: null, text: dropped ? LISTED_FILE_DROP : block.text, fixed: dropped,
      };
    }
    case 'tool_use': {
      const verdict = judgeToolUse(block.name, block.input, cwd);
      const hit = dropsResult(verdict) || late.isDropped(block.name, jsonText(block.input ?? {}));
      open.set(block.id, hit || open.get(block.id) === true);
      names.set(block.id, block.name);
      const json = jsonText(verdict.input ?? {});
      return {
        ...base, kind: 'tool_use', tool: block.name, toolUseId: block.id,
        text: json ?? REDACTION_DROP.text, fixed: json === undefined,
      };
    }
    case 'tool_result': {
      const verdict = open.get(block.id);
      const dropped = verdict === true;
      if (verdict !== undefined) late.learn(block.text, block.taskId, dropped);
      open.delete(block.id);
      return {
        ...base, kind: 'tool_result', tool: names.get(block.id) ?? null, toolUseId: block.id,
        text: dropped ? LISTED_FILE_DROP : withoutListedParts(block.text, cwd ?? ''), fixed: dropped,
      };
    }
    default: {
      const unreachable: never = block;
      return unreachable;
    }
  }
}

function lineEntry(text: string): unknown {
  const parsed = parseJson(text);
  return parsed.ok ? parsed.value : undefined;
}

function checkSourceTimes(
  sessionId: SessionId, sources: readonly SessionSource[], key: Buffer, at: string,
): Result<boolean> {
  for (const source of sources) {
    // The reader bounds each line and stops at the file size at open.
    const read = readSourceLines(source.path, {
      key, name: sourceName(sessionId, source.key), previous: undefined, maxBytes: Number.MAX_SAFE_INTEGER,
    }, () => ok(line => {
      const value = lineEntry(line.bytes.toString('utf8'));
      return ok(entryConsent(value, mapEntry(value), at) !== 'refused');
    }));
    if (!read.ok) return read;
    if (!read.value.complete) return ok(false);
  }
  return ok(true);
}

/** Take one source line. Return ok(false) if the batch is full or the entry is refused. */
function visitLine(ctx: FileContext, line: SourceLine): Result<boolean> {
  const { acc, consentAt } = ctx;
  const text = line.bytes.toString('utf8');
  if (text.trim() === '') return ok(true);
  const value = lineEntry(text);
  const entry = mapEntry(value);
  if (consentAt !== undefined) {
    const verdict = entryConsent(value, entry, consentAt);
    if (verdict === 'refused') {
      acc.refused = true;
      return ok(false);
    }
    if (verdict === 'skip-summary') {
      acc.skippedSummaries += 1;
      return ok(true);
    }
  }
  let key = '';
  if (entry.blocks.length > 0) {
    const found = entry.uuid === undefined ? line.hashKey() : ok(entry.uuid);
    if (!found.ok) return found;
    key = found.value;
  }
  const fresh = entry.blocks.filter(block => !acc.seen.has(`${key}:${block.index}`)).length;
  const held = acc.drafts.length;
  if (fresh > 0 && held > 0 && (held + fresh > MAX_BATCH_EVENTS || acc.bytes + line.bytes.length > MAX_BATCH_BYTES)) {
    return ok(false);
  }
  if (fresh > MAX_BATCH_EVENTS) return err('INPUT_TOO_LARGE');

  if (entry.unknown) acc.unknown += 1;
  if (consentAt === undefined || entry.timestamp !== undefined) takeMeta(acc, entry.timestamp, entry.meta);
  for (const block of entry.blocks) {
    const uid = `${key}:${block.index}`;
    const stored = acc.seen.has(uid);
    // No judged call has this id, so only the pattern rules protect the text of this result.
    if (!stored && block.type === 'tool_result' && !ctx.open.has(block.id)) acc.unknown += 1;
    const draft = blockDraft(ctx, block, uid, entry.timestamp ?? ctx.now, entry.meta.cwd);
    if (!stored) {
      acc.seen.add(uid);
      acc.drafts.push(draft);
      const args = entry.commandArgs;
      if (args?.movedFrom.has(block.index) === true) ctx.onCommandSplit?.(uid, `${key}:${args.index}`);
    }
  }
  if (fresh > 0) acc.bytes += line.bytes.length;
  return ok(true);
}

function loadKnown(p: ProjectRef, stored: Stored, rescanning: boolean): Result<ReadonlySet<string>> {
  if (stored.paths === undefined) return ok(new Set());
  return knownSourceUids(p, stored.paths, coveredSeq(stored.offsets), rescanning);
}

function collectFile(
  request: ParseRequest, key: Buffer, stored: Stored, source: SessionSource, acc: Collected, now: string,
  consentAt: string | undefined,
): Result<void> {
  const agent = agentOf(source.key);
  if (!agent.ok) return agent;
  const previous = acc.files[source.key];
  const ctx: FileContext = {
    acc, consentAt, onCommandSplit: request.replay?.onCommandSplit, agent: agent.value, now, open: new Map(),
    late: createLateOutput({}), names: new Map(),
  };
  // A new session cannot save offsets until its first event. Pass skipped lines up to the file size at open.
  // visitLine still bounds the bytes and event count of the batch.
  const maxBytes = consentAt !== undefined && stored.header === undefined ? Number.MAX_SAFE_INTEGER : MAX_BATCH_BYTES;
  // A rescan that stopped at a batch bound goes on here: the lines after the offset can be stored already.
  let rescanning = previous !== undefined && previous.fingerprint !== null;
  const outcome = readSourceLines(
    source.path,
    { key, name: sourceName(request.sessionId, source.key), previous, maxBytes },
    rescanned => {
      // Without stored offsets, every stored event may belong to this source.
      rescanning ||= rescanned || (stored.header !== undefined && stored.offsets === undefined);
      const known = loadKnown(request.p, stored, rescanning);
      if (!known.ok) return known;
      for (const uid of known.value) acc.seen.add(uid);
      // A source that started over rebuilds its pairs from its first line.
      const pairs = rescanned ? {} : previous?.open_tool_pairs ?? {};
      for (const [id, hit] of restoreOpenPairs(pairs)) if (!isTaskKey(id)) ctx.open.set(id, hit);
      ctx.late = createLateOutput(pairs);
      return ok(line => visitLine(ctx, line));
    },
  );
  if (!outcome.ok) {
    if (outcome.error.code !== 'NOT_FOUND') return outcome;
    // A source that is gone loses its offsets (contract 4.3).
    delete acc.files[source.key];
    return ok(undefined);
  }
  const pairs = snapshotOpenPairs(ctx.open);
  if (!pairs.ok) return pairs;
  const { offsets, complete } = outcome.value;
  const fingerprint = rescanning && !complete && offsets.offset < offsets.size ? offsets.head_fingerprint : null;
  acc.files[source.key] = {
    ...offsets, fingerprint, last_seq: previous?.last_seq ?? 0, open_tool_pairs: { ...pairs.value, ...ctx.late.snapshot() },
  };
  acc.oversize += outcome.value.oversize;
  acc.done = acc.done && complete;
  return ok(undefined);
}

function loadStored(p: ProjectRef, sessionId: SessionId): Result<Stored> {
  const header = findHeader(p, sessionId);
  if (!header.ok) {
    return header.error.code === 'NOT_FOUND' ? ok({ header: undefined, paths: undefined, offsets: undefined }) : header;
  }
  const paths = pathsForHeader(header.value);
  if (!paths.ok) return paths;
  const offsets = readSource(p, paths.value);
  return offsets.ok ? ok({ header: header.value, paths: paths.value, offsets: offsets.value }) : offsets;
}

function checkSources(sources: readonly SessionSource[]): Result<readonly SessionSource[]> {
  const keys = new Set<string>();
  for (const source of sources) {
    if (keys.has(source.key) || !agentOf(source.key).ok) return err('BAD_INPUT');
    keys.add(source.key);
  }
  return ok(sources.toSorted(byKey));
}

function nowText(clock: () => number): Result<string> {
  const date = new Date(clock());
  const text = Number.isFinite(date.getTime()) ? normalizeTime(date.toISOString()) : undefined;
  return text === undefined ? err('BAD_INPUT') : ok(text);
}

export type Redact = (text: string, cap: number) => Promise<Result<RedactedText>>;

async function tryRedact(runner: RedactionRunner, text: string, cap: number): Promise<Result<RedactedText>> {
  try {
    return await runner.redact(text, cap);
  } catch {
    return err('INTERNAL');
  }
}

/**
 * Redact the texts of one batch with the runner. A text that fails gives the marker, never the raw text. A text that
 * no thread tried (`IO_ERROR`) depends on the batch. Before any failure in the batch, the runner was spent by an
 * earlier batch: the error ends the parse, nothing is written and the item stays queued. After a failure in the batch,
 * its own texts used up the thread starts: the rest of the batch gets the marker and the batch is written.
 */
export function redactorOf(runner: RedactionRunner): Redact {
  let failed = false;
  return async (text, cap) => {
    const redacted = await tryRedact(runner, text, cap);
    if (redacted.ok) {
      if (redacted.value === REDACTION_DROP) failed = true;
      return redacted;
    }
    if (redacted.error.code === 'IO_ERROR' && !failed) return redacted;
    failed = true;
    return ok(REDACTION_DROP);
  };
}

/** One event after another: the runner takes a bounded queue and drops what it cannot hold. */
async function redactDrafts(redact: Redact, drafts: readonly Draft[], head: string | null): Promise<Result<NewEvent[]>> {
  const events: NewEvent[] = [];
  for (const draft of drafts) {
    const redacted = draft.fixed
      ? ok({ text: draft.text, redactions: 0, truncated: false })
      : await redact(draft.text, capFor(draft.kind));
    if (!redacted.ok) return redacted;
    events.push({
      ts: draft.ts, kind: draft.kind, agent: draft.agent, tool: draft.tool, tool_use_id: draft.toolUseId, head,
      text: redacted.value.text, truncated: redacted.value.truncated, redactions: redacted.value.redactions,
      source_uid: draft.sourceUid,
    });
  }
  return ok(events);
}

/** The start folder relative to the root. A folder outside the root, or an unusable name, gives the root. */
function relativeCwd(root: string, cwd: string | undefined): string {
  if (cwd === undefined || !isAbsolute(cwd)) return '.';
  const path = relative(root, cwd);
  if (path === '' || path === '..' || path.startsWith('../') || isAbsolute(path)) return '.';
  return path;
}

/** The title of a session, from the redacted text of its first prompt. */
export function titleText(prompt: string): string {
  return Array.from(prompt.replace(/\s+/gu, ' ').trim()).slice(0, TITLE_CHARS).join('');
}

/** The fields of a new header. Every string that the archive stores goes through the runner (contract 7.2, rule 9). */
async function newSessionMeta(
  request: ParseRequest, redact: Redact, acc: Collected, events: readonly NewEvent[], now: string,
): Promise<Result<SessionMeta>> {
  const cwd = await redact(relativeCwd(request.p.root, acc.meta.cwd), CWD_CAP);
  if (!cwd.ok) return cwd;
  const branch = acc.meta.gitBranch === undefined ? undefined : await redact(acc.meta.gitBranch, BRANCH_CAP);
  if (branch !== undefined && !branch.ok) return branch;
  const { version, forkedFrom } = acc.meta;
  const parent = forkedFrom === undefined ? undefined : parseSessionId(forkedFrom);
  const cwdText = cwd.value.text;
  return ok({
    cwd_rel: cwdText === '' || CONTROL.test(cwdText) ? '.' : cwdText,
    git_branch: branch === undefined ? null : branch.value.text,
    head_start: request.head,
    started_at: acc.firstTime ?? now,
    title: titleText(events.find(event => event.kind === 'user')?.text ?? ''),
    cc_version: version !== undefined && VERSION.test(version) ? version : null,
    forked_from: parent?.ok === true && parent.value !== request.sessionId ? parent.value : null,
  });
}

function metaOfHeader(header: SessionHeader): SessionMeta {
  return {
    cwd_rel: header.cwd_rel, git_branch: header.git_branch, head_start: header.head_start,
    started_at: header.started_at, title: header.title, cc_version: header.cc_version, forked_from: header.forked_from,
  };
}

/**
 * Read the new complete lines of a session, map them to events, apply rule 7 and redact them, then return the
 * batch for `writeBatch`. It needs the HMAC key of `state.json` and never makes one. It takes no lock: the worker
 * calls it for a session and writes the batch under the main lock, and reads the offsets again before it writes.
 */
export async function parseSession(request: ParseRequest): Promise<Result<ParsedSession>> {
  const sources = checkSources(request.sources);
  if (!sources.ok) return sources;
  const now = nowText(request.clock ?? Date.now);
  if (!now.ok) return now;
  const state = readState(request.p);
  if (!state.ok) return state;
  const loaded = loadStored(request.p, request.sessionId);
  if (!loaded.ok) return loaded;
  // A replay starts from the offsets of its own last call and knows no stored event, so every source entry gives a draft.
  const stored: Stored = request.replay === undefined
    ? loaded.value
    : { header: loaded.value.header, paths: undefined, offsets: request.replay.offsets };

  const key = Buffer.from(state.value.hmac_key, 'hex');
  const consentAt = request.replay === undefined ? request.consentAt : undefined;
  const refused: ParsedSession = { refused: true, batch: undefined, done: true, skippedSummaries: 0 };
  if (consentAt !== undefined && stored.header === undefined) {
    const checked = checkSourceTimes(request.sessionId, sources.value, key, consentAt);
    if (!checked.ok) return checked;
    if (!checked.value) return ok(refused);
  }
  const acc: Collected = {
    drafts: [], files: { ...stored.offsets?.files }, seen: new Set(), unknown: 0, oversize: 0, bytes: 0,
    skippedSummaries: 0, refused: false, done: true, firstTime: undefined,
    meta: { cwd: undefined, gitBranch: undefined, version: undefined, forkedFrom: undefined },
  };
  for (const source of sources.value) {
    // A source after a full batch waits for the next call.
    if (!acc.done) break;
    if (request.replay?.canRead?.() === false) return err('NOT_ACTIVE');
    const read = collectFile(request, key, stored, source, acc, now.value, consentAt);
    if (!read.ok) return read;
    if (acc.refused) return ok(refused);
  }

  const redact = redactorOf(request.runner);
  const redacted = await redactDrafts(redact, acc.drafts, request.head);
  if (!redacted.ok) return redacted;
  const events = redacted.value;
  const { header, offsets } = stored;
  const next: SourceOffsets = {
    files: acc.files,
    unknown_entries: (offsets?.unknown_entries ?? 0) + acc.unknown,
    oversize_entries: (offsets?.oversize_entries ?? 0) + acc.oversize,
  };
  // A new session with no event writes nothing. A known session with no event, no status change and the same offsets too.
  const noEvents = events.length === 0;
  const sourceBase = sourceDigest(offsets);
  const unchanged = offsets !== undefined && sourceBase === sourceDigest(next);
  if (noEvents && (header === undefined || (request.endedAt === null && unchanged))) {
    return ok({ batch: undefined, done: acc.done, skippedSummaries: acc.skippedSummaries });
  }

  const meta = header === undefined ? await newSessionMeta(request, redact, acc, events, now.value) : ok(metaOfHeader(header));
  if (!meta.ok) return meta;
  return ok({
    batch: {
      sessionId: request.sessionId, meta: meta.value, events, source: next, sourceBase,
      redaction: { rules: RULESET_ID, version: RULESET_VERSION }, headEnd: request.head, endedAt: request.endedAt,
    },
    done: acc.done,
    skippedSummaries: acc.skippedSummaries,
  });
}
