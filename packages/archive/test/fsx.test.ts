import fs, { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { err, NAMES, ok, parseStagingName } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendPrivate, atomicWrite, createPrivate, createPrivateUnsynced, inspectPrivate, makePrivateDir, openFileDescriptors, pidAlive, readPrivate,
  publishNewFile, readPrivateHead, removePrivate, renamePrivate, replaceUserFile, stagingName, statPath,
  truncateToLastNewline,
} from '../src/fsx.js';
import { rulesFor, system } from '../src/system.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(homedir(), 'fsx-')); });
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  rmSync(root, { recursive: true });
});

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

it('creates a private file without sync with the same checks as the synced path', () => {
  const file = join(root, NAMES.feedback);
  expect(createPrivateUnsynced(file, 'first')).toEqual(ok(undefined));
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file, 'utf8')).toBe('first');
  expect(createPrivateUnsynced(file, 'second')).toEqual(err('CONCURRENT_CHANGE'));
  expect(readFileSync(file, 'utf8')).toBe('first');
  // A link is refused, and the file it points to is not created.
  const target = join(root, 'target');
  const link = join(root, NAMES.tombstones);
  symlinkSync(target, link);
  expect(createPrivateUnsynced(link, 'third')).toEqual(err('UNTRUSTED_FILE'));
  expect(existsSync(target)).toBe(false);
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

