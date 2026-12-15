import { expect, it } from 'vitest';
import { isLinearPattern } from '../src/redact/linear-check.js';

it.each([
  String.raw`(a)\1`, String.raw`(?<word>a)\k<word>`, '(?=a)b', '(?!a)b', '(?<=a)b', '(?<!a)b',
  '(a+)+$', '(?:a{2,}){2}', '[a-z]*b', 'a{8,}', '(?:a|aa){1,20}b', '(?:a?){40}b', 'a{1025}',
])('does not certify %s for the synchronous scan', pattern => {
  expect(isLinearPattern(pattern)).toBe(false);
});

it.each([
  String.raw`\b(prefix_[\w-]{10,80})$`, String.raw`[(?+*]{2}\+`, 'a{0,10}?b',
  '(?:AB){1,4}', '(?:a{1,2})?b', '(?:example|sample)_[a-z]{8}',
])('certifies the fixed bounded subset: %s', pattern => {
  expect(isLinearPattern(pattern)).toBe(true);
});
