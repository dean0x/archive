import { existsSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { err } from '@internal/contract';
import type { ProjectRef, SourceFileOffset } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { captureSession, eventsFileText, storedEvents, storedFile } from '../../../tests/helpers/session-capture.js';
import {
  appendSourceFile, assistantEntry, inProcessRunner, jsonl, sourceFolder, summaryEntry, text, userEntry, writeSourceFile,
} from '../../../tests/helpers/transcript.js';
import { MAX_BATCH_BYTES, parseSession } from '../src/parser/session.js';
import {
  FINGERPRINT_BYTES, MAX_LINE_BYTES, heldRewritten, readHeldLines, readLineBefore, readSourceLines, sourceRewritten,
} from '../src/parser/source-reader.js';
import type { ReadOptions, ReadOutcome } from '../src/parser/source-reader.js';
import { checkActiveProject } from '../src/project.js';
import { STATE_PATH } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';
import { readState } from '../src/store/state.js';
import { MAX_BATCH_EVENTS } from '../src/store/writer.js';

let p: ProjectRef;
let folder: string;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot()));
  unwrap(repairAtStart(p));
  folder = sourceFolder();
});
afterEach(() => {
  rmSync(p.root, { recursive: true });
  rmSync(folder, { recursive: true });
});

const key = () => Buffer.from(unwrap(readState(p)).hmac_key, 'hex');
const stored = (outcome: ReadOutcome): SourceFileOffset => ({ ...outcome.offsets, last_seq: 0, open_tool_pairs: {} });

function read(path: string, previous?: SourceFileOffset, extra: Partial<ReadOptions> = {}) {
  const lines: string[] = [];
  const keys: string[] = [];
  const outcome = unwrap(readSourceLines(path, { key: key(), name: 'x.jsonl', previous, maxBytes: 1 << 30, ...extra }, () => ({
    ok: true,
    value: line => {
      lines.push(line.bytes.toString('utf8'));
      keys.push(unwrap(line.hashKey()));
      return { ok: true, value: true };
    },
  })));
  return { outcome, lines, keys };
}

const sources = (path: string) => [{ key: 'main', path }];
const entries = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => userEntry(from + i, `turn ${from + i}`, {}, p.root));

it('takes complete lines only and takes a partial last line once it is complete', () => {
  const path = writeSourceFile(folder, 'a.jsonl', 'one\ntwo\npart');
  const first = read(path);
  expect(first.lines).toEqual(['one', 'two']);
  expect(first.outcome).toMatchObject({ complete: true, rescanned: false, offsets: { offset: 8, size: 12 } });

  appendSourceFile(path, 'ial\nthree\n');
  const next = read(path, stored(first.outcome));
  expect(next.lines).toEqual(['partial', 'three']);
  expect(next.outcome.offsets).toMatchObject({ offset: 22, size: 22 });
});

it('reads the lines of bytes in memory with the offsets and fingerprints of a file, and gives each line its start', () => {
  const content = 'one\ntwo\npart';
  const starts: number[] = [];
  const memory = unwrap(readHeldLines(Buffer.from(content), 5, { key: key(), name: 'x.jsonl', previous: undefined, maxBytes: 1 << 20 },
    () => ({ ok: true, value: line => { starts.push(line.start); return { ok: true, value: true }; } })));

  expect(starts).toEqual([0, 4]);
  const file = read(writeSourceFile(folder, 'a.jsonl', content)).outcome;
  expect(memory).toEqual({ ...file, offsets: { ...file.offsets, mtime_ms: 5 } });
});

