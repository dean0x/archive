import { describe, expect, test } from 'vitest';
import type { CurationErrorCode, CurationResult } from '../src/core/errors.js';
import {
  DEVFLOW_CONFIG_FILE, DEVFLOW_DIR, MAX_CONFIG_BYTES, planDisable, planRestore,
} from '../src/core/devflow-config.js';
import type { DisablePlan, RestorePlan } from '../src/core/devflow-config.js';

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

function value<T>(result: CurationResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

function codeOf<T>(result: CurationResult<T>): CurationErrorCode | 'ok' {
  return result.ok ? 'ok' : result.error.code;
}

function disabledText(text: string): string {
  const plan: DisablePlan = value(planDisable(encode(text)));
  if (plan.kind !== 'write') throw new Error(`plan is ${plan.kind}`);
  return decode(plan.bytes);
}

function restoredText(text: string, created = false): string {
  const plan: RestorePlan = value(planRestore(encode(text), created));
  if (plan.kind !== 'write') throw new Error(`plan is ${plan.kind}`);
  return decode(plan.bytes);
}

/** A valid config of exactly `size` bytes that holds the given `features` text. */
function configOfSize(size: number, features: string): string {
  const head = `{"features":${features},"pad":"`;
  const tail = '"}';
  return head + 'x'.repeat(size - head.length - tail.length) + tail;
}

describe('core', () => {
  test('the devflow names are the folder and file of devflow', () => {
    expect(`${DEVFLOW_DIR}/${DEVFLOW_CONFIG_FILE}`).toBe('.devflow/config.json');
  });

  // TP-139 (pure plan rules)
  describe('TP-139 the switch plans only features.curation false and keeps every other key', () => {
    test('a missing file is planned as a new file that holds that key alone', () => {
      const plan = value(planDisable(null));
      expect(plan.kind).toBe('write');
      if (plan.kind !== 'write') return;
      expect(plan.created).toBe(true);
      expect(JSON.parse(decode(plan.bytes))).toEqual({ features: { curation: false } });
    });

    test('a config without features gains one features object at the end and keeps the layout', () => {
      const original = '{\n  "reviewPublication": "auto",\n  "zeta": [1, 2]\n}\n';
      const next = disabledText(original);
      expect(next).toBe('{\n  "reviewPublication": "auto",\n  "zeta": [1, 2],\n  "features": {"curation": false}\n}\n');
      expect(Object.keys(JSON.parse(next) as object)).toEqual(['reviewPublication', 'zeta', 'features']);
    });

    test('an existing features object gains only the curation key after its other keys', () => {
      const original = '{"a": 1, "features": {"memory": true, "knowledge": false}, "b": {"c": null}}';
      const next = disabledText(original);
      expect(next).toBe('{"a": 1, "features": {"memory": true, "knowledge": false, "curation": false}, "b": {"c": null}}');
    });

    test('an empty object and an empty features object take the key', () => {
      expect(JSON.parse(disabledText('{}'))).toEqual({ features: { curation: false } });
      expect(JSON.parse(disabledText(' { "features" : { } } '))).toEqual({ features: { curation: false } });
    });

    test('key order, integer-like keys, large numbers and escapes stay byte for byte', () => {
      const original = '{"b": 1, "2": 12345678901234567890, "1": 1e999, "a\\u0062": "\\ud83d\\ude00", "x": 0.10}';
      const next = disabledText(original);
      expect(next.startsWith(original.slice(0, -1))).toBe(true);
      expect(next).toBe(`${original.slice(0, -1)}, "features": {"curation": false}}`);
    });

    test('the plan does not change its input and returns new bytes', () => {
      const input = encode('{"a": 1}');
      const copy = Uint8Array.from(input);
      const plan = value(planDisable(input));
      expect(input).toEqual(copy);
      if (plan.kind === 'write') expect(plan.bytes).not.toBe(input);
    });

    test('the written file stays parseable and plans no further change', () => {
      const next = disabledText('{"a": 1}');
      expect(value(planDisable(encode(next)))).toEqual({ kind: 'none' });
    });

    test('a plan that would grow the file past the size cap is refused', () => {
      const fits = configOfSize(MAX_CONFIG_BYTES - 1, '{}');
      expect(codeOf(planDisable(encode(fits)))).toBe('CURATION_LIMIT');
    });
  });

  // TP-140 (pure rule: the explicit key)
  describe('TP-140 an explicit features.curation key means no change', () => {
    test.each(['true', 'false', 'null', '"off"', '0', '{}'])('the value %s is left as it is', raw => {
      const original = `{"features": {"curation": ${raw}}}`;
      expect(value(planDisable(encode(original)))).toEqual({ kind: 'none' });
    });

    test('a key of another feature or a nested key of that name is no explicit key', () => {
      expect(value(planDisable(encode('{"features": {"memory": false}}'))).kind).toBe('write');
      expect(value(planDisable(encode('{"curation": false, "other": {"features": {"curation": true}}}'))).kind).toBe('write');
    });
  });

  // TP-141 (pure guards)
  describe('TP-141 a config that fails a guard is refused with no plan', () => {
    const refused: ReadonlyArray<readonly [string, Uint8Array, CurationErrorCode]> = [
      ['a file of 4,096 bytes', encode(configOfSize(MAX_CONFIG_BYTES, '{"curation": true}')), 'CURATION_LIMIT'],
      ['a large file', encode(configOfSize(MAX_CONFIG_BYTES * 4, '{"curation": true}')), 'CURATION_LIMIT'],
      ['a UTF-8 byte order mark', new Uint8Array([0xef, 0xbb, 0xbf, ...encode('{}')]), 'CURATION_SCHEMA'],
      ['a UTF-16 byte order mark', new Uint8Array([0xff, 0xfe, 0x7b, 0x00, 0x7d, 0x00]), 'CURATION_SCHEMA'],
      ['bytes that are not UTF-8', new Uint8Array([0x7b, 0xc3, 0x28, 0x7d]), 'CURATION_SCHEMA'],
      ['a repeated top-level key', encode('{"a": 1, "a": 2}'), 'CURATION_SCHEMA'],
      ['a repeated key written with an escape', encode('{"ab": 1, "a\\u0062": 2}'), 'CURATION_SCHEMA'],
      ['a repeated key in a nested object', encode('{"x": {"y": 1, "y": 1}}'), 'CURATION_SCHEMA'],
      ['a repeated key in an object inside an array', encode('{"x": [{"y": 1, "y": 1}]}'), 'CURATION_SCHEMA'],
      ['a repeated features key', encode('{"features": {}, "features": {}}'), 'CURATION_SCHEMA'],
      ['a repeated curation key', encode('{"features": {"curation": true, "curation": false}}'), 'CURATION_SCHEMA'],
      ['a parse error', encode('{"a": 1,}'), 'CURATION_SCHEMA'],
      ['text after the object', encode('{"a": 1} x'), 'CURATION_SCHEMA'],
      ['an empty file', encode(''), 'CURATION_SCHEMA'],
      ['a cut-off file', encode('{"features": {"curation"'), 'CURATION_SCHEMA'],
      ['an array at the top', encode('[{"features": {}}]'), 'CURATION_SCHEMA'],
      ['a string at the top', encode('"features"'), 'CURATION_SCHEMA'],
      ['a null at the top', encode('null'), 'CURATION_SCHEMA'],
      ['a number at the top', encode('7'), 'CURATION_SCHEMA'],
      ['nesting deeper than the cap', encode(`{"a": ${'['.repeat(40)}${']'.repeat(40)}}`), 'CURATION_SCHEMA'],
    ];

    test.each(refused)('%s', (_name, bytes, code) => {
      expect(codeOf(planDisable(bytes))).toBe(code);
    });

    test('the size cap is exclusive: 4,095 bytes pass and 4,096 bytes do not', () => {
      expect(codeOf(planDisable(encode(configOfSize(MAX_CONFIG_BYTES - 1, '{"curation": true}'))))).toBe('ok');
      expect(codeOf(planDisable(encode(configOfSize(MAX_CONFIG_BYTES, '{"curation": true}'))))).toBe('CURATION_LIMIT');
    });

    test.each(['"on"', 'null', '[]', 'true', '7'])('a features value %s is refused, as the key cannot be added', raw => {
      expect(codeOf(planDisable(encode(`{"features": ${raw}, "a": 1}`)))).toBe('CURATION_SCHEMA');
    });

    test('the same guards refuse a restore', () => {
      for (const [, bytes] of refused) expect(planRestore(bytes, false).ok).toBe(false);
    });

    test('a short run of broken text never throws', () => {
      const broken = ['{', '}', '{"a"', '{"a":', '{"a":}', '"\\', '{"a":"\\', '{"a":tru}', '\u0000', '{"a":1 "b":2}', '{,}'];
      for (const text of broken) {
        expect(planDisable(encode(text)).ok).toBe(false);
        expect(planRestore(encode(text), true).ok).toBe(false);
      }
    });
  });

  // TP-145 (pure plan rules)
  describe('TP-145 the restore removes only an unchanged key or a file created solely for it', () => {
    test('a key that still equals false is removed and the other bytes stay', () => {
      const original = '{\n  "reviewPublication": "auto",\n  "features": {\n    "memory": true\n  }\n}\n';
      expect(restoredText(disabledText(original))).toBe(original);
    });

    test('the restore of a switch undoes the added key at every position', () => {
      const first = '{"features": {"curation": false, "memory": true}, "a": 1}';
      expect(restoredText(first)).toBe('{"features": {"memory": true}, "a": 1}');
      const middle = '{"features": {"memory": true, "curation": false, "knowledge": true}}';
      expect(restoredText(middle)).toBe('{"features": {"memory": true, "knowledge": true}}');
      const last = '{"features": {"memory": true, "curation": false}}';
      expect(restoredText(last)).toBe('{"features": {"memory": true}}');
    });

    test.each(['true', 'null', '"false"', '0', '[false]', '{}', ' true '])('a key that the user changed to %s stays', raw => {
      const text = `{"features": {"curation": ${raw}}, "a": 1}`;
      expect(value(planRestore(encode(text), false))).toEqual({ kind: 'none' });
      expect(value(planRestore(encode(text), true))).toEqual({ kind: 'none' });
    });

    test('a key that the user removed, or a features value that is gone, leaves nothing to do', () => {
      expect(value(planRestore(encode('{"features": {"memory": true}}'), false))).toEqual({ kind: 'none' });
      expect(value(planRestore(encode('{"a": 1}'), true))).toEqual({ kind: 'none' });
      expect(value(planRestore(encode('{"features": "x"}'), true))).toEqual({ kind: 'none' });
    });

    test('a missing file leaves nothing to do', () => {
      expect(value(planRestore(null, true))).toEqual({ kind: 'none' });
    });

    test('a created file that holds the key alone is removed', () => {
      const created = value(planDisable(null));
      if (created.kind !== 'write') throw new Error('no file');
      expect(value(planRestore(created.bytes, true))).toEqual({ kind: 'remove' });
    });

    test('a created file that holds a user key as well is rewritten, not removed', () => {
      const text = '{"features": {"curation": false}, "mine": 1}';
      expect(value(planRestore(encode(text), true)).kind).toBe('write');
      expect(restoredText(text, true)).toBe('{"features": {}, "mine": 1}');
      const other = '{"features": {"curation": false, "memory": true}}';
      expect(restoredText(other, true)).toBe('{"features": {"memory": true}}');
    });

    test('a file that this module did not create is never removed', () => {
      const alone = '{"features": {"curation": false}}';
      expect(value(planRestore(encode(alone), false)).kind).toBe('write');
      expect(restoredText(alone, false)).toBe('{"features": {}}');
    });

    test('a file that fails a guard is refused so that the undo record stays', () => {
      expect(codeOf(planRestore(encode('{"features": {"curation": false},}'), true))).toBe('CURATION_SCHEMA');
      expect(codeOf(planRestore(encode(configOfSize(MAX_CONFIG_BYTES, '{"curation": false}')), true))).toBe('CURATION_LIMIT');
    });

    test('the restore does not change its input', () => {
      const input = encode('{"features": {"curation": false}, "a": 1}');
      const copy = Uint8Array.from(input);
      planRestore(input, false);
      expect(input).toEqual(copy);
    });
  });
});
