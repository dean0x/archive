import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isSourceUid } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { storePath } from '../src/guards.js';
import { checkActiveProject } from '../src/project.js';
import { createKeyTable } from '../src/store/key-table.js';
import { sessionPaths } from '../src/store/paths.js';
import { storedSourceKeys } from '../src/store/sources.js';

const SESSION = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
const paths = unwrap(sessionPaths(SESSION, 2026, 12));
/** The longest line that a scan reads, without its newline. */
const LINE_BYTES = 256 * 1024;

let p: ProjectRef;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot()));
  mkdirSync(dirname(storePath(p, paths.events)), { recursive: true, mode: 0o700 });
});

const writeEvents = (text: string): void => writeFileSync(storePath(p, paths.events), text, { mode: 0o600 });

/** What a line holds by the plain read of it: the first field in the line, taken as text and tested as a whole. */
function plainKey(line: string): string | undefined {
  const bytes = Buffer.from(line);
  const field = Buffer.from('"source_uid":"');
  const found = bytes.indexOf(field);
  const from = found + field.length;
  const end = found < 0 ? -1 : bytes.indexOf(0x22, from);
  const uid = end < 0 ? '' : bytes.toString('latin1', from, end);
  return isSourceUid(uid) ? uid : undefined;
}

/** The same numbers in each run. */
function seeded(seed: number): (below: number) => number {
  let state = seed;
  return below => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state % below;
  };
}

const next = seeded(0x2f6b91);
const hex = (length: number): string => Array.from({ length }, () => '0123456789abcdef'[next(16)]).join('');
/** One digit of the hash is a letter in upper case. */
const upper = (): string => {
  const at = next(32);
  const digits = hex(32);
  return `${digits.slice(0, at)}${'ABCDEF'[next(6)]}${digits.slice(at + 1)}`;
};
const session = (): string => `${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`;

/** Keys that a store can hold, and keys that are refused. */
const KEYS: readonly (() => string)[] = [
  () => `h:${hex(32)}:0`, () => `h:${hex(32)}:9`, () => `h:${hex(32)}:10`, () => `h:${hex(32)}:${next(100_000)}`,
  () => `h:${hex(32)}:100000000000000`, () => `h:${hex(32)}:1000000000000000`, () => `h:${hex(32)}:9007199254740991`,
  () => `h:${hex(32)}:9007199254740992`, () => `h:${hex(32)}:9999999999999999`, () => `h:${hex(32)}:10000000000000000`,
  () => `h:${hex(32)}:01`, () => `h:${hex(32)}:00`, () => `h:${upper()}:1`, () => `h:${hex(31)}:1`,
  () => `h:${hex(33)}:1`, () => `h:${hex(31)}g:1`, () => `h:${hex(32)}`, () => `h:${hex(32)}:`,
  () => `h:${hex(32)}:-1`, () => `h:${hex(32)}:1.5`, () => `${session()}:0`, () => `${session()}:${next(1_000)}`,
  () => `${session()}:01`, () => `x:${hex(32)}:1`, () => `h:${hex(32)}:1:2`, () => '', () => `h:${hex(64)}:1`,
  () => `h:${hex(32)}\\n:1`, () => `h:${hex(32)}é:1`,
];

const body = (): string => 'w'.repeat(next(120));
const field = (key: string): string => `"source_uid":"${key}"`;
/** The forms of a line. The first is the form that the writer makes. */
const SHAPES: readonly ((key: string) => string)[] = [
  key => `{"seq":1,"text":"${body()}",${field(key)}}`,
  key => `{${field(key)},"seq":1,"text":"${body()}"}`,
  key => `{"seq":1,${field(key)},"text":"${body()}"}`,
  key => `{"seq":1,${field(key)} }`,
  key => `{"seq":1,${field(key)}}\r`,
  key => `{"seq":1,${field(key)}}}`,
  key => `{"seq":1,${field(key)}`,
  key => `{"seq":1,"source_uid":"${key}}`,
  key => `{"text":"${body()} \\"source_uid\\":\\"h:${'0'.repeat(32)}:1\\"",${field(key)}}`,
  key => `{${field(key)},"text":"\\"source_uid\\":\\"h:${'0'.repeat(32)}:1\\""}`,
  key => `{"text":"\\"source_uid\\":\\"${key}\\""}`,
  key => `{"seq":1,"source_uix":"${key}"}`,
  key => `{"seq":1,"other":"${key}"}`,
  key => `${key}"}`,
  key => `${field(key)}}`,
];

