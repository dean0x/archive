import { expect, it } from 'vitest';

import { redactText } from '../src/redact/engine.js';

it('replaces an incomplete private key from BEGIN to the end', () => {
  const text = ['before -----BEGIN OPENSSH ', 'PRIVATE KEY-----\n', 'body'.repeat(30)].join('');
  expect(redactText(text, 64)).toEqual({
    ok: true, value: { text: 'before [REDACTED:private-key]', redactions: 1, truncated: false },
  });
});

it('preserves text after the matching end line', () => {
  const text = ['-----BEGIN RSA ', 'PRIVATE KEY-----\n', 'body\n-----END ',
    'PRIVATE KEY-----\n-----END RSA ', 'PRIVATE KEY-----\nafter'].join('');
  expect(redactText(text, 200)).toEqual({
    ok: true, value: { text: '[REDACTED:private-key]\nafter', redactions: 1, truncated: false },
  });
});

it('limits an incomplete private key to its JSON string field', () => {
  const value = ['-----BEGIN ', 'PRIVATE KEY-----\n', 'body'].join('');
  const text = JSON.stringify({ payload: value, status: 'kept' });
  expect(redactText(text, 200)).toMatchObject({
    ok: true, value: { text: '{"payload":"[REDACTED:private-key]","status":"kept"}', redactions: 1 },
  });
});

it('does not mistake a literal backslash and n for a line break in a JSON field', () => {
  const value = ['-----BEGIN ', 'PRIVATE KEY-----\n', 'body\\n-----END ', 'PRIVATE KEY-----\n', 'more body'].join('');
  const text = JSON.stringify({ payload: value });
  expect(redactText(text, 200)).toMatchObject({
    ok: true, value: { text: '{"payload":"[REDACTED:private-key]"}', redactions: 1 },
  });
});

it('removes the entire header value when it contains quoted fields', () => {
  const value = ['part', 'two'].join('-');
  const text = `Cookie: id="${value}"; extra=more\nafter`;
  expect(redactText(text, 200)).toMatchObject({
    ok: true, value: { text: 'Cookie: [REDACTED:auth-header]\nafter', redactions: 1 },
  });
});

it('keeps JSON delimiters around a header and an escaped assignment', () => {
  const text = String.raw`{"note":"Authorization: Basic example","password" : "word \"word\"","ok":true}`;
  expect(redactText(text, 200)).toMatchObject({
    ok: true, value: {
      text: String.raw`{"note":"Authorization: [REDACTED:auth-header]","password" : "[REDACTED:secret-assignment]","ok":true}`,
      redactions: 2,
    },
  });
});

it('moves the cut before a token of at least 16 chars that touches the edge', () => {
  for (const cap of [10, 23]) {
    expect(redactText(`before ${'x'.repeat(16)} after`, cap)).toEqual({
      ok: true, value: { text: 'before ', redactions: 0, truncated: true },
    });
  }
});

it('does not cut a redaction marker, even if it is shorter than 16 chars', () => {
  const text = ['eyJ', 'demo', '.', 'one', '.', 'two'].join('');
  expect(redactText(text, 10)).toEqual({
    ok: true, value: { text: '', redactions: 1, truncated: true },
  });
});

it('redacts a value that finishes beyond the cap and preserves the JSON quotes', () => {
  const text = JSON.stringify({ api_key: ['example', 'value'].join('').repeat(10), next: 'kept' });
  expect(redactText(text, 41)).toMatchObject({
    ok: true, value: { text: '{"api_key":"[REDACTED:secret-assignment]"', redactions: 1, truncated: true },
  });
});

it('checks a decoded field even if the window cuts the JSON document', () => {
  const text = String.raw`{"password":"${'word'.repeat(6)}","tail":"${'x'.repeat(20_000)}"}`;
  expect(redactText(text, 100)).toMatchObject({
    ok: true, value: { text: String.raw`{"password":"[REDACTED:secret-assignment]","tail":"`, truncated: true },
  });
});

it('does not cut a surrogate pair in half', () => {
  expect(redactText('a\u{1f680}b', 2)).toMatchObject({ ok: true, value: { text: 'a' } });
});

it('does not retain a token that continues past the redaction window', () => {
  const text = ['Bearer ', 'x'.repeat(70_000)].join('');
  expect(redactText(text, 40)).toMatchObject({
    ok: true, value: { text: 'Bearer [REDACTED:auth-header]', truncated: true },
  });
});

it('preserves a marker in a second pass but removes a larger value that contains one', () => {
  expect(redactText('{"password":"[REDACTED:secret-assignment]"}', 100)).toMatchObject({
    ok: true, value: { text: '{"password":"[REDACTED:secret-assignment]"}', redactions: 0 },
  });
  const text = ['password="', 'part-', '[REDACTED:secret-assignment]', '-rest"'].join('');
  expect(redactText(text, 100)).toMatchObject({
    ok: true, value: { text: 'password="[REDACTED:secret-assignment]"', redactions: 1 },
  });
});
