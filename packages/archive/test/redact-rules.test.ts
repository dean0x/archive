import { expect, it } from 'vitest';
import { compileGitleaksRule, GITLEAKS_RULES, selectSecretSpan } from '../src/redact/rules.js';
import { RULE_SAMPLES } from './fixtures/rule-samples.js';

it('has exactly one manual sample per pinned rule', () => {
  expect(Object.keys(RULE_SAMPLES).sort()).toEqual(GITLEAKS_RULES.map(rule => rule.id).sort());
});

it.each(GITLEAKS_RULES.map(rule => [rule.id, rule] as const))('%s selects the hand-written secret span', (id, rule) => {
  const sample = RULE_SAMPLES[id];
  expect(sample, id).toBeDefined();
  if (sample === undefined) return;
  expect(rule.keywords.some(word => sample.text.toLowerCase().includes(word))).toBe(true);
  const compiled = compileGitleaksRule(rule);
  expect(compiled.ok).toBe(true);
  if (!compiled.ok) return;
  const match = compiled.value.exec(sample.text);
  expect(match).not.toBeNull();
  if (match === null) return;
  expect(selectSecretSpan(match, rule.secretGroup)).toEqual({ ok: true, value: sample.span });
});
