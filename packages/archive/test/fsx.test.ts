import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { err, NAMES, ok, parseStagingName } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { appendPrivate, atomicWrite, createPrivate, makePrivateDir, pidAlive, readPrivate, stagingName, truncateToLastNewline } from '../src/fsx.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(homedir(), 'fsx-')); });
afterEach(() => rmSync(root, { recursive: true }));

it('creates private directories and never clobbers an exclusive file', () => {
  const dir = join(root, NAMES.archiveDir);
  const file = join(dir, NAMES.feedback);
  expect(makePrivateDir(dir)).toEqual(ok(undefined));
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(createPrivate(file, 'first')).toEqual(ok(undefined));
  expect(createPrivate(file, 'second').ok).toBe(false);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file, 'utf8')).toBe('first');
});

it('leaves an occupied staging name and its target intact', () => {
  const file = join(root, NAMES.state);
  const name = stagingName(NAMES.state);
  expect(name.ok).toBe(true);
  if (!name.ok) return;
  expect(parseStagingName(name.value)).toEqual(name);
  const planted = join(root, name.value);
  symlinkSync(file, planted);
  expect(atomicWrite(file, 'new', () => name)).toEqual(err('UNTRUSTED_FILE'));
  expect(existsSync(file)).toBe(false);
  writeFileSync(file, 'old', { mode: 0o600 });
  expect(readFileSync(planted, 'utf8')).toBe('old');
  expect(atomicWrite(file, 'new')).toEqual(ok(undefined));
  expect(readFileSync(file, 'utf8')).toBe('new');
});

it('refuses a linked or non-private file on read, append and replace', () => {
  const file = join(root, NAMES.feedback);
  const link = join(root, NAMES.tombstones);
  writeFileSync(file, 'old', { mode: 0o600 });
  symlinkSync(file, link);
  chmodSync(file, 0o644);
  for (const path of [file, link]) {
    expect(readPrivate(path, 20)).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
    expect(appendPrivate(path, 'new')).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
    expect(atomicWrite(path, 'new')).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
  }
  expect(readFileSync(file, 'utf8')).toBe('old');
});

it('keeps only complete lines and bounds reads', () => {
  const file = join(root, NAMES.feedback);
  expect(appendPrivate(file, 'one\ntwo\npartial')).toEqual(ok(undefined));
  expect(readPrivate(file, 3)).toMatchObject({ error: { code: 'INPUT_TOO_LARGE' } });
  expect(truncateToLastNewline(file)).toEqual(ok(undefined));
  expect(readFileSync(file, 'utf8')).toBe('one\ntwo\n');
  expect(truncateToLastNewline(file)).toEqual(ok(undefined));
});

it('classifies permission denial as alive and refuses process group ids', () => {
  expect(pidAlive(process.pid)).toEqual(ok(true));
  expect(pidAlive(0)).toMatchObject({ error: { code: 'BAD_INPUT' } });
  expect(pidAlive(1, () => { throw Object.assign(new Error(), { code: 'EPERM' }); })).toEqual(ok(true));
  expect(pidAlive(1, () => { throw Object.assign(new Error(), { code: 'ESRCH' }); })).toEqual(ok(false));
});

it('does not treat a directory as a regular file', () => {
  const file = join(root, NAMES.state);
  mkdirSync(file, { mode: 0o700 });
  expect(readPrivate(file, 10)).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
});
