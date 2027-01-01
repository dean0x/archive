import { describe, expect, it } from 'vitest';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { createSpanFinder, makeRedactionWindow, WINDOW_MARGIN_BYTES } from '../src/redact/engine.js';
import { createKeywordPass } from '../src/redact/keywords.js';
import type { KeywordSearch } from '../src/redact/keywords.js';
import { GITLEAKS_RULES, LINEAR_GITLEAKS_RULES, RUNNER_ONLY_GITLEAKS_RULES } from '../src/redact/rules.js';
import type { GitleaksRule } from '../src/redact/rules.js';
import { RULE_SAMPLES } from './fixtures/rule-samples.js';

/** One search of the text for each word. The pass must give the same answers. */
const includesSearch: KeywordSearch = lists => text =>
  Uint8Array.from(lists, list => Number(list.some(word => text.includes(word))));

const RULES = [...LINEAR_GITLEAKS_RULES.filter(rule => rule.target === 'text'), ...RUNNER_ONLY_GITLEAKS_RULES];
const RULE_WORDS = RULES.map(rule => rule.keywords);
const WORDS = [...new Set(GITLEAKS_RULES.flatMap(rule => rule.keywords))];
/** The words that the span finder asks for itself. */
const OWN_WORDS = ['-----begin ', 'authorization', 'x-api-key', 'cookie', 'bearer', 'basic', '=', ':', 'key', 'secret',
  'token', 'password', 'passwd', 'api_key', 'apikey', 'private_key', 'credential', 'auth', '://', 'eyj'];

const ASCII = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-.=:/~+@ "\'\\{}[],;\t\r\n';
// The Kelvin sign has an ASCII lower case form. The capital I with a dot has a lower case form of two code units.
const OTHERS = ['\u212a', '\u0130', '\u017f', '\u00e9', '\u00df', '\u03a3', '\u{1f600}', '\ud800', '\udc00', '\u0000'];

