import type { RowRef, SideMarks } from '../store/agent-file.js';
import { createColumn, createKeyTable } from '../store/key-table.js';
import type { Column } from '../store/key-table.js';
import { textDigest } from './identity.js';

/**
 * What one read keeps of its rows, calls and seqs. It grows with the events of a session, so it holds numbers in typed
 * arrays and a keyed digest in place of each native id, group and call id.
 */

export interface SeenRows {
  readonly length: number;
  /**
   * Take the next row. Rows with one `group` are forms of one row: a group is its part, its type and its native id, with
   * the native id last. A row with no event has no group and no seqs.
   */
  add(nativeId: string | null, group: string | undefined, seqs: readonly number[]): void;
  /** Mark the rows from a place up to the next position as not on the present branch. */
  undo(from: { readonly row: number } | { readonly nativeId: string }): void;
  /** The marks of the rows as they are now: each replaced row with the row that is present, and each undone row. */
  marks(ref: (seq: number) => RowRef): SideMarks;
}

export interface CallTools {
  has(callId: string): boolean;
  get(callId: string): string | undefined;
  set(callId: string, tool: string): void;
}

export interface SeqSet {
  readonly size: number;
  /** `seq` is from 1 to the last seq of the set. */
  add(seq: number): void;
  has(seq: number): boolean;
}

/** The place in a list of rows that means none. */
const NONE = -1;

interface Rows {
  readonly count: number;
  /** For each row, the number of its group plus 1, or 0. */
  readonly group: Column;
  /** For each row, the place in `seqs` after its last seq. */
  readonly end: Column;
  readonly seqs: Column;
  readonly undone: Column;
}

const startOf = (rows: Rows, at: number): number => (at === 0 ? 0 : rows.end.get(at - 1));

function seqsOf(rows: Rows, at: number): number[] {
  const seqs: number[] = [];
  for (let place = startOf(rows, at); place < rows.end.get(at); place += 1) seqs.push(rows.seqs.get(place));
  return seqs;
}

/** The seqs of the undone rows that no present row holds, each one time, in the order of the rows. */
function undoneSeqs(rows: Rows, top: number): readonly number[] {
  const taken = new Uint8Array(top + 1);
  for (let at = 0; at < rows.count; at += 1) {
    if (rows.undone.get(at) === 0) for (const seq of seqsOf(rows, at)) taken[seq] = 1;
  }
  const undone: number[] = [];
  for (let at = 0; at < rows.count; at += 1) {
    if (rows.undone.get(at) === 0) continue;
    for (const seq of seqsOf(rows, at)) {
      if (taken[seq] === 0) undone.push(seq);
      taken[seq] = 1;
    }
  }
  return undone;
}

/**
 * For each seq of a group that its present form does not hold: the seq and the first seq of that form. The groups come
 * in the order of their first rows, and the seqs of one group in the order of its rows. The present form is the last
 * row of the group on the present branch, else its last row.
 */
function replacedSeqs(rows: Rows, groups: number, top: number): readonly (readonly [old: number, present: number])[] {
  const first = new Int32Array(groups).fill(NONE);
  const last = new Int32Array(groups).fill(NONE);
  const present = new Int32Array(groups).fill(NONE);
  const next = new Int32Array(rows.count).fill(NONE);
  for (let at = 0; at < rows.count; at += 1) {
    const group = rows.group.get(at) - 1;
    if (group < 0) continue;
    if (first[group] === NONE) first[group] = at;
    else next[last[group] as number] = at;
    last[group] = at;
    const now = present[group] as number;
    if (now === NONE || rows.undone.get(at) === 0 || rows.undone.get(now) !== 0) present[group] = at;
  }
  /** For each seq, the number of the last group that listed it, plus 1. */
  const listed = new Uint32Array(top + 1);
  const replaced: (readonly [number, number])[] = [];
  for (let group = 0; group < groups; group += 1) {
    // A group of one row holds only its present form.
    if (first[group] === last[group]) continue;
    const now = seqsOf(rows, present[group] as number);
    for (let at = first[group] as number; at !== NONE; at = next[at] as number) {
      for (const seq of seqsOf(rows, at)) {
        if (listed[seq] === group + 1) continue;
        listed[seq] = group + 1;
        if (!now.includes(seq)) replaced.push([seq, now[0] as number]);
      }
    }
  }
  return replaced;
}

