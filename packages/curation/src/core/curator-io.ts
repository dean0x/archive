import { ok } from '@internal/contract';
import type { ArchiveEvent, PromptMark, SessionId } from '@internal/contract';
import { curationErr, refused } from './errors.js';
import type { CurationErrorCode, CurationResult } from './errors.js';
import { linkedTo } from './links.js';
import { MAX_REASONS, refusal } from './refusal.js';
import type { Refusal, Refusals } from './refusal.js';
import { bindEvidence, isEligible, isEligibleUser } from './rules.js';
import type { BatchEvidence, EventFacts, ItemState, LookVerdict } from './rules.js';
import { MAX_DELTAS, linkFactsOf, parseDelta, parseItemId, parseItemPatch, readReplyNotes } from './schema.js';
import type { CuratorDelta, ItemId, ItemType } from './schema.js';
import { MAX_CHECK_ITEMS, REVIEW_SOURCES_PER_ITEM } from './schedule.js';
import type { TrustClass } from './session-entries.js';
import { containsSecret } from './text.js';
import type { SecretScan } from './text.js';

export { MAX_SYSTEM_PROMPT_CHARS, SYSTEM_PROMPT } from './prompts.js';
/** The whole serialized input, including the deduplication context. */
export const MAX_INPUT_CHARS = 40_000;
/** The serialized notes that the input holds. */
export const MAX_DEDUP_CHARS = 12_000;
/** The limits of event text in a JSON string. */
const EVENT_CHARS = { user: 4_000, assistant: 1_500, summary: 4_000 } as const;
export const MAX_STDOUT_BYTES = 65_536;
export const TRUNCATION_MARK = ' [truncated]';

const MAX_PACK_ENTRIES = 20_000;
const MAX_CONTEXT_ITEMS = 500;

export type NoteRunMode = 'extract' | 'review';
export type RunMode = NoteRunMode | 'check';

// ---- the batch ----

export interface ContextSource {
  readonly sessionId: SessionId;
  readonly seq: number;
  /** True when retention or forget deleted the source. A deleted source is no evidence. */
  readonly gone: boolean;
}

/** One note for the deduplication context. In review mode `sources` holds its newest sources. */
export interface ContextItem {
  readonly id: ItemId;
  readonly type: ItemType;
  readonly state: ItemState;
  readonly title: string;
  readonly line: string;
  readonly pinned: boolean;
  readonly sources?: readonly ContextSource[];
}

/** An event with the session that the archive read it from, and what the origin of the session says about it. */
export interface PackEntry {
  readonly sessionId: SessionId;
  /** A prompt in pieces is one event, at the seq of its first piece and with the joined text. */
  readonly event: ArchiveEvent;
  /** The trust class of the session. One pack holds one class. */
  readonly trust: TrustClass;
  /** The name of the agent program. */
  readonly agent: string;
  /** True when the time of the event is not exact. */
  readonly estimated: boolean;
  /** The mark of a message of the person. Absent: the event is no such message. */
  readonly mark?: PromptMark;
  /** The last seq that the entry covers, when it covers more than its event. */
  readonly toSeq?: number;
  /** True for a row that is never sent. It still moves the position. */
  readonly excluded?: true;
}

export interface PackRequest {
  readonly mode: NoteRunMode;
  /** The notes, most important first. The packer keeps the first ones that fit the deduplication cap. */
  readonly items: readonly ContextItem[];
  /** The events in delivery order. A review run passes the resolved sources. */
  readonly entries: readonly PackEntry[];
}

export interface SentCitation {
  readonly sessionId: SessionId;
  readonly seq: number;
  readonly kind: 'user' | 'assistant' | 'summary';
}

/** The events of one session that the pack consumed, packed or excluded. */
export interface SessionRange {
  readonly sessionId: SessionId;
  readonly fromSeq: number;
  readonly toSeq: number;
  /** The main-agent user events that the pack holds. */
  readonly userEvents: number;
}

