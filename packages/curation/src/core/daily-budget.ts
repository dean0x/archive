import { MAX_INPUT_CHARS, SYSTEM_PROMPT } from './curator-io.js';
import type { TokenUsage } from './envelope.js';
const CHARS_PER_TOKEN = 2;
const OUTPUT_TOKENS_PER_REQUEST = 6_000;

/** Estimate tokens for one full pack when the call has no count. */
export const FULL_PACK_TOKEN_ESTIMATE = Math.ceil((MAX_INPUT_CHARS + SYSTEM_PROMPT.length) / CHARS_PER_TOKEN) + OUTPUT_TOKENS_PER_REQUEST;

/** A sign-out or usage limit costs no try if both token counts are absent or both are zero. */
export function costsNothing(code: string, { inputTokens, outputTokens }: TokenUsage): boolean {
  if (code !== 'CURATION_SIGNED_OUT' && code !== 'CURATION_USAGE_LIMIT') return false;
  return (inputTokens === null && outputTokens === null) || (inputTokens === 0 && outputTokens === 0);
}

/** A usage limit keeps its slot for the pace and daily report, even if it costs no try. */
export function costsNoSlot(code: string, usage: TokenUsage): boolean {
  return code === 'CURATION_SIGNED_OUT' && costsNothing(code, usage);
}

/** The text for a database that gives no usage. A log file that gives none has a text with its name. */
export const DAILY_USAGE_UNAVAILABLE = 'The curator cannot read today’s usage from ' +
  'curation/curation.db in the archive store. Try again later. If this text stays, report it as a fault of the archive.';

export interface DailyUsage {
  readonly calls: number;
  readonly tokens: number;
}