/** `key` is the HMAC key from `state.json`, as bytes. */
export function createSeenRows(key: Buffer): SeenRows {
  /** The position of the first row of each native id. */
  const places = createKeyTable();
  const groups = createKeyTable();
  const rows = {
    count: 0, group: createColumn(Uint32Array), end: createColumn(Uint32Array), seqs: createColumn(Uint32Array),
    undone: createColumn(Uint8Array),
  };
  let top = 0;

  const groupOf = (group: string): number => {
    const digest = textDigest(key, group);
    const known = groups.get(digest);
    if (known !== undefined) return known;
    const made = groups.size;
    groups.set(digest, made);
    return made;
  };

  return {
    get length() {
      return rows.count;
    },
    add(nativeId, group, seqs) {
      const at = rows.count;
      if (nativeId !== null) {
        const digest = textDigest(key, nativeId);
        if (!places.has(digest)) places.set(digest, at);
      }
      let end = startOf(rows, at);
      for (const seq of seqs) {
        rows.seqs.set(end, seq);
        end += 1;
        top = Math.max(top, seq);
      }
      rows.group.set(at, group === undefined || seqs.length === 0 ? 0 : groupOf(group) + 1);
      rows.end.set(at, end);
      rows.undone.set(at, 0);
      rows.count += 1;
    },
    undo(from) {
      const start = 'row' in from ? from.row : places.get(textDigest(key, from.nativeId));
      if (start === undefined || !Number.isSafeInteger(start) || start < 0) return;
      for (let at = start; at < rows.count; at += 1) rows.undone.set(at, 1);
    },
    marks: ref => ({
      replaced: replacedSeqs(rows, groups.size, top).map(([old, present]) => [ref(old), ref(present)] as const),
      undone: undoneSeqs(rows, top).map(ref),
    }),
  };
}

/** The tool name of each call, by its stored call id. */
export function createCallTools(key: Buffer): CallTools {
  const calls = createKeyTable();
  // A session calls few tools, many times each.
  const names: string[] = [];
  const numbers = new Map<string, number>();
  const get = (callId: string): string | undefined => {
    const number = calls.get(textDigest(key, callId));
    return number === undefined ? undefined : names[number];
  };
  return {
    get,
    has: callId => calls.has(textDigest(key, callId)),
    set(callId, tool) {
      let number = numbers.get(tool);
      if (number === undefined) {
        number = names.push(tool) - 1;
        numbers.set(tool, number);
      }
      calls.set(textDigest(key, callId), number);
    },
  };
}

/** A set of seqs from 1 to `last`, one byte for each. */
export function createSeqSet(last: number): SeqSet {
  const held = new Uint8Array(last + 1);
  let size = 0;
  return {
    get size() {
      return size;
    },
    add(seq) {
      if (held[seq] !== 0) return;
      held[seq] = 1;
      size += 1;
    },
    has: seq => held[seq] === 1,
  };
}

/**
 * For each stored prompt, by the seq of its first piece, the count of its pieces. A later entry of a seq stands. A seq
 * over `most` is the seq of no event.
 */
export function createPieceCounts(
  prompts: readonly (readonly [seq: number, pieces: number, ...unknown[]])[], most: number,
): { get(seq: number): number | undefined } {
  const top = prompts.reduce((highest, [seq]) => (seq <= most ? Math.max(highest, seq) : highest), 0);
  const counts = new Uint8Array(top + 1);
  for (const [seq, pieces] of prompts) {
    if (seq <= top) counts[seq] = pieces;
  }
  return { get: seq => (counts[seq] === 0 ? undefined : counts[seq]) };
}