it('tells a rewritten source from a source that only grew, for a file and for bytes in memory', () => {
  const path = writeSourceFile(folder, 'a.jsonl', 'one\ntwo\n');
  const previous = stored(read(path).outcome);
  const grown = 'one\ntwo\nthree\n';
  const rewritten = 'uno\ndos\ntres\n';

  expect([grown, rewritten].map(text => unwrap(heldRewritten(Buffer.from(text), key(), previous)))).toEqual([false, true]);
  appendSourceFile(path, 'three\n');
  expect(unwrap(sourceRewritten(path, key(), previous))).toBe(false);
  expect(unwrap(sourceRewritten(writeSourceFile(folder, 'a.jsonl', rewritten), key(), previous))).toBe(true);
});

it('skips a line over 8 MB, counts it, and goes on with the next line', () => {
  const path = writeSourceFile(folder, 'a.jsonl', `before\n${'x'.repeat(MAX_LINE_BYTES + 1)}\nafter\n`);
  const result = read(path);
  expect(result.lines).toEqual(['before', 'after']);
  expect(result.outcome.oversize).toBe(1);
  expect(result.outcome.offsets.offset).toBe(result.outcome.offsets.size);
});

it('gives a line of exactly 8 MB and leaves an unfinished oversize line uncounted', () => {
  const path = writeSourceFile(folder, 'a.jsonl', `${'y'.repeat(MAX_LINE_BYTES)}\n${'z'.repeat(MAX_LINE_BYTES + 5)}`);
  const result = read(path);
  expect(result.lines.map(line => line.length)).toEqual([MAX_LINE_BYTES]);
  expect(result.outcome).toMatchObject({ oversize: 0, offsets: { offset: MAX_LINE_BYTES + 1 } });
});

it('hashes the line number of the file, so equal lines get different keys and a later run keeps them', () => {
  const same = JSON.stringify(summaryEntry('same'));
  const path = writeSourceFile(folder, 'a.jsonl', `${same}\n${same}\n${same}\n`);
  const all = read(path);
  expect(new Set(all.keys).size).toBe(3);
  expect(all.keys[0]).toMatch(/^h:[0-9a-f]{32}$/u);

  const firstTwo = read(writeSourceFile(folder, 'b.jsonl', `${same}\n${same}\n`));
  const later = writeSourceFile(folder, 'b.jsonl', `${same}\n${same}\n${same}\n`);
  expect(read(later, stored(firstTwo.outcome)).keys).toEqual([all.keys[2]]);
});

it('stops before a line that the visitor refuses and leaves the offset at its start', () => {
  const path = writeSourceFile(folder, 'a.jsonl', 'one\ntwo\nthree\n');
  let seen = 0;
  const outcome = unwrap(readSourceLines(path, { key: key(), name: 'x', previous: undefined, maxBytes: 1 << 20 }, () => ({
    ok: true, value: () => ({ ok: true, value: (seen += 1) < 3 }),
  })));
  expect(outcome).toMatchObject({ complete: false, offsets: { offset: 8 } });
});

it('stops at a line boundary once the byte bound is reached', () => {
  const path = writeSourceFile(folder, 'a.jsonl', 'one\ntwo\nthree\n');
  const result = read(path, undefined, { maxBytes: 5 });
  expect(result.lines).toEqual(['one', 'two']);
  expect(result.outcome).toMatchObject({ complete: false, offsets: { offset: 8 } });
  expect(readSourceLines(path, { key: key(), name: 'x', previous: undefined, maxBytes: 0 }, () => err('INTERNAL'))).toEqual(err('BAD_INPUT'));
});

it('reads again from the start when the source shrank or a fingerprint changed, and not for an append', () => {
  const body = `${'a'.repeat(100)}\n`.repeat(100);
  const path = writeSourceFile(folder, 'a.jsonl', body);
  const first = read(path);
  expect(first.outcome.offsets.offset).toBe(body.length);

  appendSourceFile(path, 'more\n');
  expect(read(path, stored(first.outcome)).outcome.rescanned).toBe(false);

  writeFileSync(path, body.slice(0, 5_000));
  expect(read(path, stored(first.outcome)).outcome.rescanned).toBe(true);

  writeFileSync(path, `b${body.slice(1)}more\n`);
  expect(read(path, stored(first.outcome)).outcome.rescanned).toBe(true);

  writeFileSync(path, `${body.slice(0, body.length - 20)}${'c'.repeat(19)}\nmore\n`);
  const tail = read(path, stored(first.outcome));
  expect(tail.outcome.rescanned).toBe(true);
  expect(tail.lines.length).toBe(101);
});

