import * as contract from '@internal/contract';
import { expect, it } from 'vitest';

const codes = [
  'NOT_A_PROJECT', 'ROOT_REFUSED', 'NOT_ACTIVE', 'UNTRUSTED_FILE', 'TRACKED_FILES',
  'NOT_IGNORED', 'SETTINGS_UNTRUSTED', 'SETTINGS_UNPARSABLE', 'FTS5_MISSING', 'NO_ANCHOR',
  'LOCK_BUSY', 'BAD_INPUT', 'UNSUPPORTED_PROJECT_RECORD', 'LIMIT_TOO_LARGE', 'INPUT_TOO_LARGE', 'AMBIGUOUS_PREFIX',
  'NOT_FOUND', 'IO_ERROR', 'CONCURRENT_CHANGE', 'INTERNAL', 'GIT_FAILED', 'CURATION_UPGRADE_MANAGED',
] as const;

it('exposes the complete set of contract error codes', () => {
  expect(contract).toHaveProperty('ERROR_CODES', codes);
});

it('returns the fixed error for each code and the exact value on success', () => {
  expect(contract).toHaveProperty('err');
  expect(contract).toHaveProperty('ok');
  for (const code of codes) {
    const result = contract.err(code);
    expect(result).toEqual({ ok: false, error: { code, message: contract.ERROR_MESSAGES[code] } });
    expect(result.error.message).toMatch(/^[A-Z].+\.$/);
  }
  expect(contract.ok(0)).toEqual({ ok: true, value: 0 });
});

it('does not repeat invalid JSON or an exception message', () => {
  expect(contract).toHaveProperty('parseJson');
  const raw = '{"fixture-private-text": bad}';
  expect(contract.parseJson(raw)).toEqual(contract.err('BAD_INPUT'));
  expect(JSON.stringify(contract.parseJson(raw))).not.toContain('fixture-private-text');
  expect(contract.parseJson('{"v":1}')).toEqual(contract.ok({ v: 1 }));
});
