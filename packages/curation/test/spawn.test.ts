import { describe, expect, it } from 'vitest';
import { unwrapEnvelope } from '../src/core/envelope.js';
import { MIN_CLAUDE_VERSION, versionAtLeast } from '../src/core/install.js';

const codeOf = (result: { readonly ok: boolean; readonly error?: { readonly code: string } }): string =>
  result.ok ? 'ok' : (result.error?.code ?? 'none');

const envelope = (fields: Record<string, unknown>): string =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, ...fields });

describe('the CLI envelope', () => {
  it('returns the model text of a successful envelope and ignores the other fields', () => {
    expect(unwrapEnvelope(envelope({ result: '{"deltas":[]}', usage: { input_tokens: 3 } }), 0))
      .toEqual({ ok: true, value: '{"deltas":[]}' });
  });

  it('does not read a success text as a failure, whatever words it holds', () => {
    const text = 'Invalid API key. Usage limit reached. Please run /login.';

    expect(unwrapEnvelope(envelope({ result: text }), 0)).toEqual({ ok: true, value: text });
  });

  it.each([
    ['text that is not JSON', 'plain words', 0, 'CURATION_SCHEMA'],
    ['a JSON array', '[]', 0, 'CURATION_SCHEMA'],
    ['a JSON string', '"text"', 0, 'CURATION_SCHEMA'],
    ['an envelope with no result', envelope({}), 0, 'CURATION_SCHEMA'],
    ['an envelope whose result is not text', envelope({ result: 7 }), 0, 'CURATION_SCHEMA'],
    ['an empty stdout', '', 0, 'CURATION_SCHEMA'],
  ])('refuses %s as invalid output', (_title, stdout, exit, code) => {
    expect(codeOf(unwrapEnvelope(stdout, exit))).toBe(code);
  });

  it.each([
    ['an error flag with sign-out text', envelope({ is_error: true, result: 'Invalid API key - Please run /login' }), 1, 'CURATION_SIGNED_OUT'],
    ['an expired token', envelope({ is_error: true, subtype: 'error_during_execution', result: 'OAuth token has expired' }), 1, 'CURATION_SIGNED_OUT'],
    ['sign-out text with no envelope', 'Not logged in. Please run /login', 1, 'CURATION_SIGNED_OUT'],
    ['an error flag with usage-limit text', envelope({ is_error: true, result: 'Claude usage limit reached' }), 1, 'CURATION_USAGE_LIMIT'],
    ['a limit text with no envelope', "You've hit your limit", 1, 'CURATION_USAGE_LIMIT'],
    ['the max-turns subtype', envelope({ is_error: true, subtype: 'error_max_turns' }), 1, 'CURATION_MAX_TURNS'],
    ['the max-turns subtype with exit zero', envelope({ subtype: 'error_max_turns' }), 0, 'CURATION_MAX_TURNS'],
    ['a refusal stop reason', envelope({ stop_reason: 'refusal', result: '' }), 0, 'CURATION_REFUSED'],
    ['an error flag with other text', envelope({ is_error: true, result: 'Something else broke' }), 1, 'IO_ERROR'],
    ['an error subtype with no flag', envelope({ subtype: 'error_during_execution', result: 'x' }), 0, 'IO_ERROR'],
    ['a success envelope with a failing exit', envelope({ result: '{"deltas":[]}' }), 1, 'IO_ERROR'],
    ['a success envelope with no exit code', envelope({ result: '{"deltas":[]}' }), null, 'IO_ERROR'],
    ['unknown text with a failing exit', 'unknown words', 2, 'IO_ERROR'],
  ])('maps %s to one safe code', (_title, stdout, exit, code) => {
    expect(codeOf(unwrapEnvelope(stdout, exit))).toBe(code);
  });

  it('never carries the stdout text in the error it returns', () => {
    const marker = 'zq-synthetic-marker';
    const failures = [
      unwrapEnvelope(envelope({ is_error: true, result: `Invalid API key ${marker}` }), 1),
      unwrapEnvelope(`not json ${marker}`, 0),
      unwrapEnvelope(`other ${marker}`, 1),
    ];

    for (const failure of failures) expect(JSON.stringify(failure)).not.toContain(marker);
  });
});

describe('the version floor', () => {
  it('names the lowest version on which the whole argument list was measured', () => {
    expect(MIN_CLAUDE_VERSION).toBe('2.1.286');
  });

  it.each([
    ['2.1.286', true],
    ['2.1.287', true],
    ['2.2.0', true],
    ['3.0', true],
    ['10.0.0', true],
    ['2.1.285', false],
    ['2.1', false],
    ['1.99.999', false],
    ['2.0.1000', false],
  ])('compares %s with the floor as %s', (version, expected) => {
    expect(versionAtLeast(version, MIN_CLAUDE_VERSION)).toBe(expected);
  });

  it('refuses a text that is not a version number', () => {
    expect(versionAtLeast('abc', MIN_CLAUDE_VERSION)).toBe(false);
    expect(versionAtLeast('', MIN_CLAUDE_VERSION)).toBe(false);
  });
});