export interface PackedBatch {
  readonly mode: RunMode;
  /** The JSON for stdin. At most 40,000 characters. */
  readonly stdin: string;
  readonly citations: readonly SentCitation[];
  /** The source sessions used to assess support for candidates in a check. */
  readonly supportSessionIds?: readonly SessionId[];
  /** The evidence that a citation can bind to. The code builds it from the stream, never from the model. */
  readonly batch: ReadonlyMap<string, BatchEvidence>;
  /** The notes that the input names. A delta may name no other note. */
  readonly sentItemIds: ReadonlySet<string>;
  readonly droppedItems: number;
  /** How many entries the pack consumed: a prefix of the stream. The next entry is an eligible event that did not fit. */
  readonly consumed: number;
  readonly userEvents: number;
  readonly ranges: readonly SessionRange[];
  /** The trust class of the sent events. `null`: the pack sends no event. */
  readonly class: TrustClass | null;
  /** The first sent citation. It names the batch while delivery stays where it is. */
  readonly key: string | null;
}

const citeOf = (sessionId: string, seq: number): string => `${sessionId}#${seq}`;

/** The characters that a string takes inside a JSON string, so a quote or a control character counts as it is sent. */
function jsonLength(text: string): number {
  return JSON.stringify(text).length - 2;
}

/** Cut event text to its serialized limit. Count at least one character for each step. */
export function clipEventText(kind: SentCitation['kind'], text: string): string {
  const limit = EVENT_CHARS[kind];
  if (text.length <= limit && jsonLength(text) <= limit) return text;
  let used = jsonLength(TRUNCATION_MARK);
  let kept = '';
  for (const point of text) {
    const cost = jsonLength(point);
    if (used + cost > limit) break;
    used += cost;
    kept += point;
  }
  return kept + TRUNCATION_MARK;
}

function itemJson(item: ContextItem, mode: RunMode): string {
  const { id, type, state, title, line } = item;
  const sources = (item.sources ?? []).slice(0, REVIEW_SOURCES_PER_ITEM)
    .map(({ sessionId, seq, gone }) => ({ cite: citeOf(sessionId, seq), ...(gone ? { gone: true } : {}) }));
  return JSON.stringify({ id, type, state, title, line, ...(item.pinned ? { pinned: true } : {}), ...(mode === 'review' ? { sources } : {}) });
}

function checkRequest(request: PackRequest): CurationResult<void> {
  if (request.mode !== 'extract' && request.mode !== 'review') return curationErr('CURATION_SCHEMA');
  if (request.entries.length > MAX_PACK_ENTRIES || request.items.length > MAX_CONTEXT_ITEMS) return curationErr('CURATION_LIMIT');
  const valid = request.entries.every(({ event }) => Number.isSafeInteger(event.seq) && event.seq > 0);
  return valid ? ok(undefined) : curationErr('CURATION_SCHEMA');
}

/** The UTC time of an event to the minute, or null when it can not be parsed. */
export function minuteOf(ts: string): string | null {
  const time = Date.parse(ts);
  return Number.isNaN(time) ? null : `${new Date(time).toISOString().slice(0, 16)}Z`;
}

/** What the rules may know of an event, from its entry. */
export function factsOf({ trust, mark, estimated, event }: PackEntry): EventFacts {
  const time = estimated ? Number.NaN : Date.parse(event.ts);
  return { trust, mark: mark ?? null, atMs: Number.isNaN(time) ? null : time };
}

/**
 * Pack the eligible events after the notes into the input of one model run. Only main-agent user, assistant and
 * summary events are sent, and all of one trust class: the pack ends before the first event of another class than
 * the first sent one. The pack stops at the first eligible event that does not fit and never skips it to send a
 * later one. The first eligible event always fits, because the caps leave room for it.
 */