it('does not see a same-length rewrite of a middle line when the head and the tail are unchanged', () => {
  const lines = Array.from({ length: 60 }, (_, i) => `${String(i).padStart(3, '0')}-${'m'.repeat(300)}`);
  const path = writeSourceFile(folder, 'a.jsonl', `${lines.join('\n')}\n`);
  const first = read(path);
  expect(first.outcome.offsets.offset).toBeGreaterThan(3 * FINGERPRINT_BYTES);
  lines[30] = `030-${'n'.repeat(300)}`;
  writeFileSync(path, `${lines.join('\n')}\n`);
  expect(read(path, stored(first.outcome)).outcome.rescanned).toBe(false);
});

it('refuses a source that is a link and reports a missing source', () => {
  const real = writeSourceFile(folder, 'real.jsonl', 'one\n');
  symlinkSync(real, join(folder, 'link.jsonl'));
  const options = { key: key(), name: 'x', previous: undefined, maxBytes: 1 << 20 };
  expect(readSourceLines(join(folder, 'link.jsonl'), options, () => err('INTERNAL'))).toEqual(err('UNTRUSTED_FILE'));
  expect(readSourceLines(join(folder, 'none.jsonl'), options, () => err('INTERNAL'))).toEqual(err('NOT_FOUND'));
});

it('captures a source line over 8 MB as no event, counts it, and captures the lines around it', async () => {
  const first = JSON.stringify(userEntry(1, 'first turn', {}, p.root));
  const last = JSON.stringify(userEntry(2, 'last turn', {}, p.root));
  const path = writeSourceFile(folder, 'a.jsonl', `${first}\n${'x'.repeat(MAX_LINE_BYTES + 1)}\n${last}\n`);
  await captureSession(p, SESSION, { sources: sources(path) });
  expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['first turn', 'last turn']);
  expect(storedFile(p, SESSION)?.offset).toBe(first.length + MAX_LINE_BYTES + last.length + 4);
});

it('writes the new events of an appended source and nothing for a source with no new line', async () => {
  const path = writeSourceFile(folder, 'a.jsonl', jsonl(entries(1, 4)));
  expect((await captureSession(p, SESSION, { sources: sources(path) })).written?.appended).toBe(3);
  expect((await captureSession(p, SESSION, { sources: sources(path) })).parsed.batch).toBeUndefined();

  appendSourceFile(path, jsonl(entries(4, 6)));
  expect((await captureSession(p, SESSION, { sources: sources(path) })).written?.appended).toBe(2);
  expect(storedEvents(p, SESSION).map(event => event.seq)).toEqual([1, 2, 3, 4, 5]);
});

it('rescans a trimmed or rewritten source with no duplicate and no lost event', async () => {
  const path = writeSourceFile(folder, 'a.jsonl', jsonl(entries(1, 6)));
  await captureSession(p, SESSION, { sources: sources(path) });

  // Trimmed: the first entry is gone and a new one is added.
  writeFileSync(path, jsonl(entries(2, 7)));
  expect((await captureSession(p, SESSION, { sources: sources(path) })).written?.appended).toBe(1);

  // Rewritten at its head: a new first entry shifts every offset.
  writeFileSync(path, jsonl([userEntry(20, 'inserted', {}, p.root), ...entries(2, 7)]));
  expect((await captureSession(p, SESSION, { sources: sources(path) })).written?.appended).toBe(1);

  // Rewritten near its tail: the last entry is replaced.
  const lines = jsonl([userEntry(20, 'inserted', {}, p.root), ...entries(2, 6), userEntry(30, 'changed', {}, p.root)]);
  writeFileSync(path, lines);
  expect((await captureSession(p, SESSION, { sources: sources(path) })).written?.appended).toBe(1);

  const texts = storedEvents(p, SESSION).map(event => event.text);
  expect(texts).toEqual(['turn 1', 'turn 2', 'turn 3', 'turn 4', 'turn 5', 'turn 6', 'inserted', 'changed']);
  expect(new Set(storedEvents(p, SESSION).map(event => event.source_uid)).size).toBe(8);
});

