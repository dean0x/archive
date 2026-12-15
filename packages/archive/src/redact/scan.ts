import { err } from '@internal/contract';
import type { Result } from '@internal/contract';
import { findLinearSpans } from './engine.js';
import type { SecretHit } from './engine.js';

export { RULESET_ID, RULESET_VERSION, RUNNER_ONLY_RULE_IDS } from './rules.js';
export type { SecretHit } from './engine.js';

const MAX_SCAN_BYTES = 64 * 1024;

/** Return UTF-16 spans with exclusive end offsets. Never return a matched value. */
export function scanSecrets(text: string): Result<readonly SecretHit[]> {
  if (typeof text !== 'string') return err('BAD_INPUT');
  if (text.length > MAX_SCAN_BYTES || Buffer.byteLength(text, 'utf8') > MAX_SCAN_BYTES) return err('INPUT_TOO_LARGE');
  return findLinearSpans(text);
}
