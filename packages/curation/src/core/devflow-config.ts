import { ok } from '@internal/contract';
import { curationErr } from './errors.js';
import type { CurationResult } from './errors.js';

/** The devflow folder and its personal config file. These are devflow names, not archive names. */
export const DEVFLOW_DIR = '.devflow';
export const DEVFLOW_CONFIG_FILE = 'config.json';
/** The config is read only under this size, in bytes. A plan that grows past it is refused. */
export const MAX_CONFIG_BYTES = 4_096;

const FEATURES_KEY = 'features';
const CURATION_KEY = 'curation';
/** The JSON text of the one value that this module writes. */
const OFF = 'false';
const CREATED_TEXT = `{\n  "${FEATURES_KEY}": {\n    "${CURATION_KEY}": ${OFF}\n  }\n}\n`;
/** The deepest nesting that the scan accepts. A real config is flat, and the cap bounds the recursion. */
const MAX_DEPTH = 32;
const WHITESPACE: ReadonlySet<string> = new Set([' ', '\t', '\n', '\r']);
const DELIMITERS: ReadonlySet<string> = new Set([',', ']', '}', ...WHITESPACE]);
const ENCODER = new TextEncoder();

type Span = { readonly start: number; readonly end: number };
type Member = { readonly key: string; readonly start: number; readonly value: Span };
type ObjectNode = { readonly open: number; readonly close: number; readonly members: readonly Member[] };
type FeaturesView =
  | { readonly kind: 'absent' }
  | { readonly kind: 'foreign' }
  | { readonly kind: 'object'; readonly node: ObjectNode };
type ConfigDoc = { readonly text: string; readonly top: ObjectNode; readonly features: FeaturesView };

/** What the switch does to the config. `none` means that the config is already decided: nothing to write. */
export type DisablePlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'write'; readonly bytes: Uint8Array; readonly created: boolean };
/** What the restore does: nothing, a rewrite without the key, or the removal of a file that this module created. */
export type RestorePlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'write'; readonly bytes: Uint8Array }
  | { readonly kind: 'remove' };

function skip(text: string, from: number): number {
  let at = from;
  while (at < text.length && WHITESPACE.has(text.charAt(at))) at++;
  return at;
}

/** The index after the closing quote, or -1. Valid JSON escapes never hide a quote from this scan. */
function scanString(text: string, start: number): number {
  for (let at = start + 1; at < text.length; at++) {
    const char = text.charAt(at);
    if (char === '"') return at + 1;
    if (char === '\\') at++;
  }
  return -1;
}

function scanValue(text: string, at: number, depth: number): number {
  if (depth > MAX_DEPTH) return -1;
  const char = text.charAt(at);
  if (char === '{') {
    const node = scanObject(text, at, depth);
    return node === undefined ? -1 : node.close + 1;
  }
  if (char === '[') return scanArray(text, at, depth);
  if (char === '"') return scanString(text, at);
  let end = at;
  while (end < text.length && !DELIMITERS.has(text.charAt(end))) end++;
  return end > at ? end : -1;
}

function scanArray(text: string, open: number, depth: number): number {
  let at = skip(text, open + 1);
  if (text.charAt(at) === ']') return at + 1;
  for (let count = 0; count < text.length; count++) {
    const end = scanValue(text, at, depth + 1);
    if (end < 0) return -1;
    at = skip(text, end);
    const next = text.charAt(at);
    if (next === ']') return at + 1;
    if (next !== ',') return -1;
    at = skip(text, at + 1);
  }
  return -1;
}

/** Scan one object and every object inside it. A repeated key, after decoding its escapes, fails the scan. */
function scanObject(text: string, open: number, depth: number): ObjectNode | undefined {
  const members: Member[] = [];
  const seen = new Set<string>();
  let at = skip(text, open + 1);
  if (text.charAt(at) === '}') return { open, close: at, members };
  for (let count = 0; count < text.length; count++) {
    if (text.charAt(at) !== '"') return undefined;
    const keyEnd = scanString(text, at);
    if (keyEnd < 0) return undefined;
    const key: unknown = JSON.parse(text.slice(at, keyEnd));
    if (typeof key !== 'string' || seen.has(key)) return undefined;
    seen.add(key);
    const keyStart = at;
    at = skip(text, keyEnd);
    if (text.charAt(at) !== ':') return undefined;
    const valueStart = skip(text, at + 1);
    const valueEnd = scanValue(text, valueStart, depth + 1);
    if (valueEnd < 0) return undefined;
    members.push({ key, start: keyStart, value: { start: valueStart, end: valueEnd } });
    at = skip(text, valueEnd);
    const next = text.charAt(at);
    if (next === '}') return { open, close: at, members };
    if (next !== ',') return undefined;
    at = skip(text, at + 1);
  }
  return undefined;
}

function featuresOf(text: string, top: ObjectNode): FeaturesView | undefined {
  const member = top.members.find(candidate => candidate.key === FEATURES_KEY);
  if (member === undefined) return { kind: 'absent' };
  if (text.charAt(member.value.start) !== '{') return { kind: 'foreign' };
  const node = scanObject(text, member.value.start, 1);
  return node === undefined ? undefined : { kind: 'object', node };
}

/**
 * Parse the config bytes. They must be under 4,096 bytes of UTF-8 with no byte order mark, valid JSON with no
 * repeated key at any depth, and the top level must be an object. A failure changes nothing.
 */
