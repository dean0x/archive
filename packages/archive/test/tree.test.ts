import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import { afterEach, expect, it, vi } from 'vitest';
import { emptyRoot } from '../../../tests/helpers/archive-project.js';
import { checkRemovalFolder, removeTree } from '../src/install/tree.js';

const unlinked = vi.hoisted(() => [] as string[]);
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, unlinkSync: (path: string) => { unlinked.push(path); actual.unlinkSync(path); } };
});

const roots: string[] = [];
afterEach(() => {
  unlinked.length = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fresh(): string {
  const root = emptyRoot(false);
  roots.push(root);
  return root;
}

it('removes the file that proves the tree after every other file', () => {
  const root = fresh();
  const tree = join(root, `${NAMES.dataTempPrefix}0123456789ab`);
  const proof = join(tree, NAMES.project);
  mkdirSync(join(tree, NAMES.archiveDir, NAMES.sessionsDir), { recursive: true, mode: 0o700 });
  for (const path of [proof, join(tree, NAMES.ignoreFile), join(tree, NAMES.archiveDir, NAMES.state)]) {
    writeFileSync(path, '{}', { mode: 0o600 });
  }
  writeFileSync(join(tree, NAMES.archiveDir, NAMES.sessionsDir, 'record.jsonl'), 'text', { mode: 0o600 });
  expect(removeTree(tree, proof)).toEqual(ok(undefined));
  expect(existsSync(tree)).toBe(false);
  expect(unlinked).toHaveLength(4);
  expect(unlinked.at(-1)).toBe(proof);
});

it.each([
  ['700', true], ['755', true], ['770', true], ['775', true], ['1777', true], ['1707', true],
  ['707', false], ['777', false], ['757', false], ['702', false], ['2777', false],
])('judges a holding folder with the mode %s: removal allowed is %s', (mode, allowed) => {
  const root = fresh();
  chmodSync(root, parseInt(mode, 8));
  expect(checkRemovalFolder(root)).toEqual(allowed ? ok(undefined) : err('UNTRUSTED_FILE'));
});

it('refuses a holding folder that is missing, a file, or a link', () => {
  const root = fresh();
  writeFileSync(join(root, 'plain'), '', { mode: 0o600 });
  symlinkSync(root, join(root, 'link'));
  expect(checkRemovalFolder(join(root, 'absent'))).toEqual(err('NOT_FOUND'));
  expect(checkRemovalFolder(join(root, 'plain'))).toEqual(err('UNTRUSTED_FILE'));
  expect(checkRemovalFolder(join(root, 'link'))).toEqual(err('UNTRUSTED_FILE'));
});

it('removes nothing from a tree whose holding folder other users can write', () => {
  const root = fresh();
  const tree = join(root, `${NAMES.dataTempPrefix}0123456789ab`);
  mkdirSync(tree, { mode: 0o700 });
  writeFileSync(join(tree, NAMES.project), '{}', { mode: 0o600 });
  chmodSync(root, 0o777);
  expect(removeTree(tree)).toEqual(err('UNTRUSTED_FILE'));
  expect(unlinked).toEqual([]);
  expect(existsSync(join(tree, NAMES.project))).toBe(true);
});

it.each(['775', '1777'])('removes a tree from a holding folder that the group can write or that has the sticky bit (mode %s)', mode => {
  const root = fresh();
  const tree = join(root, `${NAMES.dataTempPrefix}0123456789ab`);
  mkdirSync(tree, { mode: 0o700 });
  writeFileSync(join(tree, NAMES.project), '{}', { mode: 0o600 });
  chmodSync(root, parseInt(mode, 8));
  expect(removeTree(tree)).toEqual(ok(undefined));
  expect(existsSync(tree)).toBe(false);
});
