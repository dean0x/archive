/**
 * The keys of a session in typed arrays, for reads that hold one entry or more for each event. A text or an object for
 * each entry would take many times the memory.
 */

/** A list of numbers that grows. A slot that was never set holds 0. */
export interface Column {
  get(at: number): number;
  /** `at` is at most one block above the highest slot that was set before. */
  set(at: number, value: number): void;
}

type Block = Uint8Array | Uint32Array | Float64Array;

const BLOCK_BITS = 12;
const BLOCK = 1 << BLOCK_BITS;
/** The first block starts small, because most sessions are small, and doubles up to the size of the others. */
const FIRST_BLOCK = 64;

/** A column in blocks of the given array type, so that it grows with no copy of what it holds. */
export function createColumn(Type: new (length: number) => Block): Column {
  const blocks: Block[] = [];
  return {
    get: at => blocks[at >>> BLOCK_BITS]?.[at & (BLOCK - 1)] ?? 0,
    set(at, value) {
      const index = at >>> BLOCK_BITS;
      const offset = at & (BLOCK - 1);
      if (index === blocks.length) blocks.push(new Type(index === 0 ? FIRST_BLOCK : BLOCK));
      let block = blocks[index] as Block;
      if (offset >= block.length) {
        let length = block.length;
        while (length <= offset) length *= 2;
        const larger = new Type(length);
        larger.set(block);
        blocks[index] = block = larger;
      }
      block[offset] = value;
    },
  };
}

/**
 * A map from a key of an event to a number. A key of the form `h:<32 hex>` or `h:<32 hex>:<occurrence>` takes 28 bytes
 * and its place in the index. An entry holds each bit of its key, so two different keys are never one entry. Each other
 * key, such as one with a session id, is kept as text.
 */
export interface KeyTable {
  readonly size: number;
  get(key: string): number | undefined;
  has(key: string): boolean;
  /** `value` is a whole number from 0 to 2^32 - 1. A key that is present gets the new value. */
  set(key: string, value: number): void;
  /**
   * As `set` for a key `h:<32 hex>:<occurrence>` that stands in `bytes` from `from` to `to`, with no text made of it.
   * Gives false and sets nothing for each other content.
   */
  setBytes(bytes: Buffer, from: number, to: number, value: number): boolean;
  /**
   * A new table that gives, for each hash, the count of its keys `<hash>:<number>` with a value of at most `most`. A
   * session id in a key is the hash of that key.
   */
  countByHash(most: number): KeyTable;
}

interface Table extends KeyTable {
  /** Add 1 to the value of the hash with these words, which has no occurrence. */
  raise(hash: Uint32Array): void;
}

const HASHED = /^h:[0-9a-f]{32}(?::(?:0|[1-9][0-9]{0,15}))?$/u;
/** The number of an entry whose key has no occurrence. */
const BARE = -1;
const WORDS = 4;
const FIRST_SLOTS = 16;
/** The most keys that a table takes its size for at the start. */
const MOST_EXPECTED = 1_000_000;

/** The value of each byte that is a lower case hex digit, else -1. */
const HEX = Int8Array.from({ length: 256 }, (_, byte) => '0123456789abcdef'.indexOf(String.fromCharCode(byte)));
const [LETTER_H, COLON, ZERO] = [0x68, 0x3a, 0x30];
/** The bytes of `h:<32 hex>`, and the most digits of an occurrence after it and its colon. */
const HASH_BYTES = 2 + WORDS * 8;
const MAX_DIGITS = 16;

/** The count of slots that holds `expected` keys, at most half used. */
function slotsFor(expected: number): number {
  const most = expected > 0 ? Math.min(expected, MOST_EXPECTED) : 0;
  let length = FIRST_SLOTS;
  while (length < 2 * most) length *= 2;
  return length;
}

/**
 * `expected` is the count of keys that the caller knows of. The table then does not grow up to it. A wrong count
 * changes only the speed and the size of the index, which has a limit.
 */
export function createKeyTable(expected = 0): KeyTable {
  return createTable(expected);
}

