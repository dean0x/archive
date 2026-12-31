import { describe, expect, it } from 'vitest';
import { createCallTools, createPieceCounts, createSeenRows, createSeqSet } from '../src/agents/read-state.js';
import type { RowRef, SideMarks } from '../src/store/agent-file.js';

const KEY = Buffer.alloc(32, 7);
const ref = (seq: number): RowRef => ({ seq });

interface Row {
  readonly group: string | undefined;
  readonly seqs: readonly number[];
  undone: boolean;
}

/** The marks of a read by their definition, with one object for each row: the expected result of the compact form. */
function plainRows() {
  const rows: Row[] = [];
  const places = new Map<string, number>();
  return {
    add(nativeId: string | null, group: string | undefined, seqs: readonly number[]): void {
      if (nativeId !== null && !places.has(nativeId)) places.set(nativeId, rows.length);
      rows.push({ group, seqs, undone: false });
    },
    undo(from: { readonly row: number } | { readonly nativeId: string }): void {
      const start = 'row' in from ? from.row : places.get(from.nativeId);
      if (start === undefined || !Number.isSafeInteger(start) || start < 0) return;
      for (let at = start; at < rows.length; at += 1) (rows[at] as Row).undone = true;
    },
    marks(): SideMarks {
      const present = new Set(rows.filter(row => !row.undone).flatMap(row => row.seqs));
      const undone = new Set(rows.filter(row => row.undone).flatMap(row => row.seqs).filter(seq => !present.has(seq)));
      const groups = new Map<string, { now: Row; readonly seqs: Set<number> }>();
      for (const row of rows) {
        if (row.group === undefined || row.seqs.length === 0) continue;
        const group = groups.get(row.group) ?? { now: row, seqs: new Set<number>() };
        if (!row.undone || group.now.undone) group.now = row;
        for (const seq of row.seqs) group.seqs.add(seq);
        groups.set(row.group, group);
      }
      const replaced: (readonly [RowRef, RowRef])[] = [];
      for (const { now, seqs } of groups.values()) {
        for (const seq of seqs) {
          if (!now.seqs.includes(seq)) replaced.push([ref(seq), ref(now.seqs[0] as number)]);
        }
      }
      return { replaced, undone: [...undone].map(ref) };
    },
  };
}

/** Invented rows: forms of the same row, equal rows again, rows with no event and undone parts. */
function inventedRead(rows: number, ...targets: readonly Pick<ReturnType<typeof plainRows>, 'add' | 'undo'>[]): void {
  let state = 11;
  const next = (below: number): number => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
  const made: (readonly [nativeId: string, seqs: readonly number[]])[] = [];
  let seq = 0;
  for (let at = 0; at < rows; at += 1) {
    const roll = next(100);
    if (roll < 2) {
      const from = next(2) === 0 ? { row: next(at + 1) } : { nativeId: `row-${next(rows)}` };
      for (const target of targets) {
        target.undo(from);
        target.add(null, undefined, []);
      }
      continue;
    }
    // An equal row again, a new form of an old row, or a new row.
    const old = made.length > 0 && roll < 40 ? made[next(made.length)] : undefined;
    const nativeId = old?.[0] ?? (roll < 90 ? `row-${at}` : null);
    const again = old !== undefined && roll < 20;
    const seqs = again ? old[1] : Array.from({ length: roll % 7 === 0 ? 3 : 1 }, () => (seq += 1));
    if (nativeId !== null) made.push([nativeId, seqs]);
    for (const target of targets) {
      target.add(nativeId, nativeId === null ? undefined : `0\nanswer\n${nativeId}`, seqs);
    }
  }
}

describe('the rows of one read', () => {
  it('gives the marks of their definition, in the same order', () => {
    const plain = plainRows();
    const compact = createSeenRows(KEY);
    inventedRead(12_000, plain, compact);

    const expected = plain.marks();
    const marks = compact.marks(ref);

    expect([expected.replaced.length > 100, expected.undone.length > 100]).toEqual([true, true]);
    expect([marks.replaced.length, marks.undone.length]).toEqual([expected.replaced.length, expected.undone.length]);
    expect(JSON.stringify(marks) === JSON.stringify(expected)).toBe(true);
    expect(compact.length).toBe(12_000);
  });

  it('undoes from the first row of a native id, and not from an unknown one', () => {
    const rows = createSeenRows(KEY);
    rows.add('a', '0\nanswer\na', [1]);
    rows.add('b', '0\nanswer\nb', [2]);
    rows.add('a', '0\nanswer\na', [3]);

    rows.undo({ nativeId: 'c' });
    expect(rows.marks(ref).undone).toEqual([]);

    rows.undo({ nativeId: 'b' });
    expect(rows.marks(ref)).toEqual({ replaced: [[{ seq: 3 }, { seq: 1 }]], undone: [{ seq: 2 }, { seq: 3 }] });
  });
});

describe('the tools of the calls of one read', () => {
  it('gives each call id its tool, and the last one for an id that comes again', () => {
    const tools = createCallTools(KEY);
    tools.set('call_1', 'Bash');
    tools.set('call_2', 'Read');
    tools.set('', 'Grep');
    tools.set('call_1', 'Read');

    expect([tools.get('call_1'), tools.get('call_2'), tools.get(''), tools.get('call_3')])
      .toEqual(['Read', 'Read', 'Grep', undefined]);
    expect([tools.has('call_2'), tools.has('call_3')]).toEqual([true, false]);
  });

  it('keeps two call ids apart that differ only in an unpaired surrogate', () => {
    const tools = createCallTools(KEY);
    tools.set('call_\ud800', 'Bash');

    expect([tools.has('call_\udc00'), tools.has('call_�'), tools.get('call_\ud800')])
      .toEqual([false, false, 'Bash']);
  });
});

describe('a set of seqs', () => {
  it('counts each seq one time', () => {
    const seqs = createSeqSet(5);
    for (const seq of [1, 5, 1, 3, 5]) seqs.add(seq);

    expect(seqs.size).toBe(3);
  });
});

describe('the count of pieces of each prompt', () => {
  it('gives the last count of a prompt, and nothing for another seq or a seq over the limit', () => {
    const pieces = createPieceCounts([[2, 1, 'typed'], [9, 4, 'no'], [2, 3, 'typed'], [2_000_000_000, 2, 'no']], 100);

    expect([2, 9, 3, 500, 2_000_000_000].map(seq => pieces.get(seq))).toEqual([3, 4, undefined, undefined, undefined]);
  });
});