it('completes a published file with the same bytes without replacing it', () => {
  const path = join(root, NAMES.state);
  const name = stagingName(NAMES.state);
  if (!name.ok) return expect.unreachable();
  const temp = join(root, name.value);
  writeFileSync(temp, 'complete', { mode: 0o600 });
  fs.linkSync(temp, path);
  const original = statSync(path);

  expect(publishNewFile(path, Buffer.from('different'), () => true)).toEqual(ok('taken'));
  expect(existsSync(temp)).toBe(true);
  expect(publishNewFile(path, Buffer.from('complete'), () => true)).toEqual(ok('taken'));
  expect(existsSync(temp)).toBe(false);
  expect(statSync(path)).toMatchObject({ ino: original.ino, nlink: 1 });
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

describe('a look at a file in the moment of its replacement', () => {
  /** A `stat` that gives these link counts one after the other, then the last one again. */
  const links = (...counts: bigint[]) => vi.fn((path: string) => {
    const real = lstatSync(path, { bigint: true });
    const nlink = (counts.length > 1 ? counts.shift() : counts[0]) ?? 0n;
    return Object.assign(Object.create(Object.getPrototypeOf(real)) as typeof real, real, { nlink });
  });
  const plant = (mode = 0o600): string => {
    const file = join(root, NAMES.state);
    writeFileSync(file, 'new');
    chmodSync(file, mode);
    return file;
  };

  it('looks again and takes the new file', () => {
    const file = plant();
    for (const counts of [[0n, 1n], [0n, 0n, 0n, 1n]]) {
      const stat = links(...counts);
      expect(inspectPrivate(file, 'file', stat)).toMatchObject({ ok: true, value: { nlink: 1n } });
      expect(stat).toHaveBeenCalledTimes(counts.length);
    }
  });

  it('takes a file that is gone at the second look as absent', () => {
    const file = plant();
    const stat = links(0n);
    const gone = vi.fn((path: string) => {
      if (gone.mock.calls.length > 1) throw Object.assign(new Error('fixture'), { code: 'ENOENT' });
      return stat(path);
    });
    expect(inspectPrivate(file, 'file', gone)).toEqual(ok(undefined));
  });

  it('stops after three more looks with the code of a change', () => {
    const file = plant();
    const stat = links(0n);
    expect(inspectPrivate(file, 'file', stat)).toEqual(err('CONCURRENT_CHANGE'));
    expect(stat).toHaveBeenCalledTimes(4);
    expect(statPath(file, links(0n))).toMatchObject({ ok: true, value: { nlink: 0n } });
  });

  it('holds each new look to the full check', () => {
    const file = plant(0o644);
    expect(inspectPrivate(file, 'file', links(0n, 1n))).toEqual(err('UNTRUSTED_FILE'));
    expect(inspectPrivate(file, 'file', links(0n))).toEqual(err('UNTRUSTED_FILE'));
  });

  it('looks one time at a file that is refused for another reason', () => {
    const file = plant();
    const two = links(2n);
    expect(inspectPrivate(file, 'file', two)).toEqual(err('UNTRUSTED_FILE'));
    expect(two).toHaveBeenCalledTimes(1);
    const folder = links(1n);
    expect(inspectPrivate(root, 'file', folder)).toEqual(err('UNTRUSTED_FILE'));
    expect(folder).toHaveBeenCalledTimes(1);
  });
});

describe('a file that is replaced while a process opens it', () => {
  const plant = (): string => {
    const file = join(root, NAMES.state);
    writeFileSync(file, 'old', { mode: 0o600 });
    return file;
  };
  /** Another writer replaces the file directly after this call on it, this many times. */
  const replaceAfter = (call: 'lstatSync' | 'openSync', file: string, times: number, mode = 0o600) => {
    const real = fs[call] as (...args: unknown[]) => unknown;
    let left = times;
    const spy = vi.spyOn(fs, call as 'openSync').mockImplementation(((...args: unknown[]) => {
      const result = real(...args);
      if (args[0] === file && left > 0) {
        left -= 1;
        writeFileSync(`${file}.next`, `new ${times - left}`);
        chmodSync(`${file}.next`, mode);
        fs.renameSync(`${file}.next`, file);
      }
      return result;
    }) as typeof openSync);
    syncBuiltinESMExports();
    return () => spy.mock.calls.filter(([path]) => path === file).length;
  };

  it.each(['lstatSync', 'openSync'] as const)('reads the new file after a change behind %s', call => {
    const file = plant();
    replaceAfter(call, file, 3);
    expect(readPrivate(file, 10)).toEqual(ok(Buffer.from('new 3')));
  });

  it('stops after three more tries with the code of a change', () => {
    const file = plant();
    const opens = replaceAfter('openSync', file, 100);
    expect(readPrivate(file, 10)).toEqual(err('CONCURRENT_CHANGE'));
    expect(opens()).toBe(4);
  });

  it('holds the new file to the full check', () => {
    const file = plant();
    replaceAfter('openSync', file, 1, 0o644);
    expect(readPrivate(file, 10)).toEqual(err('UNTRUSTED_FILE'));
  });

  it('writes nothing to a file that took the place of the checked one', () => {
    const file = plant();
    const opens = replaceAfter('openSync', file, 1);
    expect(appendPrivate(file, 'more').ok).toBe(false);
    expect(opens()).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe('new 1');
  });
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

const hostLists = process.platform === 'darwin' || process.platform === 'linux';

it.runIf(hostLists)('lists the open regular files without a per-entry stat', () => {
  const fd = openSync(join(root, NAMES.state), constants.O_RDWR | constants.O_CREAT, 0o600);
  try {
    const listed = openFileDescriptors();
    expect(listed.ok && listed.value.has(fd)).toBe(true);
  } finally {
    closeSync(fd);
  }
});

// The largest 32-bit descriptor number. No process opens it, so it is never in use, even if another test opens a file
// at the same time. A number of a descriptor that a test has just closed can be reused by then.
const NEVER_OPEN = '2147483647';

it.runIf(hostLists)('skips a listed descriptor that is not open', () => {
  const listed = openFileDescriptors(() => [NEVER_OPEN]);
  expect(listed).toEqual(ok(new Map()));
});

it.runIf(hostLists)('fails closed on a listing error or a stray name', () => {
  const fault = () => { throw Object.assign(new Error('fixture'), { code: 'EIO' }); };
  expect(openFileDescriptors(fault)).toEqual(err('IO_ERROR'));
  expect(openFileDescriptors(() => ['0', 'x'])).toEqual(err('IO_ERROR'));
  expect(openFileDescriptors(() => ['99999999999'])).toEqual(err('IO_ERROR'));
});

it.runIf(hostLists)('accepts a listing of exactly 4,096 names and refuses 4,097', () => {
  expect(openFileDescriptors(() => Array.from({ length: 4_096 }, () => NEVER_OPEN))).toEqual(ok(new Map()));
  expect(openFileDescriptors(() => Array.from({ length: 4_097 }, () => NEVER_OPEN))).toEqual(err('IO_ERROR'));
});

it.runIf(hostLists)('refuses a ten digit descriptor name above the 32-bit limit before any status call', () => {
  const status = vi.spyOn(fs, 'fstatSync');
  syncBuiltinESMExports();
  expect(openFileDescriptors(() => ['2147483648'])).toEqual(err('IO_ERROR'));
  expect(status).not.toHaveBeenCalled();
  expect(openFileDescriptors(() => ['2147483647'])).toEqual(ok(new Map()));
});

it.runIf(hostLists)('fails closed if a listed descriptor has a status error other than being closed', () => {
  const fd = openSync(join(root, NAMES.state), constants.O_RDWR | constants.O_CREAT, 0o600);
  const status = fs.fstatSync;
  vi.spyOn(fs, 'fstatSync').mockImplementation(((target: number, ...rest: never[]) => {
    if (target === fd) throw Object.assign(new Error('fixture status error'), { code: 'EIO' });
    return status(target, ...rest);
  }) as typeof fs.fstatSync);
  syncBuiltinESMExports();
  try {
    expect(openFileDescriptors(() => [String(fd)])).toEqual(err('IO_ERROR'));
  } finally {
    closeSync(fd);
  }
});

it('fails closed on SunOS before it lists descriptors', () => {
  const list = vi.fn(() => ['0']);
  expect(openFileDescriptors(list, rulesFor('sunos'))).toEqual(err('IO_ERROR'));
  expect(list).not.toHaveBeenCalled();
});

it('keeps a change to a held file and returns the check error', () => {
  const file = join(root, 'user-file');
  writeFileSync(file, 'before');
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
    throw Object.assign(new Error('File is held'), { code: 'EBUSY' });
  });
  const wait = vi.spyOn(Atomics, 'wait').mockImplementation(() => {
    writeFileSync(file, 'changed');
    return 'timed-out';
  });
  syncBuiltinESMExports();

  const result = replaceUserFile(file, Buffer.from('after'), 0o600, () =>
    readFileSync(file, 'utf8') === 'before' ? ok(undefined) : err('CONCURRENT_CHANGE'), rulesFor('win32'));

  expect(result).toEqual(err('CONCURRENT_CHANGE'));
  expect(wait).toHaveBeenCalledTimes(1);
  expect(rename).toHaveBeenCalledTimes(1);
  expect(readFileSync(file, 'utf8')).toBe('changed');
});

it.each(['darwin', 'linux'] as const)('tries to replace and remove a held file only once on %s', host => {
  const file = join(root, 'user-file');
  const held = () => { throw Object.assign(new Error('File is held'), { code: 'EBUSY' }); };
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation(held);
  const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementation(held);
  const wait = vi.spyOn(Atomics, 'wait');
  syncBuiltinESMExports();

  expect(replaceUserFile(file, Buffer.from('after'), 0o600, () => ok(undefined), rulesFor(host)))
    .toEqual(err('IO_ERROR'));
  expect(rename).toHaveBeenCalledTimes(1);
  expect(unlink).toHaveBeenCalledTimes(1);
  expect(wait).not.toHaveBeenCalled();
});

it('keeps a new file at the name of a held file', () => {
  const file = join(root, 'held');
  const next = join(root, 'next');
  writeFileSync(file, 'first', { mode: 0o600 });
  writeFileSync(next, 'second', { mode: 0o600 });
  vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('File is held'), { code: 'EPERM' });
  });
  vi.spyOn(Atomics, 'wait').mockImplementationOnce(() => {
    fs.renameSync(next, file);
    return 'timed-out';
  });
  syncBuiltinESMExports();

  expect(removePrivate(file, { rules: rulesFor('win32') })).toEqual(err('CONCURRENT_CHANGE'));
  expect(readFileSync(file, 'utf8')).toBe('second');
});