function random(seed: number): (below: number) => number {
  let state = seed;
  return below => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

const pick = <Item>(next: (below: number) => number, items: ArrayLike<Item>): Item => items[next(items.length)] as Item;

/** Whole words, starts and ends of words next to each other, and single characters. */
function inventedText(next: (below: number) => number, words: readonly string[]): string {
  let text = '';
  for (let pieces = next(14); pieces > 0; pieces -= 1) {
    const word = pick(next, words);
    const kind = next(8);
    if (kind === 0) text += word;
    else if (kind === 1) text += word.slice(0, next(word.length + 1));
    else if (kind === 2) text += word.slice(next(word.length + 1));
    else if (kind === 3) text += word.toUpperCase();
    else if (kind === 4) text += pick(next, OTHERS);
    else if (kind === 5) text += `${word.slice(0, next(word.length))}${pick(next, OTHERS)}${word.slice(next(word.length))}`;
    else for (let length = next(6); length >= 0; length -= 1) text += pick(next, ASCII);
  }
  return text;
}

/** The words whose answer differs from `includes`, at most a few. */
function differences(words: readonly string[], texts: Iterable<string>): string[] {
  const pass = createKeywordPass(words.map(word => [word]));
  const wrong: string[] = [];
  for (const text of texts) {
    const found = pass(text);
    for (let i = 0; i < words.length && wrong.length < 3; i += 1) {
      const word = words[i] as string;
      if (found[i] !== Number(text.includes(word))) wrong.push(`${JSON.stringify(word)} in ${JSON.stringify(text)}`);
    }
  }
  return wrong;
}

describe('the keyword pass', () => {
  it('finds the same words as includes in 3000 invented texts', () => {
    const words = [...new Set([...WORDS, ...OWN_WORDS])];
    const next = random(20_261_231);
    const texts = Array.from({ length: 3_000 }, () => inventedText(next, words).toLowerCase());
    texts.push('', 'a', words.join(''), [...words].reverse().join(' '));

    expect(differences(words, texts)).toEqual([]);
  });

  it('finds the same words as includes where one word starts inside another', () => {
    const words = [...new Set([...WORDS, ...OWN_WORDS])];
    const starts = new Set(words.flatMap(word => Array.from({ length: word.length }, (_, i) => word.slice(0, i + 1))));
    const texts = new Set<string>();
    for (const start of starts) {
      for (const word of words) {
        texts.add(start + word);
        for (let shared = 1; shared < Math.min(start.length, word.length); shared += 1) {
          if (start.endsWith(word.slice(0, shared))) texts.add(start + word.slice(shared));
        }
      }
      texts.add(start);
    }

    expect(differences(words, texts)).toEqual([]);
  });

  it('answers for each list whether the text holds one of its words', () => {
    const pass = createKeywordPass([['abc', 'x'], ['bc'], [], ['c', 'c'], ['zz']]);

    expect([...pass('abc')]).toEqual([1, 1, 0, 1, 0]);
    expect([...pass('zz x')]).toEqual([1, 0, 0, 0, 1]);
    expect([...pass('')]).toEqual([0, 0, 0, 0, 0]);
  });

  it('searches a word that it can not hold by includes', () => {
    const long = 'q'.repeat(70_000);
    const words = ['caf\u00e9', '\u{1f600}', '', long, 'after'];

    expect(differences(words, ['a caf\u00e9 \u{1f600} after', 'cafe', '', `${long} after`, long.slice(1)])).toEqual([]);
  });
});

const REAL = unwrap(createSpanFinder(RUNNER_ONLY_GITLEAKS_RULES));
const OLD = unwrap(createSpanFinder(RUNNER_ONLY_GITLEAKS_RULES, includesSearch));
const LINEAR = unwrap(createSpanFinder());
const OLD_LINEAR = unwrap(createSpanFinder([], includesSearch));

/** The answer for each rule and the final spans of both finders must agree. Returns the count of spans. */
function agree(texts: readonly string[]): number {
  const pass = createKeywordPass(RULE_WORDS);
  const wrong: string[] = [];
  let spans = 0;
  for (const text of texts) {
    const lower = text.toLowerCase();
    const found = pass(lower);
    const gates = RULES.filter((rule, i) => found[i] !== Number(rule.keywords.some(word => lower.includes(word))));
    const hits = unwrap(REAL(text));
    spans += hits.length;
    if (gates.length > 0 || JSON.stringify(hits) !== JSON.stringify(unwrap(OLD(text))) ||
        JSON.stringify(unwrap(LINEAR(text))) !== JSON.stringify(unwrap(OLD_LINEAR(text)))) {
      if (wrong.length < 3) wrong.push(JSON.stringify(text.slice(0, 200)));
    }
  }
  expect(wrong).toEqual([]);
  return spans;
}

describe('the span finder with the keyword pass', () => {
  const samples = Object.values(RULE_SAMPLES).map(sample => sample.text);

  it('gives the hits and spans of the old search for each rule sample in other forms', () => {
    const next = random(7);
    const texts = samples.flatMap(text => [
      text, text.toUpperCase(), text.toLowerCase(), `\u0130 before ${text} after \u212a`,
      text.replaceAll('k', '\u212a').replaceAll('K', '\u212a').replaceAll('i', '\u0130'),
      `     1\t${JSON.stringify({ command: text })}`, `${text}${pick(next, samples)}`, text.slice(next(text.length + 1)),
      text.slice(0, next(text.length + 1)),
    ]);

    expect(agree(texts)).toBeGreaterThan(samples.length);
  });

  it('gives the hits and spans of the old search in 2500 invented texts', () => {
    const next = random(4_096);
    const words = [...WORDS, ...OWN_WORDS];
    const texts = Array.from({ length: 2_500 }, () => {
      const text = inventedText(next, words);
      return next(3) === 0 ? `${text} ${pick(next, samples)}${inventedText(next, words)}` : text;
    });

    expect(agree(texts)).toBeGreaterThan(400);
  });

  it('agrees where the redaction window cuts a keyword and its value', () => {
    const cap = 64;
    const sample = RULE_SAMPLES['anthropic-api-key']?.text ?? '';
    expect(sample.length).toBeGreaterThan(0);
    const texts = Array.from({ length: sample.length + 2 }, (_, inside) => {
      const filler = 'z '.repeat((cap + WINDOW_MARGIN_BYTES) / 2).slice(0, cap + WINDOW_MARGIN_BYTES - inside);
      const window = unwrap(makeRedactionWindow(`${filler}${sample} and more`, cap));
      expect(window.text.length).toBe(cap + WINDOW_MARGIN_BYTES);
      return window.text;
    });

    expect(agree(texts)).toBeGreaterThan(0);
  });

  // The old search uses the same word lists, so only a span written here shows that a word is missing. In each text one
  // word calls its step. 'api_key', 'apikey' and 'private_key' hold 'key', so none of them can call a step alone.
  const token = 'Zq8vLm2Xr7Tn4Wc9Hd5Bj1Fs6Gp3Yk0U';
  it.each([
    ['-----begin ', '-----BEGIN PRIVATE KEY-----\nAAAA', 'private-key', 0, 32],
    ['authorization', 'Authorization: abc123', 'auth-header', 15, 21],
    ['x-api-key', 'x-api-key: abc123', 'auth-header', 11, 17],
    ['cookie', 'Cookie: abc123', 'auth-header', 8, 14],
    ['bearer', 'Bearer abc123', 'auth-header', 7, 13],
    ['basic', 'Basic abc123', 'auth-header', 6, 12],
    ['=', `value=${token}`, 'high-entropy', 6, 38],
    [':', `value: ${token}`, 'high-entropy', 7, 39],
    ['key', `key ${token}`, 'high-entropy', 4, 36],
    ['secret', `secret ${token}`, 'high-entropy', 7, 39],
    ['token', `token ${token}`, 'high-entropy', 6, 38],
    ['password', `password ${token}`, 'high-entropy', 9, 41],
    ['passwd', `passwd ${token}`, 'high-entropy', 7, 39],
    ['credential', `credential ${token}`, 'high-entropy', 11, 43],
    ['auth', `auth ${token}`, 'high-entropy', 5, 37],
    ['://', 'https://user:pass@host.invalid', 'url-userinfo', 8, 17],
    ['eyj', 'id eyJa.bcd.efg', 'jwt', 3, 15],
  ])('runs the step that the word %j calls', (_word, text, ruleId, start, end) => {
    expect(unwrap(LINEAR(text))).toEqual([{ ruleId, start, end }]);
  });

  it('never runs a rule with no keyword', () => {
    const bare: GitleaksRule = {
      id: 'bare-rule', target: 'text', source: 'zzqq[0-9]{4}', keywords: [], secretGroup: 'first', entropy: 0,
      disposition: 'runner-only',
    };
    const keyed: GitleaksRule = { ...bare, id: 'keyed-rule', keywords: ['zzqq'] };
    for (const search of [createKeywordPass, includesSearch]) {
      expect(unwrap(unwrap(createSpanFinder([bare], search))('id zzqq1234'))).toEqual([]);
      expect(unwrap(unwrap(createSpanFinder([keyed], search))('id zzqq1234'))).toEqual(
        [{ ruleId: 'keyed-rule', start: 3, end: 11 }]);
    }
  });
});
