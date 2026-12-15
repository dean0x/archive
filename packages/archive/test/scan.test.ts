import { expect, it } from 'vitest';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { RULE_ACCOUNTING } from '../src/redact/rule-accounting.js';
import { RULE_SAMPLES } from './fixtures/rule-samples.js';

import * as scan from '../src/redact/scan.js';

it.each([
  ['auth-header', 'Proxy-Authorization: ', ['Basic ', 'example', '42'].join(''), ''],
  ['auth-header', 'Cookie: ', ['one=', 'first', '; two=', 'second'].join(''), ''],
  ['auth-header', 'Set-Cookie: ', ['one=', 'first', '; Path=/'].join(''), ''],
  ['auth-header', 'X-Api-Key: ', ['example', '42'].join(''), ''],
  ['secret-assignment', '{"MY_CREDENTIAL":"', ['word', '\\"', 'word'].join(''), '"}'],
  ['secret-assignment', 'Passwd: ', ['exam', 'ple42'].join(''), ''],
  ['url-userinfo', 'https://', ['user', 'name'].join(''), '@localhost/path'],
  ['url-userinfo', 'https://', ['user', ':', 'pass'].join(''), '@localhost/path'],
  ['url-userinfo', 'https://', ['user', "'", 'name'].join(''), '@localhost/path'],
  ['jwt', '', ['eyJ', 's', '.', 'e', '.', 'c'].join(''), ''],
  ['private-key', '', ['-----BEGIN ', 'PRIVATE KEY-----\n', 'example'].join(''), ''],
  ['high-entropy', 'value=', ['0123456789', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', '/+'].join(''), ''],
  ['high-entropy', 'value=', ['01234567', '89abcdef'].join('').repeat(2), ''],
  ['high-entropy', 'public-key ', ['0123456789', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', '/+'].join(''), ''],
])('%s reports only the span of the value', (ruleId, prefix, value, suffix) => {
  expect(scan.scanSecrets(prefix + value + suffix)).toMatchObject({
    ok: true, value: expect.arrayContaining([{ ruleId, start: prefix.length, end: prefix.length + value.length }]),
  });
});

it('applies the pinned rules to both occurrences beside a shared delimiter', () => {
  const first = RULE_SAMPLES['alibaba-access-key-id'];
  if (first === undefined) return expect.unreachable();
  const text = `${first.text};${first.text}`;
  expect(scan.scanSecrets(text)).toEqual({ ok: true, value: [
    { ruleId: 'alibaba-access-key-id', start: first.span[0], end: first.span[1] },
    { ruleId: 'alibaba-access-key-id', start: first.text.length + 1 + first.span[0], end: text.length },
  ] });
});

it('reports the source offsets of a token with an escaped JSON character', () => {
  const sample = RULE_SAMPLES['alibaba-access-key-id'];
  if (sample === undefined) return expect.unreachable();
  const prefix = '{"payload":"';
  const encoded = `\\u004c${sample.text.slice(1)}`;
  expect(scan.scanSecrets(`${prefix}${encoded}"}`)).toEqual({ ok: true, value: [
    { ruleId: 'alibaba-access-key-id', start: prefix.length, end: prefix.length + encoded.length },
  ] });
});

it.each([
  ['secret-assignment', '{"pass\\u0077ord":\n  "', ['word', 'word'].join('')],
  ['secret-assignment', '{"my secret field": "', ['word', 'word'].join('')],
  ['auth-header', '{"Co\\u006fkie": "', 'id=one'],
  ['high-entropy', '{"value": "', ['\\u0030', '123456789', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].join('')],
])('maps a decoded JSON field to its original %s value span', (ruleId, prefix, value) => {
  expect(scan.scanSecrets(`${prefix}${value}"}`)).toMatchObject({
    ok: true, value: expect.arrayContaining([{ ruleId, start: prefix.length, end: prefix.length + value.length }]),
  });
});

it('accepts 64 KiB but refuses one more UTF-8 byte', () => {
  const text = 'é'.repeat(32 * 1024);
  expect(scan.scanSecrets(text)).toEqual({ ok: true, value: [] });
  expect(scan.scanSecrets(`${text}x`)).toMatchObject({ ok: false, error: { code: 'INPUT_TOO_LARGE' } });
});

const runnerOnlyIds = [...RULE_ACCOUNTING].filter(([, disposition]) => disposition === 'runner-only').map(([id]) => id);

it('publishes the runner-only ids from the independent accounting', () => {
  expect([...scan.RUNNER_ONLY_RULE_IDS].sort()).toEqual(runnerOnlyIds.toSorted());
});

it.each(runnerOnlyIds)('does not apply the runner-only rule %s to its sample', id => {
  const sample = RULE_SAMPLES[id];
  if (sample === undefined) return expect.unreachable(`Missing sample: ${id}`);
  const hits = unwrap(scan.scanSecrets(sample.text));
  expect(hits.map(hit => hit.ruleId)).not.toContain(id);
});

it('ignores low entropy, short assignments and existing markers', () => {
  expect(scan.scanSecrets(`value=${'a'.repeat(32)}\ntoken=low\nBearer [REDACTED:jwt]`)).toEqual({ ok: true, value: [] });
});