it.each(['delete', 'replace', 'move'] as const)('keeps an edit to a held private file after %s', operation => {
  const file = join(root, 'held');
  const source = join(root, 'source');
  const edit = operation === 'delete' ? 'edit' : 'edited';
  writeFileSync(file, 'before', { mode: 0o600 });
  utimesSync(file, 1, 1);
  writeFileSync(source, 'new', { mode: 0o600 });
  const { busyLimitMs } = system;
  Object.defineProperty(system, 'busyLimitMs', { value: rulesFor('win32').busyLimitMs });
  vi.spyOn(performance, 'now').mockReturnValue(0);
  vi.spyOn(fs, operation === 'delete' ? 'unlinkSync' : 'renameSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('File is held'), { code: 'EBUSY' });
  });
  vi.spyOn(Atomics, 'wait').mockImplementationOnce(() => {
    writeFileSync(file, edit);
    utimesSync(file, 1, operation === 'delete' ? 1 : 2);
    return 'timed-out';
  });
  syncBuiltinESMExports();

  try {
    const run = { delete: () => removePrivate(file), replace: () => atomicWrite(file, 'new'), move: () => renamePrivate(source, file) };
    expect.soft(run[operation]()).toEqual(err('CONCURRENT_CHANGE'));
    expect(existsSync(file) && readFileSync(file, 'utf8')).toBe(edit);
  } finally {
    Object.defineProperty(system, 'busyLimitMs', { value: busyLimitMs });
  }
});

