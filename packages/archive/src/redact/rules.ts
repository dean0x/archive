import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import type { RuleDisposition } from './rule-accounting.js';
import { GENERATED_RULES, GENERATED_RULESET_ID } from './rules.generated.js';

export interface GitleaksRule {
  readonly id: string;
  readonly target: 'text' | 'path';
  readonly source: string;
  readonly keywords: readonly string[];
  /** Zero selects the full match. 'first' falls back to the full match if no capture participates. */
  readonly secretGroup: number | 'first';
  /** The match must have strictly more entropy than this value when it is positive. */
  readonly entropy: number;
  readonly disposition: RuleDisposition;
}

export const RULESET_ID = GENERATED_RULESET_ID;
/** Raise it with each change of a rule, the secret-file rule too. Then `redact --rerun` takes the stored sessions again. */
export const RULESET_VERSION = 5;
export const GITLEAKS_RULES = GENERATED_RULES;
export const LINEAR_GITLEAKS_RULES: readonly GitleaksRule[] = GITLEAKS_RULES.filter(rule => rule.disposition === 'linear');
export const RUNNER_ONLY_RULE_IDS: readonly string[] = GITLEAKS_RULES.filter(rule =>
  rule.disposition === 'runner-only').map(rule => rule.id);
export const RUNNER_ONLY_GITLEAKS_RULES: readonly GitleaksRule[] = GITLEAKS_RULES.filter(rule =>
  rule.disposition === 'runner-only' && rule.target === 'text');
export const PATH_GITLEAKS_RULES: readonly GitleaksRule[] = GITLEAKS_RULES.filter(rule => rule.target === 'path');

export function compileGitleaksRule(rule: GitleaksRule): Result<RegExp> {
  try {
    return ok(new RegExp(rule.source, 'dgu'));
  } catch {
    return err('INTERNAL');
  }
}

/** Return UTF-16 offsets only. The end offset is exclusive. */
export function selectSecretSpan(
  match: RegExpExecArray, secretGroup: GitleaksRule['secretGroup'],
): Result<readonly [number, number]> {
  const spans = match.indices;
  if (spans === undefined) return err('INTERNAL');
  const selected = secretGroup === 'first'
    ? spans.find((span, index) => index > 0 && span !== undefined && span[0] < span[1]) ?? spans[0]
    : spans[secretGroup];
  return selected !== undefined && selected[0] < selected[1] ? ok(selected) : err('INTERNAL');
}
