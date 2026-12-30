import { chmodSync, lstatSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { archivePath } from '../src/guards.js';
import {
  MAX_HOOK_MISSES, MAX_HOOK_MISS_BYTES, countHookMiss, countSkippedStart, readHookMisses, readSkippedStarts,
  removeHookMisses, removeSkippedStarts,
} from '../src/hook-misses.js';
import { checkActiveProject } from '../src/project.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true, force: true }));

const file = () => join(p.root, archivePath(NAMES.hookMisses));
const content = () => readFileSync(file(), 'utf8');
const TIME = '2026-12-30T10:00:00.000Z';
const text = (count: number, last = TIME) => `{"v":1,"count":${count},"last":"${last}"}\n`;
const seed = (bytes: string, mode = 0o600) => {
  writeFileSync(file(), bytes);
  chmodSync(file(), mode);
};

it('keeps the starts that a hook skipped in a second file of the same form, apart from the events', () => {
  expect(countSkippedStart(p)).toEqual(ok(undefined));
  expect(countSkippedStart(p)).toEqual(ok(undefined));

  const found = unwrap(readSkippedStarts(p));
  expect([found?.count, readHookMisses(p)]).toEqual([2, ok(undefined)]);
  expect(readFileSync(join(p.root, archivePath(NAMES.skippedStarts)), 'utf8')).toBe(text(2, found?.last));

  expect(removeSkippedStarts(p)).toEqual(ok(undefined));
  expect(readSkippedStarts(p)).toEqual(ok(undefined));
});

it('has no count before the first event', () => {
  expect(readHookMisses(p)).toEqual(ok(undefined));
});

it('counts each event, with the time of the last one', () => {
  const before = Date.now();
  expect(countHookMiss(p)).toEqual(ok(undefined));
  const first = unwrap(readHookMisses(p));
  expect(first?.count).toBe(1);
  expect(Date.parse(first?.last ?? '')).toBeGreaterThanOrEqual(before);
  expect(content()).toBe(text(1, first?.last));
  expect(statSync(file()).mode & 0o7777).toBe(0o600);

  seed(text(1));
  expect(countHookMiss(p)).toEqual(ok(undefined));
  const second = unwrap(readHookMisses(p));
  expect(second?.count).toBe(2);
  expect(second?.last).not.toBe(TIME);
});

it('stops at the largest count, and its file stays within the size limit', () => {
  seed(text(MAX_HOOK_MISSES - 1));

  for (let event = 0; event < 2; event += 1) {
    expect(countHookMiss(p)).toEqual(ok(undefined));
    expect(unwrap(readHookMisses(p))?.count).toBe(MAX_HOOK_MISSES);
    expect(statSync(file()).size).toBeLessThanOrEqual(MAX_HOOK_MISS_BYTES);
  }
});

describe('a file that fails its checks', () => {
  it.each([
    ['is not JSON', 'not JSON'],
    ['is empty', ''],
    ['has no count', '{"v":1}\n'],
    ['has a count of zero', text(0)],
    ['has a count past the largest', text(MAX_HOOK_MISSES + 1)],
    ['has a part of a count', text(1.5)],
    ['has no time', text(1, 'yesterday')],
    ['has another version', text(1).replace('"v":1', '"v":2')],
    ['has one field more', `${JSON.stringify({ v: 1, count: 1, last: TIME, x: 1 })}\n`],
    ['is past the size limit', text(1) + ' '.repeat(MAX_HOOK_MISS_BYTES)],
  ])('%s: it is not used, not replaced and not removed', (_name, bytes) => {
    seed(bytes);

    expect(readHookMisses(p).ok).toBe(false);
    expect(countHookMiss(p).ok).toBe(false);
    expect(removeHookMisses(p).ok).toBe(false);
    expect(content() === bytes).toBe(true);
  });

  it('is a link: nothing is read or written through it', () => {
    const target = join(p.root, 'elsewhere.json');
    writeFileSync(target, text(1), { mode: 0o600 });
    symlinkSync(target, file());

    expect(readHookMisses(p)).toEqual(err('UNTRUSTED_FILE'));
    expect(countHookMiss(p)).toEqual(err('UNTRUSTED_FILE'));
    expect(removeHookMisses(p)).toEqual(err('UNTRUSTED_FILE'));
    expect(readlinkSync(file())).toBe(target);
    expect(readFileSync(target, 'utf8')).toBe(text(1));
  });

  it('has another mode: it stays as it is', () => {
    seed(text(1), 0o644);

    expect(countHookMiss(p)).toEqual(err('UNTRUSTED_FILE'));
    expect(removeHookMisses(p)).toEqual(err('UNTRUSTED_FILE'));
    expect(content()).toBe(text(1));
    expect(lstatSync(file()).mode & 0o7777).toBe(0o644);
  });
});

it('gives a code, and does not throw, when the folder can not be written', () => {
  const folder = join(p.root, archivePath(''));
  chmodSync(folder, 0o500);
  try {
    expect(countHookMiss(p).ok).toBe(false);
  } finally {
    chmodSync(folder, 0o700);
  }
});

it('removes a count file, and is content with none', () => {
  expect(removeHookMisses(p)).toEqual(ok(undefined));
  seed(text(3));
  expect(removeHookMisses(p)).toEqual(ok(undefined));
  expect(readHookMisses(p)).toEqual(ok(undefined));
});
