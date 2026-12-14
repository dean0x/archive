import { ok } from '@internal/contract';
import { expect, it } from 'vitest';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { makeRedactionWindow, redactText, redactWindow } from '../src/redact/engine.js';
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
  const span = unwrap(selectSecretSpan(match, rule.secretGroup));
  expect(span).toEqual(sample.span);
  const window = unwrap(makeRedactionWindow(sample.text, 8_000));
  const [start, end] = span;
  const [wantStart, wantEnd] = sample.span;
  expect(redactWindow(window, () => ok([{ ruleId: id, start, end }]))).toEqual(ok({
    text: `${sample.text.slice(0, wantStart)}[REDACTED:${id}]${sample.text.slice(wantEnd)}`,
    redactions: 1, truncated: false,
  }));
});

it.each([
  ['private-key', 'before\n', ['-----BEGIN ', 'PRIVATE KEY-----\n', 'fixture\n', '-----END ', 'PRIVATE KEY-----'].join(''), '\nafter'],
  ['auth-header', 'Cookie: ', ['id=', 'fixture'].join(''), '\nafter'],
  ['secret-assignment', 'my_token="', ['exam', 'ple42'].join(''), '"; after'],
  ['url-userinfo', 'https://', ['user', ':', 'pass'].join(''), '@localhost/path'],
  ['jwt', 'before ', ['eyJ', 's', '.', 'e', '.', 'c'].join(''), ' after'],
  ['high-entropy', 'value=', ['0123456789', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', '/+'].join(''), '; after'],
])('%s replaces only its hand-written span', (id, prefix, value, suffix) => {
  expect(redactText(prefix + value + suffix, 8_000)).toEqual(ok({
    text: `${prefix}[REDACTED:${id}]${suffix}`, redactions: 1, truncated: false,
  }));
});
