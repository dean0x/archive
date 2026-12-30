import fs, { closeSync, lstatSync, mkdtempSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { err, ok } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startFileChurn } from '../../../tests/helpers/file-churn.js';
import { closeStore, createStore, openStoreReadOnly } from '../src/shell/db.js';
import { newFileMatches, openFileIdentities } from '../src/shell/fsguard.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';

useHomeTrap();

const hostLists = process.platform === 'darwin' || process.platform === 'linux';
const DESCRIPTOR_DIR = process.platform === 'darwin' ? '/dev/fd' : '/proc/self/fd';
const NOT_ACTIVE = { ok: false, error: { code: 'NOT_ACTIVE' } };
const BUSY = { ok: false, error: { code: 'LOCK_BUSY' } };
const timeLeft = (): number => 2_000;

let root: string;
const held = new Set<number>();

beforeEach(() => { root = mkdtempSync(join(homedir(), 'match-')); });
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const fd of held) closeSync(fd);
  held.clear();
  rmSync(root, { recursive: true });
});

function file(name: string): string {
  const path = join(root, name);
  writeFileSync(path, name);
  return path;
}

function hold(path: string): number {
  const fd = openSync(path, 'r');
  held.add(fd);
  return fd;
}

function release(fd: number): void {
  closeSync(fd);
  held.delete(fd);
}

/** The open files before a connection, and the identity of the file that it must hold. */
function inspected() {
  const right = file('right');
  const wrong = file('wrong');
  const other = file('other');
  const before = openFileIdentities();
  if (!before.ok) throw new Error('descriptor list');
  return { right, wrong, other, before: before.value, expected: lstatSync(right, { bigint: true }) };
}

describe.runIf(hostLists)('newFileMatches with more than one new open file', () => {
  it('accepts when the other file is closed in the next list', () => {
    const { right, other, before, expected } = inspected();
    hold(right);
    const extra = hold(other);
    const pause = vi.fn(() => { release(extra); });
    expect(newFileMatches(before, expected, timeLeft, pause)).toEqual(ok(undefined));
    expect(pause.mock.calls).toEqual([[1]]);
  });

  it('gives LOCK_BUSY after five lists when another file stays open', () => {
    const { right, other, before, expected } = inspected();
    hold(right);
    hold(other);
    const pause = vi.fn();
    expect(newFileMatches(before, expected, timeLeft, pause)).toMatchObject(BUSY);
    expect(pause).toHaveBeenCalledTimes(4);
  });

  it('refuses a wrong file at once, with no pause', () => {
    const { wrong, before, expected } = inspected();
    hold(wrong);
    const pause = vi.fn();
    expect(newFileMatches(before, expected, timeLeft, pause)).toMatchObject(NOT_ACTIVE);
    expect(pause).not.toHaveBeenCalled();
  });

  it('refuses a wrong file that is open together with the right one, in all five lists', () => {
    const { right, wrong, before, expected } = inspected();
    hold(wrong);
    hold(right);
    const pause = vi.fn();
    expect(newFileMatches(before, expected, timeLeft, pause)).toMatchObject(BUSY);
    expect(pause).toHaveBeenCalledTimes(4);
  });

  it('refuses with NOT_ACTIVE when the right file goes away and the wrong one stays', () => {
    const { right, wrong, before, expected } = inspected();
    hold(wrong);
    const extra = hold(right);
    const pause = vi.fn(() => { release(extra); });
    expect(newFileMatches(before, expected, timeLeft, pause)).toMatchObject(NOT_ACTIVE);
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it('accepts the held right file when its path names another file in the next list', () => {
    const { right, wrong, other, before, expected } = inspected();
    hold(right);
    const extra = hold(other);
    const pause = vi.fn(() => {
      renameSync(wrong, right);
      release(extra);
    });
    expect(newFileMatches(before, expected, timeLeft, pause)).toEqual(ok(undefined));
  });

  it('refuses a held wrong file when the path names the right file in the next list', () => {
    const { right, wrong, before, expected } = inspected();
    hold(wrong);
    const extra = hold(right);
    const pause = vi.fn(() => {
      release(extra);
      renameSync(right, wrong);
    });
    expect(newFileMatches(before, expected, timeLeft, pause)).toMatchObject(NOT_ACTIVE);
  });

  it('refuses at once when there is no new file', () => {
    const { before, expected } = inspected();
    const pause = vi.fn();
    expect(newFileMatches(before, expected, timeLeft, pause)).toMatchObject(NOT_ACTIVE);
    expect(pause).not.toHaveBeenCalled();
  });

  it('accepts when the right file is open two times and then one time', () => {
    const { right, before, expected } = inspected();
    hold(right);
    const extra = hold(right);
    const pause = vi.fn(() => { release(extra); });
    expect(newFileMatches(before, expected, timeLeft, pause)).toEqual(ok(undefined));
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it('gives LOCK_BUSY with no pause when no time is left', () => {
    const { right, other, before, expected } = inspected();
    hold(right);
    hold(other);
    const pause = vi.fn();
    expect(newFileMatches(before, expected, () => 0, pause)).toMatchObject(BUSY);
    expect(pause).not.toHaveBeenCalled();
  });

  it('keeps the code of a list that fails after a pause', () => {
    const { right, other, before, expected } = inspected();
    hold(right);
    hold(other);
    const pause = vi.fn(() => {
      vi.spyOn(fs, 'readdirSync').mockImplementation(() => { throw new Error('fixture'); });
      syncBuiltinESMExports();
    });
    expect(newFileMatches(before, expected, timeLeft, pause)).toEqual(err('IO_ERROR'));
    expect(pause).toHaveBeenCalledTimes(1);
  });
});

function storedProject() {
  const { project } = createTestProject();
  const made = createStore(project, { deadline: { remainingMs: () => 2_000 } });
  if (!made.ok) throw new Error(made.error.code);
  closeStore(made.value);
  return project;
}

describe.runIf(hostLists)('a store open beside other open files of the process', () => {
  it('gives LOCK_BUSY, with one list of the connection, when the deadline has no time left', () => {
    const project = storedProject();
    const other = file('other');
    const list = fs.readdirSync;
    let lists = 0;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((path: string, ...rest: never[]) => {
      // The second list is the first one after the open of the connection.
      if (path === DESCRIPTOR_DIR && ++lists === 2) hold(other);
      return list(path, ...rest);
    }) as typeof fs.readdirSync);
    syncBuiltinESMExports();

    expect(openStoreReadOnly(project, { deadline: { remainingMs: () => 0 } })).toMatchObject(BUSY);
    expect(lists).toBe(2);
  });

  it('never calls the store inactive while another thread opens and closes a file', async () => {
    const project = storedProject();
    const churn = await startFileChurn(join(root, 'churn'));
    const codes = new Map<string, number>();
    try {
      for (let open = 0; open < 500; open += 1) {
        const opened = openStoreReadOnly(project, { deadline: { remainingMs: () => 2_000 } });
        const code = opened.ok ? 'OK' : opened.error.code;
        codes.set(code, (codes.get(code) ?? 0) + 1);
        if (opened.ok) closeStore(opened.value);
      }
    } finally {
      await churn.stop();
    }
    expect([...codes.keys()].filter(code => code !== 'OK' && code !== 'LOCK_BUSY')).toEqual([]);
    expect(codes.get('OK') ?? 0).toBeGreaterThan(0);
  });
});
