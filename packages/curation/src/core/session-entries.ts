import { within } from '@internal/contract';
import type { ArchiveEvent, PromptEntry, ReplacedPair, SeqRange, SessionId } from '@internal/contract';
import { clipEventText, factsOf } from './curator-io.js';
import type { PackEntry, SentCitation } from './curator-io.js';
import { isEligible, isEligibleUser } from './rules.js';

// The one owner of what counts in a session and what a pack may hold of it. The scan counts with it, and the delivery
// and the review turn the events of a session into pack entries with it.

/** 1 has a proven mark of the person, 2 has none, 3 is not to be trusted. */
export type TrustClass = 1 | 2 | 3;

/** What the archive says about the origin of a session. `prompts: null` means Claude Code. */
export interface OriginFacts {
  readonly agent: string | null;
  readonly class: TrustClass;
  readonly notes: 'yes' | 'skip';
  readonly prompts: readonly PromptEntry[] | null;
  readonly imported: readonly SeqRange[];
  readonly undone: readonly SeqRange[];
  readonly estimated: readonly SeqRange[];
  readonly replaced: readonly ReplacedPair[];
}

export interface SessionRows {
  readonly sessionId: SessionId;
  readonly origin: OriginFacts;
  /** The events that the reads returned, in seq order. */
  readonly events: readonly ArchiveEvent[];
  /** The event count of the listed header. The origin of another agent knows no row above it. */
  readonly eventCount: number;
  /** True when no further read of the session follows. */
  readonly complete: boolean;
}

/** A row that was undone, replaced or imported counts for nothing. */
function droppedIn({ undone, imported, replaced }: OriginFacts): (seq: number) => boolean {
  const old = new Set(replaced.map(([seq]) => seq));
  return seq => old.has(seq) || within(undone, seq) || within(imported, seq);
}

/**
 * The prompts of another agent that count, from the seq of the first piece to the seq of the last. A session with
 * none sends nothing. Claude Code has no list, so it has none here.
 */
export function promptSpans(origin: OriginFacts, eventCount: number): ReadonlyMap<number, number> {
  const spans = new Map<number, number>();
  if (origin.notes === 'skip' || origin.agent === null) return spans;
  const dropped = droppedIn(origin);
  for (const [first, pieces, mark] of origin.prompts ?? []) {
    const last = first + pieces - 1;
    if (mark === 'no' || last > eventCount) continue;
    if (!Array.from({ length: pieces }, (_, at) => first + at).some(dropped)) spans.set(first, last);
  }
  return spans;
}

/** The rows of one prompt from `at`, as far as they are there with seqs in a row. */
function piecesAt(events: readonly ArchiveEvent[], at: number, last: number): readonly ArchiveEvent[] {
  const pieces: ArchiveEvent[] = [];
  for (const event of events.slice(at, at + last - (events[at]?.seq ?? last) + 1)) {
    const follows = pieces.length === 0 || event.seq === (pieces.at(-1)?.seq ?? 0) + 1;
    if (!follows || event.agent !== 'main' || (event.kind !== 'user' && event.kind !== 'system')) break;
    pieces.push(event);
  }
  return pieces;
}

/**
 * The pack entries of one session. A session of Claude Code gives its events as they are stored. Of another agent, a
 * prompt that counts is one user event with the joined text, and the answers and summaries go with it. Every other row
 * only moves the position. A prompt whose rest is on a later page is held back, with all that follows it.
 */
export function sessionEntries({ sessionId, origin, events, eventCount, complete }: SessionRows): readonly PackEntry[] {
  const facts = { sessionId, trust: origin.class, agent: origin.agent ?? 'unknown' };
  if (origin.prompts === null) {
    return events.map(event => ({ ...facts, event, estimated: within(origin.estimated, event.seq),
      ...(isEligibleUser(event) ? { mark: 'typed' as const } : {}) }));
  }
  const known = events.filter(event => event.seq <= eventCount);
  const spans = promptSpans(origin, eventCount);
  const marks = new Map(origin.prompts.map(([first, , mark]) => [first, mark]));
  const dropped = droppedIn(origin);
  const entries: PackEntry[] = [];
  for (let at = 0; at < known.length; at += 1) {
    const event = known[at]!;
    const last = spans.get(event.seq);
    if (last !== undefined) {
      const pieces = piecesAt(known, at, last);
      if (pieces.length === last - event.seq + 1) {
        const text = pieces.map(piece => piece.text).join('');
        const estimated = pieces.some(piece => within(origin.estimated, piece.seq));
        entries.push({ ...facts, event: { ...event, kind: 'user', text }, estimated, mark: marks.get(event.seq)!, toSeq: last });
        at += pieces.length - 1;
        continue;
      }
      if (!complete && at + pieces.length === known.length) break;
    }
    const answer = spans.size > 0 && isEligible(event) && event.kind !== 'user' && !dropped(event.seq);
    entries.push({ ...facts, event, estimated: within(origin.estimated, event.seq), ...(answer ? {} : { excluded: true }) });
  }
  return entries;
}

export interface TextEntry {
  readonly toSeq: number;
  readonly kind: SentCitation['kind'];
  readonly chars: number;
  readonly atMs: number | null;
}

/** Store sizes and times only. Use the same cut as the pack. */
export function textEntries(entries: readonly PackEntry[]): readonly TextEntry[] {
  return entries.flatMap(entry => {
    const { event } = entry;
    if (entry.excluded === true || !isEligible(event)) return [];
    return [{ toSeq: entry.toSeq ?? event.seq, kind: event.kind, chars: clipEventText(event.kind, event.text).length,
      atMs: factsOf(entry).atMs }];
  });
}

export interface PendingText {
  readonly chars: number;
  readonly oldestMs: number | null;
}

/** Count text after the cut. An estimated date uses the first scan time of the waiting text. */
export function pendingText(
  entries: readonly TextEntry[], afterSeq: number, nowMs: number, firstSeenMs: number | null,
): PendingText {
  const estimatedMs = firstSeenMs ?? nowMs;
  let chars = 0;
  let answer = 0;
  let oldestMs: number | null = null;
  for (const entry of entries) {
    if (entry.toSeq <= afterSeq) continue;
    if (entry.kind === 'assistant') {
      answer = entry.chars;
      continue;
    }
    chars += entry.chars;
    if (entry.kind === 'user') {
      chars += answer;
      answer = 0;
      const time = entry.atMs ?? estimatedMs;
      oldestMs = oldestMs === null ? time : Math.min(oldestMs, time);
    }
  }
  return { chars: chars + answer, oldestMs };
}
