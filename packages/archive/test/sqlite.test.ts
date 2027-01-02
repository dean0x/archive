import fs, { closeSync, lstatSync, openSync, renameSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { startFileChurn } from '../../../tests/helpers/file-churn.js';
import { inspectPrivate, openFileDescriptors } from '../src/fsx.js';
import { withLock } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';
import { connectionDescriptor, openDatabase } from '../src/sqlite.js';

const hostLists = process.platform === 'darwin' || process.platform === 'linux';
const held = new Set<number>();

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const fd of held) closeSync(fd);
  held.clear();
});

function hold(path: string): number {
  const fd = openSync(path, 'r');
  held.add(fd);
  return fd;
}

function release(fd: number): void {
  closeSync(fd);
  held.delete(fd);
}

/** The open files before a connection, and the stat of the file that it must hold. */
function inspected() {
  const root = initializedRoot();
  const file = (name: string): string => {
    const path = join(root, name);
    writeFileSync(path, name, { mode: 0o600 });
    return path;
  };
  const right = file('right');
  const wrong = file('wrong');
  const other = file('other');
  const before = openFileDescriptors();
  if (!before.ok) throw new Error('descriptor list');
  return { right, wrong, other, before: before.value, expected: lstatSync(right, { bigint: true }) };
}

describe.runIf(hostLists)('connectionDescriptor with more than one new open file', () => {
  it('accepts when the other file is closed in the next list', () => {
    const { right, other, before, expected } = inspected();
    const connection = hold(right);
    const extra = hold(other);
    const pause = vi.fn(() => { release(extra); });
    expect(connectionDescriptor(before, expected, pause)).toEqual(ok(connection));
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it('gives LOCK_BUSY after five lists when another file stays open', () => {
    const { right, other, before, expected } = inspected();
    hold(right);
    hold(other);
    const pause = vi.fn();
    expect(connectionDescriptor(before, expected, pause)).toEqual(err('LOCK_BUSY'));
    expect(pause).toHaveBeenCalledTimes(4);
  });

  it('refuses a wrong file at once, with no pause', () => {
    const { wrong, before, expected } = inspected();
    hold(wrong);
    const pause = vi.fn();
    expect(connectionDescriptor(before, expected, pause)).toEqual(err('NOT_ACTIVE'));
    expect(pause).not.toHaveBeenCalled();
  });

  it('refuses a wrong file that is open together with the right one, in all five lists', () => {
    const { right, wrong, before, expected } = inspected();
    hold(wrong);
    hold(right);
    const pause = vi.fn();
    expect(connectionDescriptor(before, expected, pause)).toEqual(err('LOCK_BUSY'));
    expect(pause).toHaveBeenCalledTimes(4);
  });

  it('refuses with NOT_ACTIVE when the right file goes away and the wrong one stays', () => {
    const { right, wrong, before, expected } = inspected();
    hold(wrong);
    const extra = hold(right);
    const pause = vi.fn(() => { release(extra); });
    expect(connectionDescriptor(before, expected, pause)).toEqual(err('NOT_ACTIVE'));
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it('accepts the held right file when its path names another file in the next list', () => {
    const { right, wrong, other, before, expected } = inspected();
    const connection = hold(right);
    const extra = hold(other);
    const pause = vi.fn(() => {
      renameSync(wrong, right);
      release(extra);
    });
    expect(connectionDescriptor(before, expected, pause)).toEqual(ok(connection));
  });

  it('refuses a held wrong file when the path names the right file in the next list', () => {
    const { right, wrong, before, expected } = inspected();
    hold(wrong);
    const extra = hold(right);
    const pause = vi.fn(() => {
      release(extra);
      renameSync(right, wrong);
    });
    expect(connectionDescriptor(before, expected, pause)).toEqual(err('NOT_ACTIVE'));
  });

  it('refuses at once when there is no new file', () => {
    const { before, expected } = inspected();
    const pause = vi.fn();
    expect(connectionDescriptor(before, expected, pause)).toEqual(err('NOT_ACTIVE'));
    expect(pause).not.toHaveBeenCalled();
  });

  it('accepts when the right file is open two times and then one time', () => {
    const { right, before, expected } = inspected();
    const connection = hold(right);
    const extra = hold(right);
    const pause = vi.fn(() => { release(extra); });
    expect(connectionDescriptor(before, expected, pause)).toEqual(ok(connection));
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it('keeps the code of a list that fails after a pause', () => {
    const { right, other, before, expected } = inspected();
    hold(right);
    hold(other);
    const pause = vi.fn(() => {
      vi.spyOn(fs, 'readdirSync').mockImplementation(() => { throw new Error('fixture'); });
      syncBuiltinESMExports();
    });
    expect(connectionDescriptor(before, expected, pause)).toEqual(err('IO_ERROR'));
    expect(pause).toHaveBeenCalledTimes(1);
  });
});

/** An empty database file and an open of it that keeps one more file open through all lists. */
function crowdedOpen(): Result<unknown> {
  const root = initializedRoot();
  const path = join(root, 'crowded.db');
  const other = join(root, 'other');
  writeFileSync(path, '', { mode: 0o600 });
  writeFileSync(other, 'x', { mode: 0o600 });
  const checked = inspectPrivate(path, 'file');
  if (!checked.ok || checked.value === undefined) throw new Error('fixture');
  const list = fs.readdirSync;
  let lists = 0;
  vi.spyOn(fs, 'readdirSync').mockImplementation(((target: string, ...rest: never[]) => {
    // The second list is the first one after the open of the connection.
    if (++lists === 2) hold(other);
    return list(target, ...rest);
  }) as typeof fs.readdirSync);
  syncBuiltinESMExports();
  return openDatabase(path, checked.value, { readOnly: true, waitMs: 10 });
}

async function codesUnderChurn(root: string, open: () => Result<unknown>): Promise<ReadonlyMap<string, number>> {
  const churn = await startFileChurn(join(root, 'churn'));
  const codes = new Map<string, number>();
  try {
    for (let round = 0; round < 500; round += 1) {
      const opened = open();
      const code = opened.ok ? 'OK' : opened.error.code;
      codes.set(code, (codes.get(code) ?? 0) + 1);
    }
  } finally {
    await churn.stop();
  }
  return codes;
}

it.runIf(hostLists).each([true, false])('keeps temporary database data in memory (read only: %s)', readOnly => {
  const path = join(initializedRoot(), 'store.db');
  writeFileSync(path, '', { mode: 0o600 });
  const db = unwrap(openDatabase(path, lstatSync(path, { bigint: true }), { readOnly, waitMs: 10 }));
  try {
    const setting = unwrap(db.prepare('PRAGMA temp_store'));
    expect(unwrap(setting.get())?.temp_store).toBe(2);
  } finally {
    db.close();
  }
});

describe.runIf(hostLists)('an open beside other open files of the process', () => {
  it('gives LOCK_BUSY from openDatabase when another file stays open', () => {
    expect(crowdedOpen()).toEqual(err('LOCK_BUSY'));
  });

  it('never refuses a good database while another thread opens and closes a file', async () => {
    const root = initializedRoot();
    const path = join(root, 'good.db');
    writeFileSync(path, '', { mode: 0o600 });
    const checked = inspectPrivate(path, 'file');
    if (!checked.ok || checked.value === undefined) throw new Error('fixture');
    const expected = checked.value;
    const codes = await codesUnderChurn(root, () => {
      const opened = openDatabase(path, expected, { readOnly: true, waitMs: 100 });
      if (opened.ok) opened.value.close();
      return opened;
    });
    expect([...codes.keys()].filter(code => code !== 'OK' && code !== 'LOCK_BUSY')).toEqual([]);
    expect(codes.get('OK') ?? 0).toBeGreaterThan(0);
  });

  it('never calls the project inactive at a lock while another thread opens and closes a file', async () => {
    const root = initializedRoot();
    const project = unwrap(checkActiveProject(root));
    const codes = await codesUnderChurn(root, () => withLock(project, 0, 2_000, () => ok(true)));
    expect([...codes.keys()].filter(code => code !== 'OK' && code !== 'LOCK_BUSY')).toEqual([]);
    expect(codes.get('OK') ?? 0).toBeGreaterThan(0);
  });
});