it('limits the number of attempts even if the clock stops', () => {
  const file = join(root, 'held');
  writeFileSync(file, 'first', { mode: 0o600 });
  vi.spyOn(performance, 'now').mockReturnValue(0);
  vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
  let attempts = 0;
  vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {
    attempts += 1;
    if (attempts <= 20) throw Object.assign(new Error('File is held'), { code: 'EBUSY' });
  });
  syncBuiltinESMExports();

  expect(removePrivate(file, { rules: rulesFor('win32') })).toEqual(err('IO_ERROR'));
  expect(attempts).toBeGreaterThan(1);
  expect(attempts).toBeLessThanOrEqual(20);
});

it('does not retry a delete after a disk error', () => {
  const file = join(root, 'file');
  writeFileSync(file, 'first', { mode: 0o600 });
  vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('Disk error'), { code: 'EIO' });
  });
  syncBuiltinESMExports();

  expect(removePrivate(file, { rules: rulesFor('win32') })).toEqual(err('IO_ERROR'));
  expect(existsSync(file)).toBe(true);
});

it('does not retry a file after a late wake', () => {
  const file = join(root, 'held');
  writeFileSync(file, 'first', { mode: 0o600 });
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('File is held'), { code: 'EACCES' });
  });
  vi.spyOn(Atomics, 'wait').mockImplementationOnce(() => {
    now = 31;
    return 'timed-out';
  });
  syncBuiltinESMExports();

  expect(removePrivate(file, { rules: rulesFor('win32'), limitMs: 30 })).toEqual(err('IO_ERROR'));
  expect(existsSync(file)).toBe(true);
});

it('reads only the head of a private file and refuses a link', () => {
  const file = join(root, NAMES.state);
  expect(createPrivate(file, 'abcdefghij')).toEqual(ok(undefined));
  expect(readPrivateHead(file, 4)).toEqual(ok(Buffer.from('abcd')));
  expect(readPrivateHead(file, 64)).toEqual(ok(Buffer.from('abcdefghij')));
  expect(readPrivateHead(file, 0)).toEqual(err('BAD_INPUT'));
  const link = join(root, NAMES.tombstones);
  symlinkSync(file, link);
  expect(readPrivateHead(link, 4)).toEqual(err('UNTRUSTED_FILE'));
});

it('moves a private file over a private file or an absent name, and refuses anything else', () => {
  const from = join(root, 'from');
  const to = join(root, 'to');
  expect(createPrivate(from, 'new')).toEqual(ok(undefined));
  expect(createPrivate(to, 'old')).toEqual(ok(undefined));
  expect(renamePrivate(from, to)).toEqual(ok(undefined));
  expect(existsSync(from)).toBe(false);
  expect(readFileSync(to, 'utf8')).toBe('new');
  expect(renamePrivate(from, join(root, 'other'))).toEqual(err('NOT_FOUND'));

  const link = join(root, 'link');
  const target = join(root, 'target');
  expect(createPrivate(target, 'kept')).toEqual(ok(undefined));
  symlinkSync(target, link);
  expect(createPrivate(from, 'again')).toEqual(ok(undefined));
  expect(renamePrivate(from, link)).toEqual(err('UNTRUSTED_FILE'));
  expect(readFileSync(target, 'utf8')).toBe('kept');
  expect(readFileSync(from, 'utf8')).toBe('again');

  mkdirSync(join(root, 'sub'), { mode: 0o700 });
  expect(renamePrivate(from, join(root, 'sub', 'to'))).toEqual(err('BAD_INPUT'));
});