export function packBatch(request: PackRequest): CurationResult<PackedBatch> {
  const checked = checkRequest(request);
  if (!checked.ok) return checked;
  const { mode } = request;
  const batch = new Map<string, BatchEvidence>();
  const gone = new Set<string>();
  const notes: string[] = [];
  const sentItemIds = new Set<string>();
  let noteSize = 2;
  const candidates = mode === 'review' ? request.items.filter(({ pinned }) => !pinned) : request.items;
  for (const item of candidates) {
    const json = itemJson(item, mode);
    const next = noteSize + json.length + (notes.length > 0 ? 1 : 0);
    if (next > MAX_DEDUP_CHARS) break;
    notes.push(json);
    noteSize = next;
    sentItemIds.add(item.id);
    for (const source of mode === 'review' ? (item.sources ?? []).slice(0, REVIEW_SOURCES_PER_ITEM) : []) {
      if (!source.gone) continue;
      gone.add(citeOf(source.sessionId, source.seq));
      batch.set(citeOf(source.sessionId, source.seq), { deleted: true });
    }
  }

  const head = `{"mode":${JSON.stringify(mode)},"items":[${notes.join(',')}],"events":[`;
  const tail = ']}';
  const events = new Map<string, { readonly json: string; readonly citation: SentCitation }>();
  const answers = new Map<SessionId, string>();
  const seen = new Set<string>();
  const ranges = new Map<SessionId, SessionRange>();
  let size = head.length + tail.length - 1;
  let userEvents = 0;
  let consumed = 0;
  let trustOfPack: TrustClass | null = null;
  for (const [index, entry] of request.entries.entries()) {
    const { sessionId, event, trust, agent } = entry;
    const cite = citeOf(sessionId, event.seq);
    let packedUser = false;
    if (entry.excluded !== true && isEligible(event) && !gone.has(cite) && !seen.has(cite)) {
      if (trustOfPack !== null && trust !== trustOfPack) break;
      const date = entry.estimated ? null : minuteOf(event.ts);
      const { kind } = event;
      const json = JSON.stringify({ cite, kind, date, agent, text: clipEventText(kind, event.text) });
      const replace = mode === 'extract' && kind === 'assistant' ? answers.get(sessionId) : undefined;
      const previous = replace === undefined ? undefined : events.get(replace);
      const next = size + json.length + 1 - (previous === undefined ? 0 : previous.json.length + 1);
      if (next > MAX_INPUT_CHARS) {
        if (events.size === 0) return curationErr('CURATION_LIMIT');
        break;
      }
      if (replace !== undefined) {
        events.delete(replace);
        batch.delete(replace);
      }
      events.set(cite, { json, citation: { sessionId, seq: event.seq, kind } });
      seen.add(cite);
      size = next;
      trustOfPack = trust;
      batch.set(cite, { kind, agent: 'main', ...factsOf(entry) });
      packedUser = isEligibleUser(event);
      if (packedUser) {
        userEvents += 1;
        answers.delete(sessionId);
      } else if (mode === 'extract' && kind === 'assistant') {
        answers.set(sessionId, cite);
      }
    }
    const range = ranges.get(sessionId);
    const last = entry.toSeq ?? event.seq;
    ranges.set(sessionId, {
      sessionId, fromSeq: Math.min(range?.fromSeq ?? event.seq, event.seq), toSeq: Math.max(range?.toSeq ?? last, last),
      userEvents: (range?.userEvents ?? 0) + (packedUser ? 1 : 0),
    });
    consumed = index + 1;
  }

  const sent = [...events.values()];
  const citations = sent.map(({ citation }) => citation);
  const first = citations[0];
  return ok({
    mode, stdin: `${head}${sent.map(({ json }) => json).join(',')}${tail}`, citations, batch, sentItemIds, droppedItems: candidates.length - notes.length,
    consumed, userEvents, ranges: [...ranges.values()], class: trustOfPack,
    key: first === undefined ? null : citeOf(first.sessionId, first.seq),
  });
}

// ---- the reply ----

export interface ParseOptions {
  readonly mode: RunMode;
  /** The evidence of the batch that was sent. */
  readonly batch: ReadonlyMap<string, BatchEvidence>;
  /** The notes that were sent. */
  readonly sentItemIds: ReadonlySet<string>;
  readonly scanSecrets: SecretScan;
}

const REVIEW_KINDS: ReadonlySet<CuratorDelta['kind']> = new Set(['patch', 'supersede', 'retire']);
const BRACE = /[{}]/u;
/** What can stand on the line of the object: nothing, or a code fence. */
const LINE_START = /(?:^|\n)[ \t]*(?:```(?:json)?[ \t]*)?$/iu;
const LINE_END = /^[ \t]*(?:```[ \t]*)?(?:\r?\n|$)/u;

