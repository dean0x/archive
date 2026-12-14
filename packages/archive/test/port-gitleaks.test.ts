import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { checkPin, generateRules, rewriteRe2 } from '../scripts/port-gitleaks.js';
import { readRules } from '../scripts/toml-read.js';

it('ports named captures, scoped modifiers, and the exact end anchor', () => {
  const port = rewriteRe2(String.raw`(?i)prefix:(?-i:X)(?P<value>(?s:.))\z`);
  expect(port).toMatchObject({ ok: true });
  if (!port.ok) return;
  const regex = new RegExp(port.value.source, 'du');
  expect(regex.exec('PREFIX:X\n')?.indices?.[1]).toEqual([8, 9]);
  expect(regex.test('PREFIX:xA')).toBe(false);
  expect(regex.test('PREFIX:XA\n')).toBe(false);
});

it.each([String.raw`(x)\1`, '(?m)x', '(?=x)x', String.raw`\p{L}+`])('refuses the unsupported port %s', pattern => {
  expect(rewriteRe2(pattern)).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
});

it('refuses a rule not listed in the accounting', () => {
  expect(generateRules(minimal, 'v8.30.1', new Map())).toMatchObject({ ok: false });
});

it('refuses a rule listed as linear if the checker rejects it', () => {
  const upstream = minimal.replace('pref([0-9]{4})', 'pref([0-9]+)');
  expect(generateRules(upstream, 'v8.30.1', new Map([['test-rule', 'linear']]))).toMatchObject({ ok: false });
});

it('refuses unsupported RE2 syntax even for a runner-only rule', () => {
  const upstream = minimal.replace('pref([0-9]{4})', '(?m)pref([0-9]+)');
  expect(generateRules(upstream, 'v8.30.1', new Map([['test-rule', 'runner-only']]))).toMatchObject({ ok: false });
});

const minimal = `[[rules]]
id = 'test-rule'
regex = '''pref([0-9]{4})'''
keywords = ['PREF']
`;

it('reads TOML literal patterns and normalizes keywords', () => {
  expect(readRules(minimal)).toEqual({ ok: true, value: [{
    id: 'test-rule', pattern: 'pref([0-9]{4})', target: 'text', keywords: ['pref'], secretGroup: 0, entropy: 0,
  }] });
});

it.each([
  `${minimal}unsupported = true`, `${minimal}keywords = ['duplicate']`,
  minimal.replace("['PREF']", '[]'), minimal.replace("['PREF']", '[1]'),
  minimal.replace("'test-rule'", "'../bad'"), '[rules]',
])('refuses malformed rules or unsupported rule fields', text => {
  expect(readRules(text)).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
});

const vendorRules = new URL('../vendor/gitleaks/gitleaks.toml', import.meta.url);
const vendorPin = new URL('../vendor/gitleaks/PIN', import.meta.url);

it('keeps the path-only rule separate from text rules', () => {
  const result = readRules(readFileSync(vendorRules, 'utf8'));
  expect(result).toMatchObject({ ok: true });
  if (!result.ok) return;
  expect(result.value.filter(rule => rule.target === 'path').map(rule => rule.id)).toEqual(['pkcs12-file']);
  expect(result.value.filter(rule => rule.id === 'freemius-secret-key').map(rule => rule.target)).toEqual(['text']);
});

it('checks the digest and refuses a change to the pinned bytes', () => {
  const pin = readFileSync(vendorPin, 'utf8');
  const rules = readFileSync(vendorRules);
  expect(checkPin(pin, rules)).toEqual({ ok: true, value: 'v8.30.1' });
  expect(checkPin(pin, Buffer.concat([rules, Buffer.from('\n')]))).toMatchObject({ ok: false });
});

it('reproduces the checked-in rules byte for byte with the tag in the id', () => {
  const generated = generateRules(readFileSync(vendorRules, 'utf8'), 'v8.30.1');
  expect(generated).toMatchObject({ ok: true });
  if (!generated.ok) return;
  expect(generated.value).toContain("GENERATED_RULESET_ID = 'gitleaks-v8.30.1'");
  const checkedIn = new URL('../src/redact/rules.generated.ts', import.meta.url);
  expect(generated.value === readFileSync(checkedIn, 'utf8')).toBe(true);
});