const inventedLines = (rounds: number): string[] =>
  Array.from({ length: rounds }, () => KEYS.flatMap(key => SHAPES.map(shape => shape(key())))).flat();

/** Read one file, and give the difference from the plain read of its lines, or nothing. */
function difference(lines: readonly string[], unfinished = ''): string | undefined {
  writeEvents(`${lines.map(line => `${line}\n`).join('')}${unfinished}`);
  const plain = new Map<string, number>();
  let refused = false;
  for (const [at, line] of lines.entries()) {
    const uid = plainKey(line);
    if (uid === undefined) refused = true;
    else plain.set(uid, at + 1);
  }
  const read = storedSourceKeys(p, paths);
  if (refused) return !read.ok && read.error.code === 'IO_ERROR' ? undefined : 'not refused';
  if (!read.ok || read.value === 'over') return 'refused';
  const { keys, lastSeq } = read.value;
  if (lastSeq !== lines.length) return 'seq';
  if (keys.size !== plain.size) return 'size';
  if ([...plain].some(([uid, seq]) => keys.get(uid) !== seq)) return 'value';
  // The counts for each hash are equal too, so an entry holds the number that its text gives.
  const table = createKeyTable();
  for (const [uid, seq] of plain) table.set(uid, seq);
  const [expected, counted] = [table.countByHash(lines.length), keys.countByHash(lines.length)];
  const heads = [...plain.keys()].map(uid => uid.slice(0, uid.lastIndexOf(':')));
  return counted.size === expected.size && heads.every(head => counted.get(head) === expected.get(head))
    ? undefined : 'counts';
}

describe('the stored keys of a session', () => {
  it('gives for each invented line what the plain read of the line gives', () => {
    const lines = inventedLines(6);

    const wrong = lines.map(line => [difference([line]), line.slice(0, 200)] as const).filter(([found]) => found);

    expect(lines.length).toBeGreaterThanOrEqual(2_000);
    expect([wrong.length, wrong.slice(0, 3)]).toEqual([0, []]);
  });

  it('gives a key in two lines the seq of the later line', () => {
    const accepted = inventedLines(6).filter(line => plainKey(line) !== undefined);
    const lines = Array.from({ length: 3_000 }, () => accepted[next(accepted.length)] as string);

    expect(new Set(lines).size).toBeLessThan(lines.length);
    expect(difference(lines)).toBeUndefined();
  });

  it('takes no key of a last line with no newline', () => {
    const [first, second] = [`h:${hex(32)}:0`, `h:${hex(32)}:0`];

    expect(difference([`{${field(first)}}`], `{${field(second)}}`)).toBeUndefined();
    const read = unwrap(storedSourceKeys(p, paths));
    expect(read !== 'over' && [read.lastSeq, read.keys.has(first), read.keys.has(second)]).toEqual([1, true, false]);
  });

  it('reads a line of the greatest length, and refuses a longer one', () => {
    const key = `h:${hex(32)}:3`;
    const last = (bytes: number): string => `{"text":"${'w'.repeat(bytes - 12 - field(key).length)}",${field(key)}}`;
    const first = (bytes: number): string => `{${field(key)},"text":"${'w'.repeat(bytes - 12 - field(key).length)}"}`;

    for (const line of [last(LINE_BYTES), first(LINE_BYTES)]) {
      expect(Buffer.byteLength(line)).toBe(LINE_BYTES);
      expect(difference([line])).toBeUndefined();
    }
    writeEvents(`${last(LINE_BYTES + 1)}\n`);
    expect(storedSourceKeys(p, paths)).toMatchObject({ ok: false, error: { code: 'INPUT_TOO_LARGE' } });
  });

  it('gives the same keys for each count that is known at the start', () => {
    const keys = Array.from({ length: 100 }, (_, n) => `h:${hex(32)}:${n}`);
    writeEvents(keys.map(key => `{${field(key)}}\n`).join(''));

    for (const known of [0, 1, 100, 10_000_000, Number.MAX_SAFE_INTEGER, -1, Number.NaN]) {
      const read = unwrap(storedSourceKeys(p, paths, undefined, known));
      expect(read !== 'over' && [read.keys.size, keys.every((key, at) => read.keys.get(key) === at + 1)])
        .toEqual([100, true]);
    }
    expect(storedSourceKeys(p, paths, 99, 100)).toMatchObject({ ok: true, value: 'over' });
  });
});
