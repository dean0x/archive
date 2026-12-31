import { createHash, createHmac } from 'node:crypto';
import { PROMPT_PIECES_MAX, err, ok, parseSessionId } from '@internal/contract';
import type { AddedAgent, AgentKey, AgentWay, Result, SessionId } from '@internal/contract';
import { REDACTION_DROP } from '../redact/engine.js';

/** The row types of the internal form. The key holds the row type, not the stored kind. */
export type FormRowType = 'prompt' | 'answer' | 'summary' | 'note' | 'tool_call' | 'tool_result' | 'dropped' | 'undone' | 'unknown';

export interface EventRow {
  readonly sessionId: SessionId;
  /** The native id of the row, or empty if the agent gives none. */
  readonly nativeId: string;
  /** The index of the text in its source row, from 0. */
  readonly part: number;
  /** For one prompt in several pieces: 1 for the second piece, up to 3. The first piece has 0 or none. */
  readonly piece?: number;
  readonly rowType: FormRowType;
  /** The source value before any strip, decode, split or redaction. */
  readonly input: unknown;
}

const SESSION_LABEL = 'archive-session-v1';
const EVENT_LABEL = 'archive-event-v1';
const PROMPT_LABEL = 'archive-prompt-v1';
const CACHE_LABEL = 'archive-agents-cache-v1';
const READ_LABEL = 'archive-read-v1\n';
/** A shorter prompt gives no digest: two sessions can hold it by chance. */
const PROMPT_DIGEST_MIN_CHARS = 20;
const HMAC_KEY_BYTES = 32;
const DIGEST_CHARS = 32;
const MAX_INPUT_DEPTH = 256;
const EVENT_HASH = /^h:[0-9a-f]{32}$/;

const isCount = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

// Each part carries its count of UTF-8 bytes, so no two lists of parts give the same bytes.
const framed = (parts: readonly string[]): string => parts.map(part => `${Buffer.byteLength(part)}:${part}`).join('');

/**
 * The session id of a session of an agent: a UUID version 8 from the way, the source key and the native id.
 * Claude Code keeps its native ids.
 */
export function sessionIdFor(way: AgentWay, agent: AgentKey | AddedAgent, nativeId: string): Result<SessionId> {
  if (nativeId === '') return err('BAD_INPUT');
  if (way === 'reader' && agent === 'claude-code') return parseSessionId(nativeId);
  const bytes = createHash('sha256').update(framed([SESSION_LABEL, way, agent, nativeId])).digest().subarray(0, 16);
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x80, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString('hex');
  return parseSessionId(`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`);
}

/** True if a value nests no deeper than the key of a row can hold, so a recursive call can take it. */
export function fitsKeyDepth(value: unknown, depth = 0): boolean {
  if (value === null || typeof value !== 'object') return true;
  return depth < MAX_INPUT_DEPTH && Object.values(value).every(item => fitsKeyDepth(item, depth + 1));
}

// JSON with sorted keys at each depth and no spaces. A value that JSON can not hold gives nothing.
function sortedJson(value: unknown, depth: number): string | undefined {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : undefined;
  if (typeof value !== 'object') return undefined;
  if (depth >= MAX_INPUT_DEPTH) return undefined;
  if (Array.isArray(value)) {
    const items = Array.from(value, item => sortedJson(item, depth + 1));
    return items.includes(undefined) ? undefined : `[${items.join(',')}]`;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const data = value as Readonly<Record<string, unknown>>;
  const members = Object.keys(data).sort().map(key => {
    const member = sortedJson(data[key], depth + 1);
    return member === undefined ? undefined : `${JSON.stringify(key)}:${member}`;
  });
  return members.includes(undefined) ? undefined : `{${members.join(',')}}`;
}

/** `h:<32 hex>` of one row, with the HMAC key of `state.json`. A string input is taken as it is. */
export function eventHash(key: Buffer, row: EventRow): Result<string> {
  const piece = row.piece ?? 0;
  if (key.length !== HMAC_KEY_BYTES || !isCount(row.part) || !isCount(piece) || piece >= PROMPT_PIECES_MAX) {
    return err('BAD_INPUT');
  }
  const input = typeof row.input === 'string' ? row.input : sortedJson(row.input, 0);
  if (input === undefined) return err('BAD_INPUT');
  const index = piece === 0 ? String(row.part) : `${row.part}.${piece}`;
  // The frames go in one at a time, so that no copy of a large input is made.
  const hmac = createHmac('sha256', key);
  for (const part of [EVENT_LABEL, row.sessionId, row.nativeId, index, row.rowType, input]) {
    hmac.update(`${Buffer.byteLength(part)}:`).update(part);
  }
  return ok(`h:${hmac.digest('hex').slice(0, DIGEST_CHARS)}`);
}

export const ENCODED_DROP = '[DROPPED:encoded]';
// A media type, or `;base64` alone, then a comma. The data ends at the first space, quote or bracket. Each repeat
// before the comma has a bound, so that a long text with many starts and no comma does not take a long time.
const DATA_URL =
  /data:(?:[a-z]{1,64}\/[a-z0-9.+-]{1,128}(?:;[a-z0-9-]{1,64}=[^;,\s"']{0,256}){0,8}(?:;base64)?|;base64),[^\s"'<>)\]]*/giu;
const BASE64_RUN = /[A-Za-z0-9+/_-]+={0,2}/gu;
const BASE64_MAX = 1_000;

/** A data URL and an unbroken run of over 1,000 base64 characters become a marker, before the size cut. */
export function stripEncoded(text: string): { readonly text: string; readonly count: number } {
  let count = 0;
  const marker = (): string => {
    count += 1;
    return ENCODED_DROP;
  };
  const stripped = text.replace(DATA_URL, marker)
    .replace(BASE64_RUN, run => (run.replace(/=+$/u, '').length > BASE64_MAX ? marker() : run));
  return { text: stripped, count };
}

/**
 * The keyed digest that finds a copy of a prompt, 64 hex. The text is the whole redacted prompt, before it is split
 * into pieces. Encoded runs are markers, so a store that kept them gives the same digest. A prompt under 20 characters
 * gives none, and neither does the marker of a text that could not be redacted.
 */
export function promptDigest(key: Buffer, text: string): string | undefined {
  const plain = stripEncoded(text).text;
  if (plain === REDACTION_DROP.text || Array.from(plain).length < PROMPT_DIGEST_MIN_CHARS) return undefined;
  return createHmac('sha256', key).update(framed([PROMPT_LABEL, plain])).digest('hex');
}

/** A keyed digest for the cache of the scan, so that the cache names no session, folder or file of its parts. */
export function cacheDigest(key: Buffer, parts: readonly string[]): string {
  return createHmac('sha256', key).update(framed([CACHE_LABEL, ...parts])).digest('hex').slice(0, DIGEST_CHARS);
}

/**
 * The keyed digest that a read keeps in place of a text, in the form of an event hash. It is over the code units, so two
 * texts that differ only in an unpaired surrogate stay two. It is never stored.
 */
export function textDigest(key: Buffer, text: string): string {
  const digest = createHmac('sha256', key).update(READ_LABEL).update(text, 'utf16le').digest('hex');
  return `h:${digest.slice(0, DIGEST_CHARS)}`;
}

/** The `source_uid` of an event: the hash of its row and the occurrence of that hash. */
export function eventKey(hash: string, occurrence: number): Result<string> {
  return EVENT_HASH.test(hash) && isCount(occurrence) ? ok(`${hash}:${occurrence}`) : err('BAD_INPUT');
}