function readConfig(bytes: Uint8Array): CurationResult<ConfigDoc> {
  if (bytes.length >= MAX_CONFIG_BYTES) return curationErr('CURATION_LIMIT');
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return curationErr('CURATION_SCHEMA');
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return curationErr('CURATION_SCHEMA');
    const open = skip(text, 0);
    const top = scanObject(text, open, 0);
    if (top === undefined || skip(text, top.close + 1) !== text.length) return curationErr('CURATION_SCHEMA');
    const features = featuresOf(text, top);
    return features === undefined ? curationErr('CURATION_SCHEMA') : ok({ text, top, features });
  } catch {
    return curationErr('CURATION_SCHEMA');
  }
}

function valueText(doc: ConfigDoc, member: Member): string {
  return doc.text.slice(member.value.start, member.value.end);
}

function curationMember(features: FeaturesView): Member | undefined {
  return features.kind === 'object' ? features.node.members.find(member => member.key === CURATION_KEY) : undefined;
}

/** The member of a `features` object that holds the key of this module and its current value text. */
function ownedKey(doc: ConfigDoc): { readonly node: ObjectNode; readonly member: Member } | undefined {
  const { features } = doc;
  const member = curationMember(features);
  return features.kind === 'object' && member !== undefined && valueText(doc, member) === OFF
    ? { node: features.node, member } : undefined;
}

/** Add one member after the last one. A multi-line object keeps the indent of its last member. */
function insertMember(text: string, node: ObjectNode, member: string): string {
  const last = node.members.at(-1);
  if (last === undefined) return `${text.slice(0, node.open)}{${member}}${text.slice(node.close + 1)}`;
  const lineStart = text.lastIndexOf('\n', last.start - 1) + 1;
  const lead = text.slice(lineStart, last.start);
  const separator = lineStart > 0 && /^[ \t]*$/u.test(lead) ? `,\n${lead}` : ', ';
  return `${text.slice(0, last.value.end)}${separator}${member}${text.slice(last.value.end)}`;
}

/** Remove one member with its comma. Every other byte stays. */
function removeMember(text: string, node: ObjectNode, member: Member): string {
  const index = node.members.indexOf(member);
  const previous = node.members[index - 1];
  const next = node.members[index + 1];
  if (next !== undefined) return `${text.slice(0, member.start)}${text.slice(next.start)}`;
  if (previous !== undefined) return `${text.slice(0, previous.value.end)}${text.slice(member.value.end)}`;
  return `${text.slice(0, node.open)}{}${text.slice(node.close + 1)}`;
}

/** Encode the new text and prove that it parses, stays under the size cap and holds the expected state. */
function finish(text: string, expectOff: boolean): CurationResult<Uint8Array> {
  const bytes = ENCODER.encode(text);
  const doc = readConfig(bytes);
  if (!doc.ok) return doc;
  const member = curationMember(doc.value.features);
  const state = member === undefined ? undefined : valueText(doc.value, member);
  return state === (expectOff ? OFF : undefined) ? ok(bytes) : curationErr('CURATION_SCHEMA');
}

/**
 * Plan the one change of the switch: `features.curation` set to false. `current` is the config file, or null when it
 * is absent. An explicit `features.curation` key, with any value, means no change. A `features` value that is not an
 * object is refused: the key cannot be added without replacing a user value. Other keys, their order and their text
 * stay as they are. The input is not changed.
 */
export function planDisable(current: Uint8Array | null): CurationResult<DisablePlan> {
  if (current === null) return ok({ kind: 'write', bytes: ENCODER.encode(CREATED_TEXT), created: true });
  const doc = readConfig(current);
  if (!doc.ok) return doc;
  const { text, top, features } = doc.value;
  if (features.kind === 'foreign') return curationErr('CURATION_SCHEMA');
  if (curationMember(features) !== undefined) return ok({ kind: 'none' });
  const next = features.kind === 'object'
    ? insertMember(text, features.node, `"${CURATION_KEY}": ${OFF}`)
    : insertMember(text, top, `"${FEATURES_KEY}": {"${CURATION_KEY}": ${OFF}}`);
  const bytes = finish(next, true);
  return bytes.ok ? ok({ kind: 'write', bytes: bytes.value, created: false }) : bytes;
}

/** True when the config holds the one key of this module and nothing else. */
function holdsKeyAlone(doc: ConfigDoc): boolean {
  const { top, features } = doc;
  return top.members.length === 1 && features.kind === 'object' && features.node.members.length === 1;
}

/**
 * Plan the restore. Only a `features.curation` key that still equals the value this module wrote is removed. A key
 * that the user changed or removed stays as the user left it. A file that this module created is removed only when
 * it holds that key alone. A file that fails the size or parse guard is refused. The input is not changed.
 */
export function planRestore(current: Uint8Array | null, created: boolean): CurationResult<RestorePlan> {
  if (current === null) return ok({ kind: 'none' });
  const doc = readConfig(current);
  if (!doc.ok) return doc;
  const owned = ownedKey(doc.value);
  if (owned === undefined) return ok({ kind: 'none' });
  if (created && holdsKeyAlone(doc.value)) return ok({ kind: 'remove' });
  const bytes = finish(removeMember(doc.value.text, owned.node, owned.member), false);
  return bytes.ok ? ok({ kind: 'write', bytes: bytes.value }) : bytes;
}
