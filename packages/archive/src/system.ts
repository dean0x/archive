import { constants, realpathSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { normalize } from 'node:path';

export interface SystemRules {
  readonly isOwn: (stat: Pick<BigIntStats, 'uid'>) => boolean;
  readonly hasMode: (stat: Pick<BigIntStats, 'mode'>, mode: number) => boolean;
  readonly modeBits: (stat: Pick<BigIntStats, 'mode'>, bits: number) => number;
  readonly noFollow: number;
  readonly folderOnly: number;
  readonly openFilesFolder: string | undefined;
  readonly flushAccess: 'read' | 'update';
  readonly flushesFolders: boolean;
  readonly busyLimitMs: number;
  readonly realPath: (path: string) => string;
  readonly fromGit: (path: string) => string;
  readonly foldersHaveMoreNames: boolean;
}

const posix: SystemRules = {
  isOwn: stat => stat.uid === BigInt(process.getuid?.() ?? -1),
  hasMode: (stat, mode) => (stat.mode & 0o7777n) === BigInt(mode),
  modeBits: (stat, bits) => Number(stat.mode & BigInt(bits)),
  noFollow: constants.O_NOFOLLOW | constants.O_NONBLOCK,
  folderOnly: constants.O_DIRECTORY | constants.O_NOFOLLOW,
  openFilesFolder: undefined,
  flushAccess: 'read',
  flushesFolders: true,
  busyLimitMs: 0,
  realPath: path => realpathSync(path),
  fromGit: path => path,
  foldersHaveMoreNames: false,
};

const windows: SystemRules = {
  isOwn: () => true,
  hasMode: () => true,
  modeBits: () => 0,
  noFollow: 0,
  folderOnly: 0,
  openFilesFolder: undefined,
  flushAccess: 'update',
  flushesFolders: false,
  busyLimitMs: 500,
  realPath: path => realpathSync.native(path),
  fromGit: path => realpathSync.native(normalize(path)),
  foldersHaveMoreNames: true,
};

export function rulesFor(platform: NodeJS.Platform): SystemRules {
  if (platform === 'win32') return windows;
  if (platform === 'darwin') return { ...posix, openFilesFolder: '/dev/fd' };
  if (platform === 'linux') return { ...posix, openFilesFolder: '/proc/self/fd' };
  return posix;
}

export const system = rulesFor(process.platform);
export type BusyRules = Pick<SystemRules, 'busyLimitMs'>;
export const HOOK_FILE_WAIT_MS = 30;

const MAX_BUSY_TRIES = 20;
const FIRST_WAIT_MS = 5;
const MAX_WAIT_MS = 50;

/** Retry only a held file. A failed check or a late wake ends the wait. */
export function whileBusy<T>(run: () => T, limitMs?: number, rules: BusyRules = system): T {
  const limit = Math.min(limitMs ?? rules.busyLimitMs, rules.busyLimitMs);
  if (!(limit > FIRST_WAIT_MS)) return run();
  const end = performance.now() + limit;
  const signal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  let pause = FIRST_WAIT_MS;
  let held: unknown;
  for (let attempt = 1; attempt <= MAX_BUSY_TRIES; attempt += 1) {
    try {
      return run();
    } catch (cause) {
      const code = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw cause;
      held = cause;
    }
    if (attempt === MAX_BUSY_TRIES || performance.now() + pause >= end) break;
    Atomics.wait(signal, 0, 0, pause);
    if (performance.now() >= end) break;
    pause = Math.min(pause * 2, MAX_WAIT_MS);
  }
  throw held;
}