function createTable(expected: number): Table {
  const words = createColumn(Uint32Array);
  const numbers = createColumn(Float64Array);
  const values = createColumn(Uint32Array);
  const others = new Map<string, number>();
  /** For each slot, the number of its entry plus 1, or 0. At most half of the slots are used. */
  let slots = new Uint32Array(slotsFor(expected));
  let count = 0;
  /** The words of the key that is looked for. */
  const wanted = new Uint32Array(WORDS);

  /** Put the words of `key` into `wanted` and give its number, or nothing for a key that is kept as text. */
  const numberOf = (key: string): number | undefined => {
    if (!HASHED.test(key)) return undefined;
    const number = key.length === 34 ? BARE : Number(key.slice(35));
    if (number > Number.MAX_SAFE_INTEGER) return undefined;
    for (let word = 0; word < WORDS; word += 1) {
      wanted[word] = Number.parseInt(key.slice(2 + 8 * word, 10 + 8 * word), 16);
    }
    return number;
  };
  /** As `numberOf` for the bytes of a key with an occurrence. */
  const numberInBytes = (bytes: Buffer, from: number, to: number): number | undefined => {
    const first = from + HASH_BYTES + 1;
    const digits = to - first;
    if (from < 0 || to > bytes.length || digits < 1 || digits > MAX_DIGITS) return undefined;
    if (bytes[from] !== LETTER_H || bytes[from + 1] !== COLON || bytes[first - 1] !== COLON) return undefined;
    for (let word = 0; word < WORDS; word += 1) {
      const start = from + 2 + 8 * word;
      let value = 0;
      for (let at = start; at < start + 8; at += 1) {
        const digit = HEX[bytes[at] as number] as number;
        if (digit < 0) return undefined;
        value = (value << 4) | digit;
      }
      wanted[word] = value;
    }
    if (digits > 1 && bytes[first] === ZERO) return undefined;
    let number = 0;
    for (let at = first; at < to; at += 1) {
      const digit = (bytes[at] as number) - ZERO;
      if (digit < 0 || digit > 9) return undefined;
      number = number * 10 + digit;
    }
    // A sum above the safe limit can be rounded, but never down to a safe number.
    return number <= Number.MAX_SAFE_INTEGER ? number : undefined;
  };
  /** The first slot of a key. The words of a key are a keyed hash, so the first one spreads the keys. */
  const home = (first: number, number: number): number =>
    (first ^ Math.imul((number + 1) >>> 0, 0x9e3779b1)) & (slots.length - 1);

  const holds = (entry: number, number: number): boolean => {
    if (numbers.get(entry) !== number) return false;
    for (let word = 0; word < WORDS; word += 1) {
      if (words.get(entry * WORDS + word) !== wanted[word]) return false;
    }
    return true;
  };
  /** The slot that holds the wanted key, else the free slot where it goes. A free slot always exists. */
  const slotOf = (number: number): number => {
    let slot = home(wanted[0] as number, number);
    while (slots[slot] !== 0 && !holds((slots[slot] as number) - 1, number)) slot = (slot + 1) & (slots.length - 1);
    return slot;
  };
  const grow = (): void => {
    slots = new Uint32Array(slots.length * 2);
    for (let entry = 0; entry < count; entry += 1) {
      let slot = home(words.get(entry * WORDS), numbers.get(entry));
      while (slots[slot] !== 0) slot = (slot + 1) & (slots.length - 1);
      slots[slot] = entry + 1;
    }
  };
  const get = (key: string): number | undefined => {
    const number = numberOf(key);
    if (number === undefined) return others.get(key);
    const entry = slots[slotOf(number)] as number;
    return entry === 0 ? undefined : values.get(entry - 1);
  };
  /** Put the wanted key with `number` into its free slot. */
  const insert = (slot: number, number: number, value: number): void => {
    for (let word = 0; word < WORDS; word += 1) words.set(count * WORDS + word, wanted[word] as number);
    numbers.set(count, number);
    values.set(count, value);
    count += 1;
    slots[slot] = count;
    if (count * 2 > slots.length) grow();
  };
  /** Give the wanted key with `number` this value. */
  const put = (number: number, value: number): void => {
    const slot = slotOf(number);
    const entry = slots[slot] as number;
    if (entry === 0) insert(slot, number, value);
    else values.set(entry - 1, value);
  };

  return {
    get size() {
      return count + others.size;
    },
    get,
    has: key => get(key) !== undefined,
    set(key, value) {
      const number = numberOf(key);
      if (number === undefined) others.set(key, value);
      else put(number, value);
    },
    setBytes(bytes, from, to, value) {
      const number = numberInBytes(bytes, from, to);
      if (number === undefined) return false;
      put(number, value);
      return true;
    },
    raise(hash) {
      wanted.set(hash);
      const slot = slotOf(BARE);
      const entry = slots[slot] as number;
      if (entry === 0) insert(slot, BARE, 1);
      else values.set(entry - 1, values.get(entry - 1) + 1);
    },
    countByHash(most) {
      // There are at most as many hashes as keys. Each value is a seq, so a read from the start (0) counts no key.
      const counts = createTable(most > 0 ? count : 0);
      const hash = new Uint32Array(WORDS);
      for (let entry = 0; entry < count; entry += 1) {
        if (numbers.get(entry) === BARE || values.get(entry) > most) continue;
        for (let word = 0; word < WORDS; word += 1) hash[word] = words.get(entry * WORDS + word);
        counts.raise(hash);
      }
      for (const [key, value] of others) {
        if (value > most) continue;
        const held = key.slice(0, key.lastIndexOf(':'));
        counts.set(held, (counts.get(held) ?? 0) + 1);
      }
      return counts;
    },
  };
}