/** Capture until the parser has read the whole source. Return the number of batches. */
async function captureAll(path: string): Promise<number> {
  for (let batches = 1; batches <= 10; batches += 1) {
    if ((await captureSession(p, SESSION, { sources: sources(path) })).parsed.done) return batches;
  }
  throw new Error('The capture did not end.');
}

it.each([
  { bound: 'bytes', added: [userEntry(2_000, 'inserted', {}, '/work')], filler: ['x'.repeat(MAX_BATCH_BYTES)] },
  { bound: 'events', added: Array.from({ length: MAX_BATCH_EVENTS + 1 }, (_, i) => userEntry(2_000 + i, 'inserted', {}, '/work')), filler: [] },
])('rescans a source in several batches with no duplicate at the bound of $bound', async ({ added, filler }) => {
  const old = [...entries(1, 3), ...filler, ...entries(3, 6)];
  const path = writeSourceFile(folder, 'a.jsonl', jsonl(old));
  await captureAll(path);
  writeFileSync(path, jsonl([...added, ...old]));
  expect(await captureAll(path)).toBeGreaterThan(1);

  const lines = eventsFileText(p, SESSION).trim().split('\n').map(line => JSON.parse(line) as { source_uid: string });
  expect(lines).toHaveLength(5 + added.length);
  expect(new Set(lines.map(line => line.source_uid)).size).toBe(lines.length);
  expect(storedFile(p, SESSION)?.fingerprint).toBeNull();
});

it('does not capture a same-length rewrite of a middle line again (the accepted limit)', async () => {
  const body = (middle: string) => jsonl([
    ...entries(1, 31), userEntry(31, middle, {}, p.root), ...entries(32, 62),
  ]);
  const path = writeSourceFile(folder, 'a.jsonl', body('m'.repeat(40)));
  await captureSession(p, SESSION, { sources: sources(path) });
  expect(storedFile(p, SESSION)?.offset).toBeGreaterThan(3 * FINGERPRINT_BYTES);

  writeFileSync(path, body('n'.repeat(40)));
  const again = await captureSession(p, SESSION, { sources: sources(path) });
  expect(again.written).toMatchObject({ appended: 0 });
  const texts = storedEvents(p, SESSION).map(event => event.text);
  expect(texts).toContain('m'.repeat(40));
  expect(texts).not.toContain('n'.repeat(40));
});

it('skips the events that a capture appended before it stopped at the offsets write', async () => {
  const path = writeSourceFile(folder, 'a.jsonl', jsonl(entries(1, 4)));
  // A throw in a step stands for a kill: the lock wrapper turns it into INTERNAL and the files stay as they are.
  await expect(captureSession(p, SESSION, {
    sources: sources(path),
    write: { onStep: step => { if (step === 'source') throw new Error('kill'); } },
  })).rejects.toThrow('INTERNAL');
  expect(eventsFileText(p, SESSION).trim().split('\n')).toHaveLength(3);
  expect(storedFile(p, SESSION)).toBeUndefined();

  appendSourceFile(path, jsonl(entries(4, 6)));
  const rerun = await captureSession(p, SESSION, { sources: sources(path) });
  expect(rerun.written).toMatchObject({ outcome: 'published', appended: 2, eventCount: 5 });
  expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['turn 1', 'turn 2', 'turn 3', 'turn 4', 'turn 5']);
});

