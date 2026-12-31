import { appendFileSync, openSync, ftruncateSync, closeSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, parseAgentKey } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { batchesOf } from '../../../tests/helpers/form-batches.js';
import { sourceFolder } from '../../../tests/helpers/transcript.js';
import { MAX_DOCUMENT_BYTES, documentSource, readDocument, readStable } from '../src/agents/document.js';
import type { DocumentItem, DocumentOptions } from '../src/agents/document.js';
import type { FormRow, FormSession } from '../src/agents/form.js';

const session: FormSession = {
  agent: unwrap(parseAgentKey('cline')), way: 'reader', nativeId: 'invented', folder: '/invented',
  startedAt: { at: '2026-12-29T09:00:00.000Z', exact: true }, productVersion: null, gitBranch: null, copyOf: null,
  parent: null,
};

let folder: string;
let file: string;
beforeEach(() => {
  folder = sourceFolder();
  file = join(folder, 'document.json');
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const answer = (text: string): FormRow =>
  ({ nativeId: text, part: 0, time: null, sub: null, replaces: null, type: 'answer', text, imported: false });

/** A format with a list of texts, each one an answer. A null is an item that the format can not take whole. */
const listForm = (document: unknown) => {
  const items = (document as { items?: unknown }).items;
  return Array.isArray(items)
    ? ok({
      items: items.length,
      item: (at: number): DocumentItem => (typeof items[at] === 'string'
        ? { rows: [answer(items[at] as string)] } : { rows: [], partial: true }),
    })
    : err('BAD_INPUT' as const);
};

const write = (items: readonly unknown[]): void => writeFileSync(file, JSON.stringify({ items }));
const source = (over: Partial<DocumentOptions> = {}) =>
  documentSource({ session, reader: '1', path: file, rows: listForm, ...over });
const read = (over: Partial<DocumentOptions> = {}) => batchesOf(unwrap(source(over).open(undefined)));
const textsOf = (over: Partial<DocumentOptions> = {}): string[] =>
  read(over).batches.flatMap(batch => batch.rows.flatMap(row => ('text' in row ? [row.text] : [])));
const chunks = (over: Partial<DocumentOptions> = {}) => {
  const opened = unwrap(source(over).open(undefined));
  const all = [];
  for (let at = 0; at < 1_000; at += 1) {
    const chunk = unwrap(opened.next());
    all.push(chunk);
    if (chunk.done) return all;
  }
  throw new Error('The read did not end');
};

describe('the read of a document', () => {
  it('gives the value of a whole document', () => {
    write(['one']);

    expect(readDocument(file)).toEqual(ok({ items: ['one'] }));
  });

  it.each([['an empty file', ''], ['a cut file', '{"items": ["one", "tw']])(
    'gives a fault that holds for %s that does not change', (_name, bytes) => {
      writeFileSync(file, bytes);

      expect(readDocument(file)).toEqual(err('BAD_INPUT'));
      expect(source().open(undefined)).toEqual(err('BAD_INPUT'));
    });

  it.each<readonly [string, () => void]>([
    ['grows', () => appendFileSync(file, ' ')],
    ['is emptied', () => { const fd = openSync(file, 'r+'); ftruncateSync(fd, 0); closeSync(fd); }],
    ['is written again with the same size', () => writeFileSync(file, JSON.stringify({ items: ['two'] }))],
    ['goes away', () => rmSync(file)],
  ])('gives a code that passes for a file that %s during the read', (_name, change) => {
    write(['one']);

    expect(readStable(file, MAX_DOCUMENT_BYTES, { afterRead: change })).toEqual(err('CONCURRENT_CHANGE'));
  });

  it('gives a code that passes for a file that is not there', () => {
    expect(readDocument(file)).toEqual(err('CONCURRENT_CHANGE'));
  });

  it('refuses a file over the limit and does not open it', () => {
    write(['one']);
    let opened = false;

    expect(readStable(file, 4, { afterRead: () => { opened = true; } })).toEqual(err('INPUT_TOO_LARGE'));
    expect(source({ maxBytes: 4 }).open(undefined)).toEqual(err('INPUT_TOO_LARGE'));
    expect(opened).toBe(false);
  });

  it('takes a document of at most 64 MiB', () => {
    expect(MAX_DOCUMENT_BYTES).toBe(64 * 1024 * 1024);
  });

  it('follows no link', () => {
    write(['one']);
    symlinkSync(file, join(folder, 'link.json'));

    expect(readDocument(join(folder, 'link.json'))).toEqual(err('UNTRUSTED_FILE'));
  });
});

describe('the rows of a document', () => {
  it('reads from the start each time, also with stored offsets', () => {
    write(['one', 'two']);
    const first = unwrap(source().open(undefined));
    const offsets = unwrap(first.next()).files;
    const again = unwrap(source().open({
      files: { main: { ...offsets['main']!, fingerprint: null, last_seq: 2, open_tool_pairs: {} } },
      unknown_entries: 0, oversize_entries: 0,
    }));

    expect([first.fromStart, again.fromStart]).toEqual([true, true]);
    expect(unwrap(again.next()).rows).toHaveLength(2);
  });

  it('gives its rows in chunks, and each chunk holds the size of the document as its place', () => {
    write(['one', 'two', 'three']);
    const all = chunks({ chunkBytes: 300 });

    expect(all.map(chunk => chunk.rows.length)).toEqual([2, 1]);
    expect(all.map(chunk => chunk.done)).toEqual([false, true]);
    expect(all.map(chunk => chunk.whole)).toEqual([undefined, true]);
    const size = Buffer.byteLength(JSON.stringify({ items: ['one', 'two', 'three'] }));
    expect(all.map(chunk => [chunk.files['main']?.offset, chunk.files['main']?.size])).toEqual([[size, size], [size, size]]);
    expect(textsOf({ chunkBytes: 1 })).toEqual(['one', 'two', 'three']);
  });

  it('is never whole with no item', () => {
    write([]);

    expect(chunks()).toEqual([expect.objectContaining({ rows: [], done: true })]);
    expect(chunks()[0]?.whole).toBeUndefined();
  });

  it('is not whole with an item that is not taken whole', () => {
    write(['one', null, 'two']);

    expect(chunks().at(-1)?.whole).toBeUndefined();
    expect(textsOf()).toEqual(['one', 'two']);
  });

  it('opens an unchanged document one time for two reads of one source', () => {
    write(['one']);
    let reads = 0;
    const one = source({ afterRead: () => { reads += 1; } });
    unwrap(one.open(undefined));
    unwrap(one.open(undefined));
    expect(reads).toBe(1);

    write(['one', 'two']);
    unwrap(one.open(undefined));

    expect(reads).toBe(2);
  });

  it('gives the fault of its format', () => {
    writeFileSync(file, '{}');

    expect(source().open(undefined)).toEqual(err('BAD_INPUT'));
  });
});
