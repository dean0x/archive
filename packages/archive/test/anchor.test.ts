import { lstatSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, ok } from '@internal/contract';
import { expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { readAnchorSibling, removeAnchorSibling, writeAnchorSibling } from '../src/anchor.js';
import { checkActiveProject } from '../src/project.js';

const NAME = `${NAMES.anchorPrefix}fixture`;

it('stores private sibling bytes in the common directory and removes them idempotently', () => {
  const root = initializedRoot(true);
  const p = unwrap(checkActiveProject(root));
  const bytes = Buffer.from([0, 1, 0xff]);
  expect(writeAnchorSibling(p, NAME, bytes)).toEqual(ok(undefined));
  expect(lstatSync(join(root, NAMES.gitDir, NAME)).mode & 0o777).toBe(0o600);
  expect(readAnchorSibling(p, NAME)).toEqual(ok(bytes));
  expect(removeAnchorSibling(p, NAME)).toEqual(ok(undefined));
  expect(removeAnchorSibling(p, NAME)).toEqual(ok(undefined));
  expect(readAnchorSibling(p, NAME)).toMatchObject({ error: { code: 'NOT_FOUND' } });
});

it('refuses an anchor name, a linked sibling and an oversized payload', () => {
  const root = initializedRoot(true);
  const p = unwrap(checkActiveProject(root));
  const bytes = Buffer.alloc(4097);
  expect(writeAnchorSibling(p, NAME, bytes)).toMatchObject({ error: { code: 'INPUT_TOO_LARGE' } });
  expect(removeAnchorSibling(p, NAMES.anchor)).toMatchObject({ error: { code: 'BAD_INPUT' } });
  symlinkSync(join(root, NAMES.gitDir, NAMES.anchor), join(root, NAMES.gitDir, NAME));
  expect(writeAnchorSibling(p, NAME, bytes.subarray(0, 1))).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
  expect(removeAnchorSibling(p, NAME)).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
});

it('has no anchor siblings outside Git', () => {
  const p = unwrap(checkActiveProject(initializedRoot()));
  expect(readAnchorSibling(p, NAME)).toMatchObject({ error: { code: 'NO_ANCHOR' } });
  expect(removeAnchorSibling(p, NAME)).toMatchObject({ error: { code: 'NO_ANCHOR' } });
  expect(writeAnchorSibling(p, NAME, Buffer.alloc(0))).toMatchObject({ error: { code: 'NO_ANCHOR' } });
});
