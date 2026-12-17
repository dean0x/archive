import { ok } from '@internal/contract';
import { expect, it } from 'vitest';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { createSpanFinder, findLinearSpans, makeRedactionWindow, redactText, redactWindow } from '../src/redact/engine.js';
import {
  compileGitleaksRule, GITLEAKS_RULES, LINEAR_GITLEAKS_RULES, RUNNER_ONLY_GITLEAKS_RULES, selectSecretSpan,
} from '../src/redact/rules.js';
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
  expect(unwrap(selectSecretSpan(match, rule.secretGroup))).toEqual(sample.span);
});

// These samples also match a custom rule at the same span. The text engine gives that marker precedence.
const HIGH_ENTROPY_MARKER = new Set([
  'adafruit-api-key', 'adobe-client-id', 'algolia-api-key', 'asana-client-secret', 'beamer-api-token',
  'bitbucket-client-id', 'bitbucket-client-secret', 'bittrex-access-key', 'bittrex-secret-key', 'cisco-meraki-api-key',
  'cloudflare-api-key', 'cloudflare-global-api-key', 'codecov-access-token', 'cohere-api-token', 'coinbase-access-token',
  'confluent-secret-key', 'contentful-delivery-api-token', 'datadog-access-token', 'defined-networking-api-token',
  'discord-api-token', 'discord-client-secret', 'droneci-access-token', 'dropbox-long-lived-api-token', 'facebook-secret',
  'fastly-api-token', 'finicity-api-token', 'flickr-access-token', 'freshbooks-access-token', 'gitlab-session-cookie',
  'gitter-access-token', 'gocardless-api-token', 'heroku-api-key', 'hubspot-api-key', 'intercom-api-key', 'jfrog-api-key',
  'jfrog-identity-token', 'kraken-access-token', 'kucoin-secret-key', 'launchdarkly-access-token', 'linear-client-secret',
  'lob-api-key', 'lob-pub-api-key', 'mailchimp-api-key', 'mailgun-private-api-token', 'mailgun-pub-key', 'mailgun-signing-key',
  'messagebird-client-id', 'netlify-access-token', 'new-relic-insert-key', 'new-relic-user-api-id', 'new-relic-user-api-key',
  'nytimes-access-token', 'okta-access-token', 'plaid-api-token', 'privateai-api-token', 'rapidapi-access-token',
  'sendbird-access-id', 'sendbird-access-token', 'sentry-access-token', 'squarespace-access-token', 'sumologic-access-token',
  'twitter-access-secret', 'twitter-access-token', 'twitter-api-secret', 'twitter-bearer-token', 'typeform-api-token',
  'yandex-api-key', 'yandex-aws-access-token', 'zendesk-secret-key',
]);

function expectedMarker(id: string): string {
  if (HIGH_ENTROPY_MARKER.has(id)) return 'high-entropy';
  if (id === 'snyk-api-token' || id === 'sonar-api-token') return 'secret-assignment';
  if (id === 'sidekiq-sensitive-url') return 'url-userinfo';
  return id;
}

it.each(LINEAR_GITLEAKS_RULES.map(rule => rule.id))('%s redacts only its hand-written span in the text engine', id => {
  const sample = RULE_SAMPLES[id];
  if (sample === undefined) return expect.unreachable();
  const [start, end] = sample.span;
  expect(unwrap(findLinearSpans(sample.text))).toContainEqual({ ruleId: id, start, end });
  expect(redactText(sample.text, 8_000)).toEqual(ok({
    text: `${sample.text.slice(0, start)}[REDACTED:${expectedMarker(id)}]${sample.text.slice(end)}`,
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

const TEXT_RULE_IDS = GITLEAKS_RULES.filter(rule => rule.target === 'text').map(rule => rule.id);
// The worker thread uses this finder: the linear rules and the rules that need the time-bounded runner.
const WORKER_FINDER = unwrap(createSpanFinder(RUNNER_ONLY_GITLEAKS_RULES));

it.each(TEXT_RULE_IDS)('%s leaves no raw value of its hand-written sample in a JSON string', id => {
  const sample = RULE_SAMPLES[id];
  if (sample === undefined) return expect.unreachable();
  const raw = sample.text.slice(...sample.span);
  const window = unwrap(makeRedactionWindow(JSON.stringify({ command: sample.text }), 8_000));
  const redacted = unwrap(redactWindow(window, WORKER_FINDER)).text;
  expect(redacted).not.toContain(raw);
  expect(redacted).not.toContain(JSON.stringify(raw).slice(1, -1));
});

// A tool result can show JSON behind a line number, a log prefix or prose. The whole text is then no JSON document.
const LINE_NUMBER = '     1\t';

it.each(TEXT_RULE_IDS)('%s leaves no raw value of its hand-written sample in a JSON string after a line number', id => {
  const sample = RULE_SAMPLES[id];
  if (sample === undefined) return expect.unreachable();
  const raw = sample.text.slice(...sample.span);
  const window = unwrap(makeRedactionWindow(`${LINE_NUMBER}${JSON.stringify({ command: sample.text })}`, 8_000));
  const redacted = unwrap(redactWindow(window, WORKER_FINDER)).text;
  expect(redacted).not.toContain(raw);
  expect(redacted).not.toContain(JSON.stringify(raw).slice(1, -1));
});

it('redacts the user and password of a curl command in a JSON string behind a line number', () => {
  const secret = ['ue14', ':', 'Ps6Qn3'].join('');
  const text = `${LINE_NUMBER}{"deploy": "curl -u ${secret}"}`;
  const window = unwrap(makeRedactionWindow(text, 8_000));
  expect(unwrap(redactWindow(window, WORKER_FINDER)).text).toBe(`${LINE_NUMBER}{"deploy": "curl -u [REDACTED:curl-auth-user]"}`);
});

it('redacts the same value behind prose and behind a log prefix', () => {
  const secret = ['ue14', ':', 'Ps6Qn3'].join('');
  for (const prefix of ['The file shows:\n', '2026-12-15T10:00:00Z INFO ']) {
    const window = unwrap(makeRedactionWindow(`${prefix}{"deploy": "curl -u ${secret}"}`, 8_000));
    expect(unwrap(redactWindow(window, WORKER_FINDER)).text).not.toContain(secret);
  }
});
