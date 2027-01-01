import { MAX_INPUT_CHARS, SYSTEM_PROMPT } from './curator-io.js';
import type { TokenUsage } from './envelope.js';
const CHARS_PER_TOKEN = 2;
const OUTPUT_TOKENS_PER_REQUEST = 6_000;

/** Estimate tokens for one full pack when the call has no count. */
export const FULL_PACK_TOKEN_ESTIMATE = Math.ceil((MAX_INPUT_CHARS + SYSTEM_PROMPT.length) / CHARS_PER_TOKEN) + OUTPUT_TOKENS_PER_REQUEST;

/**
 * True for a call that costs no call and no tokens of the day: the program was signed out, and it gave no token count
 * at all or a count of zero for both. With one count of the two the cost is unknown, so the call costs a full pack.
 */
export function costsNothing(code: string, { inputTokens, outputTokens }: TokenUsage): boolean {
  if (code !== 'CURATION_SIGNED_OUT') return false;
  return (inputTokens === null && outputTokens === null) || (inputTokens === 0 && outputTokens === 0);
}

/** The text for a database that gives no usage. A log file that gives none has a text with its name. */
export const DAILY_USAGE_UNAVAILABLE = 'The curator cannot read today’s usage from ' +
  'curation/curation.db in the archive store. Try again later. If this text stays, report it as a fault of the archive.';

export interface DailyUsage {
  readonly calls: number;
  readonly tokens: number;
}
