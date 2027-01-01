import { err, ok, parseJson } from '@internal/contract';
import type { Result } from '@internal/contract';
import { createKeywordPass } from './keywords.js';
import type { KeywordSearch } from './keywords.js';
import { compileGitleaksRule, LINEAR_GITLEAKS_RULES, selectSecretSpan } from './rules.js';
import type { GitleaksRule } from './rules.js';

export const WINDOW_MARGIN_BYTES = 16 * 1024;
export const MAX_TEXT_CAP = 64 * 1024;
const MAX_WINDOW_LENGTH = MAX_TEXT_CAP + WINDOW_MARGIN_BYTES;
const MIN_EDGE_TOKEN = 16;
// Lower than 4 bits so an evenly distributed hex token can qualify.
const MIN_ENTROPY = 3.5;
const MARKER = /\[(?:REDACTED|DROPPED):[a-z0-9-]{1,100}\]/g;
const EDGE_DELIMITER = /[\s"'`{}\[\],;]/;
const HEADER = /\b(?:proxy-authorization|authorization|x-api-key|set-cookie|cookie)["']?:[ \t]*|\b(?:bearer|basic)[ \t]+/gi;
const ASSIGNMENT_NAMES = ['secret', 'token', 'password', 'passwd', 'api_key', 'apikey', 'private_key', 'credential', 'auth'];
/** The words that call for each step of `collect` that is no rule. One pass searches them with the rule keywords. */
const STEP_WORDS = [
  ['-----begin '],
  ['authorization', 'x-api-key', 'cookie', 'bearer', 'basic'],
  ['=', ':', 'key', ...ASSIGNMENT_NAMES],
  ['://'],
  ['eyj'],
];
/** Positions in `STEP_WORDS`. The keyword list of each rule follows them. */
const KEY_BLOCKS = 0;
const HEADERS = 1;
const ASSIGNMENTS = 2;
const URLS = 3;
const JWTS = 4;

export interface SecretHit {
  readonly ruleId: string;
  readonly start: number;
  readonly end: number;
}

export interface RedactedText {
  readonly text: string;
  readonly redactions: number;
  readonly truncated: boolean;
}

export const REDACTION_DROP: RedactedText = Object.freeze({
  text: '[DROPPED:redaction-error]', redactions: 0, truncated: false,
});

export interface RedactionWindow {
  readonly text: string;
  readonly cap: number;
  readonly truncated: boolean;
}

type ReportHit = (ruleId: string, start: number, end: number) => void;

function scalarBoundary(text: string, offset: number): number {
  const code = text.charCodeAt(offset);
  const previous = text.charCodeAt(offset - 1);
  return code >= 0xdc00 && code <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff ? offset - 1 : offset;
}

/** Bound the work before it crosses the thread boundary. Caps count UTF-16 code units. */
export function makeRedactionWindow(text: string, cap: number): Result<RedactionWindow> {
  if (typeof text !== 'string' || !Number.isInteger(cap) || cap < 0 || cap > MAX_TEXT_CAP) return err('BAD_INPUT');
  let end = scalarBoundary(text, cap);
  let bytes = 0;
  for (; bytes < WINDOW_MARGIN_BYTES && end < text.length; ) {
    const code = text.codePointAt(end) ?? 0;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (bytes > WINDOW_MARGIN_BYTES) break;
    end += code <= 0xffff ? 1 : 2;
  }
  return ok({ text: text.slice(0, end), cap, truncated: end < text.length });
}

function entropy(text: string, start: number, end: number): number {
  const frequencies = new Map<string, number>();
  for (let i = start; i < end; i += 1) {
    const char = text.charAt(i);
    frequencies.set(char, (frequencies.get(char) ?? 0) + 1);
  }
  let sum = 0;
  for (const count of frequencies.values()) {
    const p = count / (end - start);
    sum -= p * Math.log2(p);
  }
  return sum;
}

function startsKeyLine(text: string, offset: number): boolean {
  for (; offset > 0 && /[ \t]/.test(text.charAt(offset - 1)); offset -= 1) { /* Skip indentation. */ }
  return /[\r\n]/.test(text.charAt(offset - 1));
}

function endsKeyLine(text: string, offset: number): boolean {
  for (; offset < text.length && /[ \t]/.test(text.charAt(offset)); offset += 1) { /* Skip trailing space. */ }
  return offset === text.length || /[\r\n]/.test(text.charAt(offset));
}

// The label and the dashes that close the first and the last line of a private-key block.
const KEY_LABEL = String.raw`([a-z0-9_ -]{0,100}PRIVATE KEY(?: BLOCK)?)-----`;

/**
 * The label of the private-key block that is open after `text`, in lower case. `open` is the one that is open before it.
 * An end line counts at each place of a line, where a search or a diff can put text before it.
 */
export function openKeyLabel(text: string, open: string | undefined): string | undefined {
  let after = open;
  for (const [, side = '', found = ''] of text.matchAll(new RegExp(`-----(BEGIN|END) ${KEY_LABEL}`, 'gi'))) {
    const label = found.toLowerCase();
    if (side.toUpperCase() === 'BEGIN') after ??= label;
    else if (label === after) after = undefined;
  }
  return after;
}

/** The first valid BEGIN owns the block until its matching END, even if another BEGIN occurs inside it. */
function keyBlocks(text: string, hit: ReportHit): void {
  const labelAt = new RegExp(`-----BEGIN ${KEY_LABEL}`, 'iy');
  const endAt = new RegExp(`-----END ${KEY_LABEL}`, 'iy');
  let open: { start: number; label: string; body: number } | undefined;
  for (let from = 0; from < text.length; ) {
    const start = text.indexOf('-----', from);
    if (start < 0) break;
    from = start + 1;
    if (open === undefined) {
      labelAt.lastIndex = start;
      const label = labelAt.exec(text)?.[1];
      if (label !== undefined) {
        open = { start, label: label.toLowerCase(), body: labelAt.lastIndex };
        from = labelAt.lastIndex;
      }
    } else if (start > open.body && startsKeyLine(text, start)) {
      endAt.lastIndex = start;
      const label = endAt.exec(text)?.[1];
      if (label?.toLowerCase() === open.label && endsKeyLine(text, endAt.lastIndex)) {
        hit('private-key', open.start, endAt.lastIndex);
        open = undefined;
        from = endAt.lastIndex;
      }
    }
  }
  if (open !== undefined) hit('private-key', open.start, text.length);
}

type Collect = (value: string, hit: ReportHit) => Result<void>;

/**
 * Map decoded UTF-16 offsets to the original JSON string. A value with no escape maps one to one. It is scanned alone
 * too, because a rule that ends at the end of a value cannot match inside the whole text, where a quote follows it.
 */
function scanLiteral(text: string, start: number, end: number, value: string, hit: ReportHit, collect: Collect): Result<void> {
  if (value.length === end - start) return collect(value, (id, from, to) => hit(id, start + from, start + to));
  const offsets = new Uint32Array(value.length + 1);
  let raw = start;
  offsets[0] = raw;
  for (let i = 1; i < offsets.length; i += 1) {
    if (text[raw] !== '\\') raw += 1;
    else raw += text[raw + 1] === 'u' ? 6 : 2;
    offsets[i] = raw;
  }
  if (raw !== end) return err('INTERNAL');
  return collect(value, (id, from, to) => {
    const rawStart = offsets[from];
    const rawEnd = offsets[to];
    if (rawStart !== undefined && rawEnd !== undefined) hit(id, rawStart, rawEnd);
  });
}

function fieldRule(key: string, value: string): string | undefined {
  if (/^(?:proxy-authorization|authorization|x-api-key|set-cookie|cookie)$/.test(key)) return 'auth-header';
  if (value.length >= 8 && ASSIGNMENT_NAMES.some(word => key.includes(word))) return 'secret-assignment';
  if (/^[a-z\d+/_-]{32,}={0,2}$/i.test(value) && entropy(value, 0, value.length) > MIN_ENTROPY) return 'high-entropy';
  return undefined;
}

function jsonSpans(text: string, hit: ReportHit, collect: Collect): Result<void> {
  // Keep the decoded key and its value together. Both can contain escapes.
  const separator = /\s*:\s*(?=")/y;
  let key = '';
  let valueAt = -1;
  // The window can end inside the last field. Consume that suffix once.
  for (const match of text.matchAll(/"(?:[^"\\]|\\[\s\S])*("|\\?$)/g)) {
    const literal = match[0];
    const start = match.index + 1;
    if (match[1] !== '"') {
      if (match.index === valueAt) {
        const rule = fieldRule(key, text.slice(start));
        if (rule !== undefined) hit(rule, start, text.length);
      }
      break;
    }
    const end = match.index + literal.length - 1;
    const decoded = literal.includes('\\') ? parseJson(literal) : ok(literal.slice(1, -1));
    if (!decoded.ok || typeof decoded.value !== 'string') continue;
    const value = decoded.value;
    if (match.index === valueAt) {
      const rule = fieldRule(key, value);
      if (rule !== undefined) hit(rule, start, end);
    }
    separator.lastIndex = end + 1;
    if (separator.test(text)) {
      key = value.toLowerCase();
      valueAt = separator.lastIndex;
    }
    const result = scanLiteral(text, start, end, value, hit, collect);
    if (!result.ok) return result;
  }
  return ok(undefined);
}

/** Read a value without consuming quotes, JSON delimiters, or a line break. */
function valueSpan(text: string, offset: number, wholeLine = false): readonly [number, number] {
  const quote = text.charAt(offset);
  const quoted = quote === '"' || quote === "'" || quote === '`';
  const start = quoted ? offset + 1 : offset;
  let end = start;
  let innerQuote = '';
  for (; end < text.length; end += 1) {
    const char = text.charAt(end);
    if (char === '\r' || char === '\n') break;
    if (char === '\\') {
      if (!quoted && /[rn]/.test(text.charAt(end + 1))) break;
      if (end + 1 < text.length) end += 1;
      continue;
    }
    if (quoted) {
      if (char === quote) break;
    } else if (!wholeLine) {
      if (/[\s"'`{},;]/.test(char)) break;
    } else if (innerQuote) {
      if (char === innerQuote) innerQuote = '';
    } else if (/["'`]/.test(char)) {
      // A header can contain quoted fields inside an outer JSON or shell string.
      if (!/[= \t]/.test(text.charAt(end - 1)) || /[,}\]]/.test(text.charAt(end + 1))) break;
      innerQuote = char;
    }
  }
  if (wholeLine && !quoted) {
    for (; end > start && /[ \t]/.test(text.charAt(end - 1)); end -= 1) { /* Keep trailing space. */ }
  }
  return [start, end];
}

function headers(text: string, hit: ReportHit): void {
  const pattern = new RegExp(HEADER);
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const wholeLine = match[0].includes(':');
    const [start, end] = valueSpan(text, pattern.lastIndex, wholeLine);
    hit('auth-header', start, end);
    pattern.lastIndex = Math.max(pattern.lastIndex, end);
  }
}

function assignments(text: string, hit: ReportHit): void {
  const name = /[\w.-]+/g;
  const separator = /["'`]?[ \t]*[:=][ \t]*/y;
  const space = /[ \t]+/y;
  const alphabet = /[a-z\d+/_-]+={0,2}/iy;
  for (let match = name.exec(text); match !== null; match = name.exec(text)) {
    const key = match[0].toLowerCase();
    const secretName = ASSIGNMENT_NAMES.some(word => key.includes(word));
    separator.lastIndex = name.lastIndex;
    space.lastIndex = name.lastIndex;
    const assigned = separator.test(text);
    if (!assigned && (!(secretName || key.includes('key')) || !space.test(text))) continue;
    const offset = assigned ? separator.lastIndex : space.lastIndex;
    if (assigned && secretName) {
      const [start, end] = valueSpan(text, offset);
      if (end - start >= 8) {
        hit('secret-assignment', start, end);
        name.lastIndex = Math.max(name.lastIndex, end);
      }
      continue;
    }
    const quote = text.charAt(offset);
    const quoted = /["'`]/.test(quote);
    alphabet.lastIndex = quoted ? offset + 1 : offset;
    const value = alphabet.exec(text);
    if (value === null || value[0].length < 32) continue;
    const next = text.charAt(alphabet.lastIndex);
    if ((quoted ? next === quote : next === '' || EDGE_DELIMITER.test(next)) &&
        entropy(text, value.index, alphabet.lastIndex) > MIN_ENTROPY) {
      hit('high-entropy', value.index, alphabet.lastIndex);
    }
  }
}

function urls(text: string, hit: ReportHit): void {
  const schemeEnd = /:\/\//g;
  for (let match = schemeEnd.exec(text); match !== null; match = schemeEnd.exec(text)) {
    let scheme = match.index;
    for (; scheme > 0 && /[a-z0-9+.-]/i.test(text.charAt(scheme - 1)); scheme -= 1) { /* Find the scheme start. */ }
    if (!/[a-z]/i.test(text.charAt(scheme))) continue;
    const start = schemeEnd.lastIndex;
    let at = -1;
    let end = start;
    for (; end < text.length && !/[\s/?#"`<>\\]/.test(text.charAt(end)); end += 1) {
      if (text[end] === '@') at = end;
    }
    if (at > start && at + 1 < end) hit('url-userinfo', start, at);
  }
}

function jwts(text: string, hit: ReportHit): void {
  const jwt = /(?:^|[^a-zA-Z0-9_-])(eyJ[a-zA-Z0-9_-]*\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)(?![a-zA-Z0-9_-])/dg;
  for (const match of text.matchAll(jwt)) {
    const span = match.indices?.[1];
    if (span !== undefined) hit('jwt', span[0], span[1]);
  }
}

type SpanFinder = (text: string) => Result<readonly SecretHit[]>;

/** `search` is a parameter so that a test can compare the hits with those of a search by `includes`. */
export function createSpanFinder(
  extra: readonly GitleaksRule[] = [], search: KeywordSearch = createKeywordPass,
): Result<SpanFinder> {
  const compiled: { readonly rule: GitleaksRule; readonly pattern: RegExp; readonly list: number }[] = [];
  for (const rule of [...LINEAR_GITLEAKS_RULES, ...extra]) {
    if (rule.target !== 'text') continue;
    const pattern = compileGitleaksRule(rule);
    if (!pattern.ok) return pattern;
    compiled.push({ rule, pattern: pattern.value, list: STEP_WORDS.length + compiled.length });
  }
  const keywords = search([...STEP_WORDS, ...compiled.map(({ rule }) => rule.keywords)]);
  function collect(text: string, lower: string, hit: ReportHit, compactJson: boolean): Result<void> {
    // The next search writes over `found`. No step below searches again.
    const found = keywords(lower);
    if (!compactJson && found[KEY_BLOCKS] === 1) keyBlocks(text, hit);
    if (found[HEADERS] === 1) headers(text, hit);
    if (found[ASSIGNMENTS] === 1) assignments(text, hit);
    if (found[URLS] === 1) urls(text, hit);
    if (found[JWTS] === 1) jwts(text, hit);
    for (const { rule, pattern, list } of compiled) {
      if (compactJson && rule.id === 'private-key') continue;
      if (found[list] !== 1) continue;
      pattern.lastIndex = 0;
      for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
        const span = selectSecretSpan(match, rule.secretGroup);
        if (!span.ok) return span;
        const [start, end] = span.value;
        if (rule.entropy === 0 || entropy(text, start, end) > rule.entropy) hit(rule.id, start, end);
        // A rule can consume the delimiter that starts its next match.
        pattern.lastIndex = end;
      }
    }
    return ok(undefined);
  }

  return ok(text => {
    if (text.length > MAX_WINDOW_LENGTH) return err('INPUT_TOO_LARGE');
    const lower = text.toLowerCase();
    // A JSON string can stand anywhere in a text: behind a line number, a log prefix or prose.
    const hasStrings = text.includes('"');
    const compactJson = hasStrings && /^\s*[\[{]/.test(text) && parseJson(text).ok;
    const hits: SecretHit[] = [];
    const seen = hasStrings ? new Set<string>() : undefined;
    let markerEnds: Uint32Array | undefined;
    for (const match of text.matchAll(MARKER)) {
      markerEnds ??= new Uint32Array(text.length);
      const end = match.index + match[0].length;
      markerEnds.fill(end, match.index, end);
    }
    const hit: ReportHit = (ruleId, start, end) => {
      if (start >= end || end <= (markerEnds?.[start] ?? 0)) return;
      if (seen !== undefined) {
        const key = `${ruleId}:${start}:${end}`;
        if (seen.has(key)) return;
        seen.add(key);
      }
      hits.push({ ruleId, start, end });
    };
    const result = collect(text, lower, hit, compactJson);
    if (!result.ok) return result;
    if (hasStrings) {
      const fields = jsonSpans(text, hit, (value, report) => collect(value, value.toLowerCase(), report, false));
      if (!fields.ok) return fields;
    }
    return ok(hits);
  });
}

let linear: Result<SpanFinder> | undefined;

export function findLinearSpans(text: string): Result<readonly SecretHit[]> {
  linear ??= createSpanFinder();
  return linear.ok ? linear.value(text) : linear;
}

function tokenStart(text: string, cut: number): number {
  for (; cut > 0 && !EDGE_DELIMITER.test(text.charAt(cut - 1)); cut -= 1) { /* Find the token start. */ }
  return cut;
}

function safeCut(text: string, cap: number): number {
  if (text.length <= cap) return text.length;
  const cut = scalarBoundary(text, cap);
  for (const match of text.matchAll(MARKER)) {
    if (match.index < cut && cut < match.index + match[0].length) return match.index;
  }
  const start = tokenStart(text, cut);
  let end = cut;
  for (; end < text.length && !EDGE_DELIMITER.test(text.charAt(end)); end += 1) { /* Find the token end. */ }
  return end - start >= MIN_EDGE_TOKEN ? start : cut;
}

export function redactWindow(window: RedactionWindow, find: SpanFinder): Result<RedactedText> {
  const { text, cap, truncated } = window;
  const result = find(text);
  if (!result.ok) return result;
  // Use one bucket per start offset. Union intersecting spans in a forward pass.
  const starts: (SecretHit | undefined)[] = [];
  for (const hit of result.value) {
    if (hit.end > (starts[hit.start]?.end ?? 0)) starts[hit.start] = hit;
  }
  const tail = truncated ? tokenStart(text, text.length) : text.length;
  const pieces: string[] = [];
  let cursor = 0;
  let redactions = 0;
  for (let i = 0; i < starts.length && i <= tail; ) {
    const first = starts[i];
    if (first === undefined) {
      i += 1;
      continue;
    }
    let end = first.end;
    for (let j = i + 1; j < end; j += 1) end = Math.max(end, starts[j]?.end ?? 0);
    pieces.push(text.slice(cursor, i), `[REDACTED:${first.ruleId}]`);
    cursor = end;
    i = end;
    redactions += 1;
  }
  if (cursor < tail) pieces.push(text.slice(cursor, tail));
  const redacted = pieces.join('');
  const cut = safeCut(redacted, cap);
  return ok({ text: redacted.slice(0, cut), redactions, truncated: truncated || cut < redacted.length });
}

export function redactText(text: string, cap: number): Result<RedactedText> {
  const window = makeRedactionWindow(text, cap);
  return window.ok ? redactWindow(window.value, findLinearSpans) : window;
}
