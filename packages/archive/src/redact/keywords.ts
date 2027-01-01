/** For each list: 1 where the text holds one of its words. The array is valid until the next call. */
export type KeywordPass = (text: string) => Uint8Array;
export type KeywordSearch = (lists: readonly (readonly string[])[]) => KeywordPass;

/** The pass holds ASCII words only. */
const CODES = 128;
/** A state number has 16 bits. */
const MAX_STATES = 0x10000;

/** True where the pass can hold the word in the states that are left. Else `includes` searches it. */
function holdable(word: string, states: number): boolean {
  if (word.length === 0 || states + word.length > MAX_STATES) return false;
  for (let i = 0; i < word.length; i += 1) if (word.charCodeAt(i) >= CODES) return false;
  return true;
}

/**
 * Search the words of all lists in one pass over the text, with an Aho-Corasick automaton. A word is in the text
 * exactly where `text.includes(word)` says so: both compare UTF-16 code units. A word that the automaton can not hold
 * is searched by `includes`, so no word is ever left out.
 */
export const createKeywordPass: KeywordSearch = lists => {
  const held: { readonly word: string; readonly list: number }[] = [];
  const others: { readonly word: string; readonly list: number }[] = [];
  let capacity = 1;
  for (const [list, words] of lists.entries()) {
    for (const word of words) {
      if (holdable(word, capacity)) {
        held.push({ word, list });
        capacity += word.length;
      } else others.push({ word, list });
    }
  }

  // Each code unit that no word uses shares class 0, which always leads back to the start.
  const classes = new Uint8Array(CODES);
  let width = 1;
  for (const { word } of held) {
    for (let i = 0; i < word.length; i += 1) {
      const code = word.charCodeAt(i);
      if (classes[code] === 0) classes[code] = width++;
    }
  }

  // The tree of the words. State 0 is the start and no state leads forward to it, so 0 also means "no child".
  const next = new Uint16Array(capacity * width);
  const ends: Set<number>[] = [new Set()];
  for (const { word, list } of held) {
    let state = 0;
    for (let i = 0; i < word.length; i += 1) {
      const cell = state * width + (classes[word.charCodeAt(i)] ?? 0);
      if (next[cell] === 0) next[cell] = ends.push(new Set()) - 1;
      state = next[cell] ?? 0;
    }
    ends[state]?.add(list);
  }

  // Breadth first, so the fallback of a state is complete before the state uses it. A missing step of a state becomes
  // the step of its fallback: the longest end of its text that also starts a word.
  const fallback = new Uint16Array(ends.length);
  const queue = [0];
  for (let head = 0; head < queue.length; head += 1) {
    const state = queue[head] ?? 0;
    const back = (fallback[state] ?? 0) * width;
    for (let symbol = 1; symbol < width; symbol += 1) {
      const child = next[state * width + symbol] ?? 0;
      const other = state === 0 ? 0 : next[back + symbol] ?? 0;
      if (child === 0) {
        next[state * width + symbol] = other;
        continue;
      }
      fallback[child] = other;
      for (const list of ends[other] ?? []) ends[child]?.add(list);
      queue.push(child);
    }
  }
  const found = new Uint8Array(lists.length);
  const reached = ends.map(set => set.size === 0 ? undefined : [...set]);

  return text => {
    found.fill(0);
    let state = 0;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      state = next[state * width + (code < CODES ? classes[code] ?? 0 : 0)] ?? 0;
      const here = reached[state];
      if (here !== undefined) for (const list of here) found[list] = 1;
    }
    for (const { word, list } of others) if (text.includes(word)) found[list] = 1;
    return found;
  };
};
