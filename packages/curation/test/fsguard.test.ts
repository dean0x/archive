import { createHash } from 'node:crypto';
import fs, {
  closeSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { err, ok } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeStore, createStore, openStore } from '../src/shell/db.js';
import type { StoreOptions } from '../src/shell/db.js';
import { createUserFile, createWorkFile, findOnPath, inspectExecutable, openFileIdentities, replaceUserFile } from '../src/shell/fsguard.js';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';

useHomeTrap();

const options: StoreOptions = { deadline: { remainingMs: () => 2_000 } };
const hostLists = process.platform === 'darwin' || process.platform === 'linux';
const DESCRIPTOR_DIR = process.platform === 'darwin' ? '/dev/fd' : '/proc/self/fd';

let root: string;
beforeEach(() => { root = mkdtempSync(join(homedir(), 'fsguard-')); });
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  rmSync(root, { recursive: true });
});

it.each(['companion file', 'link'])('only accepts the native program after another install: %s', layout => {
  const base = realpathSync(root);
  const installed = join(base, 'other-install');
  mkdirSync(installed);
  const native = join(base, 'claude.exe');
  writeFileSync(native, 'native fixture');
  const launcher = join(installed, 'claude.exe');
  if (layout === 'companion file') {
    writeFileSync(launcher, 'launcher fixture');
    writeFileSync(join(installed, 'claude.shim'), `path = "${native}"\n`);
  } else {
    writeFileSync(join(base, 'volta-shim.exe'), 'launcher fixture');
    symlinkSync(join(base, 'volta-shim.exe'), launcher, 'file');
  }

  expect.soft(findOnPath([installed], 'claude', true)).toEqual(ok(null));
  expect.soft(findOnPath([installed, base], 'claude', true)).toEqual(ok({ path: native, link: true }));
  expect(inspectExecutable(realpathSync(launcher), true)).toEqual(err('UNTRUSTED_FILE'));
});

it.each([false, true])('keeps the first published file when its writer completes it first: %s', finishesFirst => {
  const bytes = Buffer.from('complete');
  const file = join(root, 'record');
  const previous = `${file}.0123456789abcdef.tmp`;
  const next = `${file}.fedcba9876543210.tmp`;
  const original = unwrap(createUserFile(previous, bytes, 0o600, 'discard', 'no-sync'));
  fs.linkSync(previous, file);
  const made = unwrap(createUserFile(next, bytes, 0o600, 'discard', 'no-sync'));
  if (finishesFirst) {
    const status = lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: Parameters<typeof lstatSync>) => {
      const before = status(...args);
      if (args[0] === file && before?.nlink === 2n) fs.unlinkSync(previous);
      return before;
    }) as typeof lstatSync);
    syncBuiltinESMExports();
  }

  expect.soft(replaceUserFile(next, made, file, undefined, bytes)).toEqual(err('CONCURRENT_CHANGE'));
  expect(statSync(file, { bigint: true })).toMatchObject({ ino: original.ino, nlink: 1n });
});

function openScratch(): number {
  return openSync(join(root, 'scratch'), constants.O_RDWR | constants.O_CREAT, 0o600);
}

function closedDescriptor(): number {
  const fd = openScratch();
  closeSync(fd);
  return fd;
}

describe.runIf(hostLists)('openFileIdentities', () => {
  it('lists the open regular files of the process', () => {
    const fd = openScratch();
    try {
      const listed = openFileIdentities();
      expect(listed.ok && listed.value.has(fd)).toBe(true);
    } finally {
      closeSync(fd);
    }
  });

  it('skips a listed descriptor that is already closed', () => {
    expect(openFileIdentities(() => [String(closedDescriptor())])).toEqual(ok(new Map()));
  });

  it('fails closed when the listing throws', () => {
    const fault = (): never => { throw Object.assign(new Error('fixture'), { code: 'EIO' }); };
    expect(openFileIdentities(fault)).toEqual(err('IO_ERROR'));
  });

  it('fails closed on a name that is not a plain decimal number', () => {
    const closed = closedDescriptor();
    expect(openFileIdentities(() => ['0', 'x'])).toEqual(err('IO_ERROR'));
    // Number() reads each of these names as the closed descriptor, so only the name check refuses them.
    for (const name of [` ${closed}`, `${closed} `, `0x${closed.toString(16)}`, `${closed}.0`]) {
      expect(openFileIdentities(() => [name]), name).toEqual(err('IO_ERROR'));
    }
    expect(openFileIdentities(() => [String(closed)])).toEqual(ok(new Map()));
  });

  it('fails closed on a name of more than ten digits', () => {
    expect(openFileIdentities(() => ['99999999999'])).toEqual(err('IO_ERROR'));
  });

  it('accepts a listing of exactly 4,096 names and refuses 4,097', () => {
    const closed = String(closedDescriptor());
    expect(openFileIdentities(() => Array.from({ length: 4_096 }, () => closed))).toEqual(ok(new Map()));
    expect(openFileIdentities(() => Array.from({ length: 4_097 }, () => closed))).toEqual(err('IO_ERROR'));
  });

  it('refuses a name above the 32-bit limit before any status call', () => {
    const status = vi.spyOn(fs, 'fstatSync');
    syncBuiltinESMExports();
    expect(openFileIdentities(() => ['2147483648'])).toEqual(err('IO_ERROR'));
    expect(status).not.toHaveBeenCalled();
    expect(openFileIdentities(() => ['2147483647'])).toEqual(ok(new Map()));
  });

  it('fails closed on a status error other than a closed descriptor', () => {
    const fd = openScratch();
    const status = fs.fstatSync;
    vi.spyOn(fs, 'fstatSync').mockImplementation(((target: number, ...rest: never[]) => {
      if (target === fd) throw Object.assign(new Error('fixture status error'), { code: 'EIO' });
      return status(target, ...rest);
    }) as typeof fs.fstatSync);
    syncBuiltinESMExports();
    try {
      expect(openFileIdentities(() => [String(fd)])).toEqual(err('IO_ERROR'));
    } finally {
      closeSync(fd);
    }
  });
});

