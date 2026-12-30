import { MAX_INPUT_CHARS, SYSTEM_PROMPT } from './curator-io.js';
import type { TokenUsage } from './envelope.js';
import type { AnswerForm } from './install.js';
import { REPLY_SCHEMA } from './reply-schema.js';
import { MAX_SLOTS_PER_DAY, RESERVED_SLOTS_PER_DAY } from './schedule.js';

export const DAILY_TOKEN_LIMIT = 150_000;
const CHARS_PER_TOKEN = 2;
const OUTPUT_TOKENS_PER_REQUEST = 6_000;
const STRUCTURED_REQUESTS = 2;
const REPLY_SCHEMA_CHARS = JSON.stringify(REPLY_SCHEMA).length;

// This estimate uses 2 characters per token. Calls on Dec 26–28, 2026 used about 2.4; the largest output used 5,694 tokens.
// Count the pack and system prompt per request. The fixed form adds its schema and a request for a correction.
export function estimateCallTokens(packChars: number, form: AnswerForm): number {
  const structured = form === 'structured';
  const chars = packChars + SYSTEM_PROMPT.length + (structured ? REPLY_SCHEMA_CHARS : 0);
  return (structured ? STRUCTURED_REQUESTS : 1) * (Math.ceil(chars / CHARS_PER_TOKEN) + OUTPUT_TOKENS_PER_REQUEST);
}

export const FULL_PACK_TOKEN_ESTIMATE = estimateCallTokens(MAX_INPUT_CHARS, 'structured');

/**
 * True for a call that costs no call and no tokens of the day: the program was signed out, and it gave no token count
 * at all or a count of zero for both. With one count of the two the cost is unknown, so the call costs a full pack.
 */
export function costsNothing(code: string, { inputTokens, outputTokens }: TokenUsage): boolean {
  if (code !== 'CURATION_SIGNED_OUT') return false;
  return (inputTokens === null && outputTokens === null) || (inputTokens === 0 && outputTokens === 0);
}

/**
 * True when a weak pack leaves the reserve of class 1 free: after its call the reserved slots of the 24 hours, and
 * after its larger estimate the tokens of one full pack. `otherSlots` leaves out the slot of this run.
 */
export function weakPackFits({ otherSlots, tokens, packChars }: {
  readonly otherSlots: number; readonly tokens: number; readonly packChars: number;
}): boolean {
  return otherSlots + 1 + RESERVED_SLOTS_PER_DAY <= MAX_SLOTS_PER_DAY &&
    tokens + estimateCallTokens(packChars, 'structured') + FULL_PACK_TOKEN_ESTIMATE <= DAILY_TOKEN_LIMIT;
}

/** The text for a database that gives no usage. A log file that gives none has a text with its name. */
export const DAILY_USAGE_UNAVAILABLE = 'The curator makes no call, because it cannot read today’s usage from ' +
  'curation/curation.db in the archive store. Try again later. If this text stays, report it as a fault of the archive.';

export interface DailyUsage {
  readonly calls: number;
  readonly tokens: number;
  readonly callLimit: number;
  readonly tokenLimit: number;
  readonly waiting: boolean;
  readonly notice: string | null;
}
