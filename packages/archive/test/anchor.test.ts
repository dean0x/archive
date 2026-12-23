import { lstatSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, NAMES, ok } from '@internal/contract';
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

it('accepts 4,096 bytes and refuses 4,097 bytes on read and write', () => {
  const p = unwrap(checkActiveProject(initializedRoot(true)));
  const bytes = Buffer.alloc(4_096, 1);
  const oversized = Buffer.alloc(4_097);
  expect(writeAnchorSibling(p, NAME, bytes)).toEqual(ok(undefined));
  expect(readAnchorSibling(p, NAME)).toEqual(ok(bytes));
  expect(writeAnchorSibling(p, NAME, oversized)).toEqual(err('INPUT_TOO_LARGE'));
  expect(readAnchorSibling(p, NAME)).toEqual(ok(bytes));
  writeFileSync(join(p.root, NAMES.gitDir, NAME), oversized);
  expect(readAnchorSibling(p, NAME)).toEqual(err('INPUT_TOO_LARGE'));
});

it('refuses the reserved anchor name on read, write and remove', () => {
  const p = unwrap(checkActiveProject(initializedRoot(true)));
  const path = join(p.root, NAMES.gitDir, NAMES.anchor);
  const before = readFileSync(path);
  expect(readAnchorSibling(p, NAMES.anchor)).toEqual(err('BAD_INPUT'));
  expect(writeAnchorSibling(p, NAMES.anchor, Buffer.alloc(0))).toEqual(err('BAD_INPUT'));
  expect(removeAnchorSibling(p, NAMES.anchor)).toEqual(err('BAD_INPUT'));
  expect(readFileSync(path)).toEqual(before);
});

it('reserves the store folder name even when it does not exist', () => {
  const p = unwrap(checkActiveProject(initializedRoot(true)));
  const name = NAMES.gitStoreDir;
  expect(readAnchorSibling(p, name)).toEqual(err('BAD_INPUT'));
  expect(writeAnchorSibling(p, name, Buffer.alloc(0))).toEqual(err('BAD_INPUT'));
  expect(removeAnchorSibling(p, name)).toEqual(err('BAD_INPUT'));
});

it('refuses a linked sibling on write and remove', () => {
  const root = initializedRoot(true);
  const p = unwrap(checkActiveProject(root));
  symlinkSync(join(root, NAMES.gitDir, NAMES.anchor), join(root, NAMES.gitDir, NAME));
  expect(writeAnchorSibling(p, NAME, Buffer.alloc(1))).toEqual(err('UNTRUSTED_FILE'));
  expect(removeAnchorSibling(p, NAME)).toEqual(err('UNTRUSTED_FILE'));
});

it('rejects a malformed sibling name for read, write and remove', () => {
  const p = unwrap(checkActiveProject(initializedRoot(true)));
  const name = `${NAME}/fixture`;
  const failure = { error: { code: 'BAD_INPUT' } };
  expect(readAnchorSibling(p, name)).toMatchObject(failure);
  expect(writeAnchorSibling(p, name, Buffer.alloc(0))).toMatchObject(failure);
  expect(removeAnchorSibling(p, name)).toMatchObject(failure);
});

it('has no anchor siblings outside Git', () => {
  const p = unwrap(checkActiveProject(initializedRoot()));
  expect(readAnchorSibling(p, NAME)).toMatchObject({ error: { code: 'NO_ANCHOR' } });
  expect(removeAnchorSibling(p, NAME)).toMatchObject({ error: { code: 'NO_ANCHOR' } });
  expect(writeAnchorSibling(p, NAME, Buffer.alloc(0))).toMatchObject({ error: { code: 'NO_ANCHOR' } });
});