/** The index after the brace that closes the object at `start`, or -1. A brace inside a string does not count. */
function objectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === '\\') index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

function parseJsonText(text: string): CurationResult<unknown> {
  try {
    return ok(JSON.parse(text));
  } catch {
    return refused('CURATION_SCHEMA', 'answer-json');
  }
}

/**
 * The one JSON object of an answer. A code fence, or plain text on other lines, can stand around it. The outermost
 * object counts, so an object inside a broken or a larger one is never taken out. An object inside a line of text can
 * be a quote from an event, so it is refused, as are a second object, a list around the object, a cut object and
 * broken JSON.
 */
function readAnswer(answer: string): CurationResult<unknown> {
  const text = answer.trim();
  const whole = parseJsonText(text);
  if (whole.ok) return whole;
  const start = text.indexOf('{');
  const end = start < 0 ? -1 : objectEnd(text, start);
  if (end < 0) return whole;
  const before = text.slice(0, start);
  const after = text.slice(end);
  if (BRACE.test(after)) return refused('CURATION_SCHEMA', 'answer-objects');
  if (!LINE_START.test(before) || !LINE_END.test(after)) return whole;
  if (/[[,"]\s*$/u.test(before) || /^\s*[\],"]/u.test(after)) return whole;
  return parseJsonText(text.slice(start, end));
}

function textsOf(delta: CuratorDelta): readonly string[] {
  switch (delta.kind) {
    case 'add':
    case 'supersede':
      return [delta.fields.title, delta.fields.line, delta.fields.body, delta.fields.why];
    case 'patch':
      return [delta.fields.title, delta.fields.line, delta.fields.body, delta.fields.why].filter(text => text !== undefined);
    case 'retire':
      return [delta.reason];
    case 'applied':
    case 'contradicted':
      return delta.reason === undefined ? [] : [delta.reason];
    case 'reinforce':
      return [];
    default:
      return delta satisfies never;
  }
}

/** The new notes of one answer, and what was left out. */
export interface CuratorReply {
  readonly deltas: readonly CuratorDelta[];
  readonly refusals: Refusals;
}

/** Every check of one note: its shape and text, the mode, the item, the evidence and the secret scan. */
function checkNote(note: unknown, options: ParseOptions): CurationResult<CuratorDelta> {
  const parsed = parseDelta(note);
  if (!parsed.ok) return parsed;
  const delta = parsed.value;
  if (options.mode === 'review' && !REVIEW_KINDS.has(delta.kind)) return refused('CURATION_SCHEMA', 'note-kind', 'kind');
  if (delta.kind !== 'add' && !options.sentItemIds.has(delta.itemId)) return refused('CURATION_EVIDENCE', 'note-unknown', 'itemId');
  if (!bindEvidence(delta.citations, options.batch).ok) return refused('CURATION_EVIDENCE', 'citation-unknown', 'citations');
  // A scan that fails counts as a hit.
  if (textsOf(delta).some(text => containsSecret(options.scanSecrets, text))) return refused('CURATION_TEXT', 'text-secret');
  return parsed;
}

/**
 * Parse the answer of the model into new deltas. Each note passes every check alone. A note that fails is left out with
 * its reason, together with the notes that belong to it. If no note is left, the answer fails with the code of the first
 * refused note, so the batch gets another try. The checks of the store rules follow at the commit.
 */
function readBoundedAnswer(answer: string, read: (text: string) => CurationResult<unknown>): CurationResult<unknown> {
  if (typeof answer !== 'string') return refused('CURATION_SCHEMA', 'answer-envelope');
  // A UTF-8 byte is never shorter than a UTF-16 unit.
  if (answer.length > MAX_STDOUT_BYTES || new TextEncoder().encode(answer).length > MAX_STDOUT_BYTES) {
    return refused('CURATION_LIMIT', 'answer-size');
  }
  return read(answer);
}

export function parseCuratorOutput(answer: string, options: ParseOptions): CurationResult<CuratorReply> {
  const read = readBoundedAnswer(answer, readAnswer);
  if (!read.ok) return read;
  const notes = readReplyNotes(read.value);
  if (!notes.ok) return notes;

  const kept = new Map<number, CuratorDelta>();
  const lost = new Map<number, { readonly code: CurationErrorCode; readonly reasons: readonly Refusal[] }>();
  for (const [index, note] of notes.value.entries()) {
    const checked = kept.size < MAX_DELTAS ? checkNote(note, options) : refused('CURATION_LIMIT', 'note-count');
    if (checked.ok) kept.set(index, checked.value);
    else lost.set(index, { code: checked.error.code, reasons: checked.error.refusals?.reasons ?? [] });
  }
  const first = [...lost.values()][0];
  for (const index of linkedTo(notes.value.map(linkFactsOf), new Set(lost.keys()))) {
    kept.delete(index);
    lost.set(index, { code: 'CURATION_SCHEMA', reasons: [refusal('note-linked')] });
  }
  const reasons = [...lost.entries()].sort(([a], [b]) => a - b).flatMap(([, note]) => note.reasons);
  const refusals: Refusals = { leftOut: lost.size, reasons: reasons.slice(0, MAX_REASONS) };
  if (first !== undefined && kept.size === 0) return curationErr(first.code, refusals);
  return ok({ deltas: [...kept.values()], refusals });
}

export interface CheckReply {
  readonly mode: 'check';
  readonly verdicts: ReadonlyMap<ItemId, LookVerdict>;
}

const DROP_REASONS: ReadonlyMap<unknown, string> = new Map([
  [1, 'The evidence does not prove every claim.'],
  [2, 'The rule does not last beyond this work.'],
  [3, 'The rule does not help an agent do better work.'],
  [4, 'An active note says the same thing.'],
]);
const WAIT: LookVerdict = Object.freeze({ kind: 'wait' });

/** Read a verdict only when its fields match the answer form. */
function verdictOf(raw: { readonly id: unknown }, scanSecrets: SecretScan): LookVerdict {
  if (!('answer' in raw)) return WAIT;
  const size = Object.keys(raw).length;
  if (raw.answer === 'keep' && size === 2) return { kind: 'keep' };
  if (raw.answer === 'drop' && size === 3 && 'question' in raw) {
    const reason = DROP_REASONS.get(raw.question);
    if (reason !== undefined) return { kind: 'drop', reason };
  }
  if (raw.answer === 'repair' && size === 3 && 'fields' in raw) {
    const fields = parseItemPatch(raw.fields);
    if (fields.ok && !Object.values(fields.value).some(text => containsSecret(scanSecrets, text))) {
      return { kind: 'repair', fields: fields.value };
    }
  }
  return WAIT;
}

/** An unknown id or a repeat refuses the whole reply. A missing or unclear verdict waits. */
export function parseCheckOutput(answer: string, { sentItemIds, scanSecrets }: Pick<ParseOptions, 'sentItemIds' | 'scanSecrets'>): CurationResult<CheckReply> {
  const read = readBoundedAnswer(answer, parseJsonText);
  if (!read.ok) return read;
  const answers = readReplyNotes(read.value, 'answers', MAX_CHECK_ITEMS);
  if (!answers.ok) return answers;
  const verdicts = new Map<ItemId, LookVerdict>();
  for (const raw of answers.value) {
    if (typeof raw !== 'object' || raw === null || !Object.hasOwn(raw, 'id') || !('id' in raw)) {
      return refused('CURATION_SCHEMA', 'answer-shape');
    }
    const id = parseItemId(raw.id);
    if (!id.ok || !sentItemIds.has(id.value) || verdicts.has(id.value)) return curationErr('CURATION_EVIDENCE');
    verdicts.set(id.value, verdictOf(raw, scanSecrets));
  }
  for (const sent of sentItemIds) {
    const id = parseItemId(sent);
    if (!id.ok) return id;
    if (!verdicts.has(id.value)) verdicts.set(id.value, WAIT);
  }
  return ok({ mode: 'check', verdicts });
}
