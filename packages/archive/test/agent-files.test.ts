import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ok } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { fileChunks, openFiles } from '../src/agents/files.js';
import type { FormChunk, FormRow } from '../src/agents/form.js';

const KEY = Buffer.alloc(32, 7);
const BATCH = 1_000;
const MOST_CHUNKS = 10_000;

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agent-files-'));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

/** Files of invented lines of many lengths, some longer than a slice and some longer than a batch. */
function files(): { readonly path: string; readonly name: string }[] {
  return ['main', 'agent-more.jsonl'].map((name, file) => {
    const path = join(folder, `${file}.jsonl`);
    const lengths = Array.from({ length: 200 }, (_, n) => (n * 37 + file) % 97 + (n % 41 === 0 ? 1_500 : n % 13 === 0 ? 300 : 1));
    writeFileSync(path, lengths.map((length, n) => `${file}-${n}-${'x'.repeat(length)}\n`).join(''));
    return { path, name };
  });
}

interface Batch {
  readonly rows: readonly string[];
  readonly places: Readonly<Record<string, number>>;
}

/** The chunks of a read of the files, and the batches that they make. */
function read(sliceBytes: number): { readonly chunks: number; readonly batches: readonly Batch[] } {
  const opened = unwrap(openFiles(files(), KEY, undefined));
  const next = fileChunks(opened.files, BATCH, ({ file }, _first, rows) => line => {
    rows.push({
      nativeId: `${file.name}:${line.start}`, part: 0, time: null, sub: null, replaces: null, type: 'answer',
      text: line.bytes.toString('utf8'), imported: false,
    } satisfies FormRow);
    return ok(true);
  }, sliceBytes);
  const batches: Batch[] = [];
  let rows: string[] = [];
  let places: Record<string, number> = {};
  for (let chunks = 1; chunks <= MOST_CHUNKS; chunks += 1) {
    const chunk: FormChunk = unwrap(next());
    rows.push(...chunk.rows.map(row => row.nativeId as string));
    for (const [name, place] of Object.entries(chunk.files)) places[name] = place.offset;
    if (chunk.batchGoesOn !== true) {
      batches.push({ rows, places });
      rows = [];
      places = {};
    }
    if (chunk.done) return { chunks, batches };
  }
  throw new Error('The read did not end');
}

describe('the chunks of a read of files', () => {
  it('gives the same batches of rows and places when a batch comes in slices', () => {
    const whole = read(BATCH);
    for (const slice of [1, 64, 333, 999]) {
      expect(JSON.stringify(read(slice).batches) === JSON.stringify(whole.batches), `slice of ${slice}`).toBe(true);
    }
    expect(read(64).chunks).toBeGreaterThan(3 * whole.chunks);
    expect([whole.batches.length > 10, whole.batches.flatMap(batch => batch.rows).length]).toEqual([true, 400]);
  });

  it.each([
    ['in the first chunk', 20, [[2, 20, false, true]]],
    ['in a later chunk', 50, [[3, 30, true, false], [2, 50, false, true]]],
    ['at the border of two chunks', 30, [[3, 30, true, false], [0, 30, false, true]]],
    ['at the border of two batches', 100,
      [[3, 30, true, false], [3, 60, true, false], [3, 90, true, false], [1, 100, false, false], [0, 100, false, true]]],
  ])('ends the read at the line that the visitor refuses %s', (_name, end, expected) => {
    const path = join(folder, 'grown.jsonl');
    // Lines of 10 bytes, in batches of 100 bytes and slices of 30.
    writeFileSync(path, Array.from({ length: 30 }, (_, n) => `line-${String(n).padStart(4, '0')}\n`).join(''));
    const next = fileChunks(unwrap(openFiles([{ path, name: 'main' }], KEY, undefined)).files, 100, (_opened, _first, rows) => line => {
      if (line.start >= end) return ok(false);
      rows.push({ nativeId: null, part: 0, time: null, sub: null, replaces: null, type: 'answer', text: '', imported: false });
      return ok(true);
    }, 30);
    /** The rows, the place, `batchGoesOn` and `done` of each chunk. */
    const chunks: unknown[] = [];
    for (let n = 0; n < 20; n += 1) {
      const chunk = unwrap(next());
      chunks.push([chunk.rows.length, chunk.files['main']?.offset, chunk.batchGoesOn === true, chunk.done]);
      if (chunk.done) break;
    }

    expect(chunks).toEqual(expected);
  });

  it('gives a batch of a normal read in one chunk', () => {
    const named = files();
    const lineOf = (rows: FormRow[]) => () => {
      rows.push({ nativeId: null, part: 0, time: null, sub: null, replaces: null, type: 'answer', text: '', imported: false });
      return ok(true);
    };
    const first = unwrap(fileChunks(
      unwrap(openFiles(named, KEY, undefined)).files, 1_000_000, (_opened, _first, rows) => lineOf(rows), 1_000_000,
    )());
    const offsets = {
      files: Object.fromEntries(Object.entries(first.files).map(
        ([name, place]) => [name, { ...place, fingerprint: null, last_seq: 0, open_tool_pairs: {} }],
      )),
      unknown_entries: 0, oversize_entries: 0,
    };
    // Fewer new bytes than one batch.
    for (const { path } of named) appendFileSync(path, `${'y'.repeat(100)}\n`.repeat(4));

    const opened = unwrap(openFiles(named, KEY, offsets));
    const chunk = unwrap(fileChunks(opened.files, BATCH, (_opened, _first, rows) => lineOf(rows), 1)());

    expect([opened.fromStart, chunk.rows.length, chunk.done, chunk.batchGoesOn]).toEqual([false, 8, true, undefined]);
  });
});
