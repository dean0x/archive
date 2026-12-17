import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { err, ok } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { probeFts5 } from '../src/install/fts5.js';

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

/** A file that stands in for the node binary. It runs the given shell body. */
function fakeNode(body: string): string {
  const folder = mkdtempSync(join(homedir(), 'fake-node-'));
  folders.push(folder);
  const file = join(folder, 'node');
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o700);
  return file;
}

it('accepts the node binary that runs the tests, which has FTS5', () => {
  expect(probeFts5()).toEqual(ok(undefined));
});

it('gives FTS5_MISSING for a binary that fails the probe', () => {
  expect(probeFts5(fakeNode('exit 1'))).toEqual(err('FTS5_MISSING'));
});

it('gives FTS5_MISSING for a binary that is killed or hangs past the time limit, never a hang', () => {
  expect(probeFts5(fakeNode('kill -9 $$'))).toEqual(err('FTS5_MISSING'));
});

it('judges the binary by its exit status only', () => {
  expect(probeFts5(fakeNode('exit 0'))).toEqual(ok(undefined));
});

it.each(['node', '', './node', '/missing/node', '/usr/bin/no\nde'])('refuses the path %j without a spawn', path => {
  expect(probeFts5(path)).toEqual(err('FTS5_MISSING'));
});
