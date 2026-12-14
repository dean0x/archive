import type { GitleaksRule } from '../../packages/archive/src/redact/rules.js';
import { RULE_SAMPLES } from '../../packages/archive/test/fixtures/rule-samples.js';

const SIZE = 64 * 1024;

function fill(seed: string): string {
  return `${seed}\n`.repeat(Math.ceil(SIZE / (seed.length + 1))).slice(0, SIZE);
}

/** Repeat an incomplete form of the manual sample, with the prefilter active. */
export function pathologicalInput(rule: GitleaksRule): string {
  const sample = RULE_SAMPLES[rule.id];
  if (sample === undefined) return '';
  const prefix = sample.text.slice(0, sample.span[0]);
  const partial = sample.text.slice(sample.span[0], Math.min(sample.span[0] + 12, sample.span[1] - 1));
  return fill(`${rule.keywords[0] ?? ''} ${prefix}${partial}!`);
}

export const CUSTOM_PATHOLOGICAL_INPUTS: Readonly<Record<string, string>> = {
  'private-key': fill(['-----BEGIN RSA ', 'PRIVATE KEY-----\n-----END ', 'PRIVATE KEY-----'].join('')),
  'auth-header': fill(`Proxy-Authorization: ${'x'.repeat(512)}`),
  'secret-assignment': fill(`my_token=${'x'.repeat(512)}`),
  'url-userinfo': fill(`https://${'x'.repeat(512)}/`),
  jwt: fill(`eyJ${'x'.repeat(512)}.part.`),
  'high-entropy': fill(`value=${'x'.repeat(512)}`),
};
