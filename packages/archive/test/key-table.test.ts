import { describe, expect, it } from 'vitest';
import { createKeyTable } from '../src/store/key-table.js';

const hash = (first: string, rest: string): string => `h:${first}${rest.repeat(24)}`;
/** A hash for each number below 2^32, the same one each time. */
const numbered = (n: number): string => `h:${(Math.imul(n, 0x9e3779b1) >>> 0).toString(16).padStart(8, '0')}${'0'.repeat(24)}`;

describe('the key table', () => {
  it('keeps two keys of one place in the table apart, and gives each its own value', () => {
    const table = createKeyTable();
    // The first 8 characters and the occurrence are equal, so the two keys start at the same place.
    table.set(`${hash('0000000a', 'b')}:0`, 1);
    table.set(`${hash('0000000a', 'c')}:0`, 2);

    expect([table.get(`${hash('0000000a', 'b')}:0`), table.get(`${hash('0000000a', 'c')}:0`)]).toEqual([1, 2]);
    expect(table.get(`${hash('0000000a', 'd')}:0`)).toBeUndefined();
    expect(table.size).toBe(2);
  });

  it('keeps two keys that differ only in their last character apart', () => {
    const table = createKeyTable();
    table.set(`h:${'a'.repeat(31)}0:0`, 1);

    expect(table.has(`h:${'a'.repeat(31)}1:0`)).toBe(false);
  });

  it('gives the same key again the value that was set last, as a Map does', () => {
    const table = createKeyTable();
    const key = `${hash('00000001', '2')}:3`;
    table.set(key, 7);
    expect(table.get(key)).toBe(7);

    table.set(key, 9);

    expect([table.get(key), table.has(key), table.size]).toEqual([9, true, 1]);
  });

  it('keeps each entry when it grows', () => {
    const table = createKeyTable();
    const count = 20_000;
    for (let n = 0; n < count; n += 1) table.set(`${numbered(n)}:${n % 3}`, n + 1);

    const wrong = Array.from({ length: count }, (_, n) => n).filter(n => table.get(`${numbered(n)}:${n % 3}`) !== n + 1);

    expect([wrong.length, table.size]).toEqual([0, count]);
    expect(table.has(`${numbered(0)}:1`)).toBe(false);
  });

  it('keeps each of many occurrences of one hash', () => {
    const table = createKeyTable();
    for (let n = 0; n < 5_000; n += 1) table.set(`${numbered(1)}:${n}`, n + 1);

    expect([table.get(`${numbered(1)}:0`), table.get(`${numbered(1)}:4999`), table.size]).toEqual([1, 5_000, 5_000]);
  });

  it('keeps a large occurrence whole, also one that no number holds exactly', () => {
    const table = createKeyTable();
    const occurrences = ['0', '4294967295', '4294967296', '9007199254740991', '9007199254740992', '9007199254740993'];
    occurrences.forEach((occurrence, at) => table.set(`${numbered(1)}:${occurrence}`, at + 1));

    expect(occurrences.map(occurrence => table.get(`${numbered(1)}:${occurrence}`))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(table.size).toBe(6);
  });

  it('keeps a key with a session id and a number', () => {
    const table = createKeyTable();
    const session = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
    table.set(`${session}:0`, 4);
    table.set(`${session}:1`, 5);
    table.set(`${session}:1`, 6);

    expect([table.get(`${session}:0`), table.get(`${session}:1`), table.has(`${session}:2`), table.size])
      .toEqual([4, 6, false, 2]);
  });

  it('tells a hash with no occurrence from its first occurrence', () => {
    const table = createKeyTable();
    table.set(numbered(5), 3);

    expect([table.get(numbered(5)), table.get(`${numbered(5)}:0`), table.get(`${numbered(5)}:4294967295`)])
      .toEqual([3, undefined, undefined]);
  });

  it('counts for each hash its keys up to a value', () => {
    const table = createKeyTable();
    const session = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
    // A gap in the occurrences, one value over the limit, an occurrence that no number holds, and a session id.
    table.set(`${numbered(1)}:0`, 1);
    table.set(`${numbered(1)}:2`, 2);
    table.set(`${numbered(1)}:3`, 9);
    table.set(`${numbered(2)}:9007199254740993`, 3);
    table.set(`${session}:0`, 4);

    const counts = table.countByHash(4);

    expect([counts.get(numbered(1)), counts.get(numbered(2)), counts.get(session), counts.size]).toEqual([2, 1, 1, 3]);
    expect(table.countByHash(0).size).toBe(0);
  });

  it('keeps the value 0', () => {
    const table = createKeyTable();
    table.set(numbered(2), 0);

    expect([table.get(numbered(2)), table.has(numbered(2))]).toEqual([0, true]);
  });

  it('reads a key with a hash and an occurrence from bytes, as the same entry as its text', () => {
    const table = createKeyTable();
    const keys = [`${hash('f000000a', 'b')}:0`, `${hash('0000000a', '9')}:9007199254740991`];
    const read = (key: string, value: number): boolean => {
      const bytes = Buffer.from(`before${key}after`);
      return table.setBytes(bytes, 6, 6 + key.length, value);
    };

    expect(keys.map((key, at) => read(key, at + 1))).toEqual([true, true]);
    expect([...keys.map(key => table.get(key)), table.size]).toEqual([1, 2, 2]);

    // A key that is present gets the new value, from bytes and from text.
    table.set(keys[0] as string, 7);
    expect(read(keys[0] as string, 8)).toBe(true);
    expect([table.get(keys[0] as string), table.size]).toEqual([8, 2]);
  });

  it('sets nothing from bytes that are no key with a hash and an occurrence', () => {
    const table = createKeyTable();
    const digits = 'a'.repeat(32);
    const others = [
      '', `h:${digits}`, `h:${digits}:`, `h:${digits}:01`, `h:${digits}:00`, `h:${digits}:-1`, `h:${digits}:1a`,
      `h:${digits}:9007199254740992`, `h:${digits}:9999999999999999`, `h:${digits}:10000000000000000`,
      `h:${digits.slice(1)}:1`, `h:${digits}a:1`, `h:${'A'.repeat(32)}:1`, `h:${'a'.repeat(31)}g:1`,
      `x:${digits}:1`, `h;${digits}:1`, `h:${digits};1`, '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0:1',
    ];

    const taken = others.filter(key => table.setBytes(Buffer.from(key), 0, Buffer.byteLength(key), 1));
    // A range that is not inside the bytes holds no key.
    const short = Buffer.from(`h:${digits}:1`);
    const outside = [table.setBytes(short, 0, short.length + 1, 1), table.setBytes(short, -1, short.length, 1)];

    expect([taken, outside, table.size]).toEqual([[], [false, false], 0]);
  });

  it('keeps each entry when the count that is known at the start is wrong', () => {
    const count = 1_000;
    const known = [0, 1, count, 20 * count, -5, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER, Number.POSITIVE_INFINITY];

    const wrong = known.filter(expected => {
      const table = createKeyTable(expected);
      for (let n = 0; n < count; n += 1) table.set(`${numbered(n)}:0`, n + 1);
      return table.size !== count ||
        Array.from({ length: count }, (_, n) => n).some(n => table.get(`${numbered(n)}:0`) !== n + 1);
    });

    expect(wrong).toEqual([]);
  });
});
