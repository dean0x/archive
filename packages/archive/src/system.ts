import { constants, realpathSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { normalize } from 'node:path';

/** File rules for the host. */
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
  switch (platform) {
    case 'win32': return windows;
    case 'darwin': return { ...posix, openFilesFolder: '/dev/fd' };
    case 'linux': return { ...posix, openFilesFolder: '/proc/self/fd' };
    default: return posix;
  }
}

export const system = rulesFor(process.platform);
export type BusyRules = Pick<SystemRules, 'busyLimitMs'>;
export const HOOK_FILE_WAIT_MS = 30;

/** Retry a file operation if the host reports that the file is held. Return a failed check without a retry. */
export function whileBusy<T>(run: () => T, limitMs?: number, rules: BusyRules = system): T {
  const limit = Math.min(limitMs ?? rules.busyLimitMs, rules.busyLimitMs);
  if (!(limit >= 5)) return run();
  const end = performance.now() + limit;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  for (let tries = 0, pause = 5; tries < 19; tries += 1, pause = Math.min(pause * 2, 50)) {
    try {
      return run();
    } catch (cause) {
      const code = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
      if ((code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || performance.now() + pause > end) throw cause;
      Atomics.wait(signal, 0, 0, pause);
      if (performance.now() >= end) throw cause;
    }
  }
  return run();
}