it('gets past a full batch of skipped lines before the first managed event', async () => {
  const path = writeSourceFile(folder, 'a.jsonl', jsonl([summaryEntry('untimed'), 'x'.repeat(MAX_BATCH_BYTES), ...entries(1, 2)]));
  const parsed = unwrap(await parseSession({
    p, sessionId: SESSION, sources: sources(path), head: null, endedAt: null, runner: inProcessRunner,
    consentAt: '2000-01-01T00:00:00.000Z',
  }));
  expect(parsed.skippedSummaries).toBe(1);
  expect(parsed.batch?.events.map(event => event.text)).toEqual(['turn 1']);
});

it('takes a source of many entries in batches of at most 1,000 events', async () => {
  const path = writeSourceFile(folder, 'a.jsonl', jsonl(entries(1, 1_007)));
  const first = await captureSession(p, SESSION, { sources: sources(path) });
  expect(first).toMatchObject({ parsed: { done: false }, written: { appended: 1_000 } });
  const second = await captureSession(p, SESSION, { sources: sources(path) });
  expect(second).toMatchObject({ parsed: { done: true }, written: { appended: 6 } });
  expect(eventsFileText(p, SESSION).trim().split('\n')).toHaveLength(1_006);
});

const AGENT = 'agent-abc.jsonl';
const storedKeys = () => ['main', AGENT].filter(name => storedFile(p, SESSION, name) !== undefined);

it('drops the offsets of a source that is gone and keeps the offsets of a source that it did not read', async () => {
  const main = writeSourceFile(folder, 'a.jsonl', jsonl(entries(1, 3)));
  const agent = writeSourceFile(folder, AGENT, jsonl([assistantEntry(10, [text('from the agent')], {}, p.root)]));
  await captureSession(p, SESSION, { sources: [{ key: 'main', path: main }, { key: AGENT, path: agent }] });
  expect(storedKeys()).toEqual(['main', AGENT]);

  appendSourceFile(main, jsonl(entries(3, 4)));
  await captureSession(p, SESSION, { sources: sources(main) });
  expect(storedKeys()).toEqual(['main', AGENT]);

  rmSync(agent);
  await captureSession(p, SESSION, { sources: [{ key: 'main', path: main }, { key: AGENT, path: agent }] });
  expect(storedKeys()).toEqual(['main']);
});

it('refuses to run without the key of the state file and writes nothing', async () => {
  const bare = unwrap(checkActiveProject(initializedRoot()));
  const path = writeSourceFile(folder, 'a.jsonl', jsonl(entries(1, 2)));
  const result = await parseSession({
    p: bare, sessionId: SESSION, sources: sources(path), head: null, endedAt: null,
    runner: { redact: () => Promise.reject(new Error('unused')), close: () => undefined },
  });
  expect(result).toEqual(err('NOT_FOUND'));
  expect(existsSync(join(bare.root, STATE_PATH))).toBe(false);
  rmSync(bare.root, { recursive: true });
});

it.each<readonly [string, string, number, string | undefined]>([
  ['the line that ends there', 'one\ntwo\n', 8, 'two'],
  ['the first line', 'one\ntwo\n', 4, 'one'],
  ['a line that is longer than one block', `one\n${'x'.repeat(200_000)}\n`, 200_005, 'x'.repeat(200_000)],
  ['a place in the middle of a line', 'one\ntwo\n', 6, undefined],
  ['the start of the file', 'one\n', 0, undefined],
  ['a line over the line cap', `one\n${'x'.repeat(MAX_LINE_BYTES + 1)}\n`, MAX_LINE_BYTES + 6, undefined],
])('reads before a place %s', (_name, content, end, expected) => {
  const path = join(folder, 'lines.jsonl');
  writeFileSync(path, content);

  const line = unwrap(readLineBefore(path, end));

  expect([line?.length, line?.toString() === expected || expected === undefined]).toEqual([expected?.length, true]);
});