it('fails closed on an unsupported platform without listing anything', () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  const list = vi.fn(() => ['0']);
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect(openFileIdentities(list)).toEqual(err('IO_ERROR'));
  } finally {
    if (original !== undefined) Object.defineProperty(process, 'platform', original);
  }
  expect(list).not.toHaveBeenCalled();
});

function sha(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** The names, the bytes and the status of every file in the store folder. */
function folderState(dir: string): string {
  return JSON.stringify(readdirSync(dir).sort().map(name => {
    const stat = lstatSync(join(dir, name));
    return [name, sha(join(dir, name)), stat.size, stat.mtimeMs, stat.ino];
  }));
}

describe.runIf(hostLists)('a store connection and the descriptor scan', () => {
  it('keeps a failure to list the descriptor folder as IO_ERROR and changes no file', () => {
    const { project, curationDir } = createTestProject();
    const created = createStore(project, options);
    if (!created.ok) throw new Error(created.error.code);
    closeStore(created.value);
    const before = folderState(curationDir);

    const list = fs.readdirSync;
    const faulty = vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike, ...rest: never[]) => {
      if (target === DESCRIPTOR_DIR) throw Object.assign(new Error('fixture directory read error'), { code: 'EIO' });
      return list(target, ...rest);
    }) as typeof fs.readdirSync);
    syncBuiltinESMExports();
    try {
      expect(openStore(project, options)).toEqual(err('IO_ERROR'));
    } finally {
      faulty.mockRestore();
      syncBuiltinESMExports();
    }
    expect(folderState(curationDir)).toBe(before);
  });
});

// A directory read of /dev/fd fails with EBADF on some macOS versions, because it runs a status call on each entry.
// The scan must list names only, so neither a directory read nor a path status call may run on /dev/fd.
describe.runIf(process.platform === 'darwin')('the descriptor scan on macOS', () => {
  it('opens and creates a store without a directory read or a path status call on /dev/fd', () => {
    const existing = createTestProject();
    const made = createStore(existing.project, options);
    if (!made.ok) throw new Error(made.error.code);
    closeStore(made.value);
    const target = createTestProject();

    const refused = (what: string): Error => Object.assign(new Error(`fixture ${what} error`), { code: 'EBADF' });
    const underDescriptors = (path: unknown): boolean => typeof path === 'string' && path.startsWith('/dev/fd/');
    let directoryRead = false;
    const readSync = fs.Dir.prototype.readSync;
    vi.spyOn(fs.Dir.prototype, 'readSync').mockImplementation(function (this: fs.Dir) {
      if (this.path === '/dev/fd') {
        directoryRead = true;
        throw refused('directory read');
      }
      return readSync.call(this);
    });
    const read = fs.Dir.prototype.read as (this: fs.Dir, ...args: unknown[]) => unknown;
    vi.spyOn(fs.Dir.prototype, 'read').mockImplementation(function (this: fs.Dir, ...args: unknown[]) {
      if (this.path === '/dev/fd') {
        directoryRead = true;
        throw refused('directory read');
      }
      return read.apply(this, args);
    } as typeof fs.Dir.prototype.read);
    const lstat = fs.lstatSync;
    const stat = fs.statSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike, ...rest: never[]) => {
      if (underDescriptors(path)) throw refused('lstat');
      return lstat(path, ...rest);
    }) as typeof fs.lstatSync);
    vi.spyOn(fs, 'statSync').mockImplementation(((path: fs.PathLike, ...rest: never[]) => {
      if (underDescriptors(path)) throw refused('stat');
      return stat(path, ...rest);
    }) as typeof fs.statSync);
    syncBuiltinESMExports();
    try {
      const opened = openStore(existing.project, options);
      expect(opened.ok).toBe(true);
      if (opened.ok) closeStore(opened.value);
      const created = createStore(target.project, options);
      expect(created.ok).toBe(true);
      if (created.ok) closeStore(created.value);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    expect(directoryRead).toBe(false);
  });
});

describe('a file in a working folder', () => {
  const folder = (): string => realpathSync(mkdtempSync(join(homedir(), 'work-')));

  it('is new, private and inside the folder, and an existing one is not adopted', () => {
    const work = folder();

    expect(createWorkFile(work, 'form.json', Buffer.from('{}')).ok).toBe(true);

    expect(readFileSync(join(work, 'form.json'), 'utf8')).toBe('{}');
    expect(statSync(join(work, 'form.json')).mode & 0o777).toBe(0o600);
    expect(createWorkFile(work, 'form.json', Buffer.from('[]'))).toEqual(err('CONCURRENT_CHANGE'));
    expect(readFileSync(join(work, 'form.json'), 'utf8')).toBe('{}');
  });

  it.each(['..', '.', '', '../form.json', 'sub/form.json'])('refuses the name %j and writes nothing', name => {
    const work = folder();

    expect(createWorkFile(work, name, Buffer.from('{}'))).toEqual(err('UNTRUSTED_FILE'));
    expect(readdirSync(work)).toEqual([]);
  });
});
