import { constants, realpathSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { normalize } from 'node:path';

/** The rules that differ between the systems. This file is the one owner: no other file asks for the platform. */
export interface SystemRules {
  /** True if the file belongs to this user. Windows gives no owner: there the access list of the store is the proof. */
  readonly isOwn: (stat: Pick<BigIntStats, 'uid'>) => boolean;
  /** True if the file has exactly this mode. Windows gives no mode. */
  readonly hasMode: (stat: Pick<BigIntStats, 'mode'>, mode: number) => boolean;
  /** The mode bits that are set out of these. */
  readonly modeBits: (stat: Pick<BigIntStats, 'mode'>, bits: number) => number;
  readonly noFollow: number;
  readonly folderOnly: number;
  /** The folder that lists the open files of this process. */
  readonly openFilesFolder: string | undefined;
  /** Windows flushes a file only through a handle that can write. */
  readonly flushAccess: 'read' | 'update';
  readonly flushesFolders: boolean;
  /** How long a replace or a delete is tried again while another program holds the file, in milliseconds. */
  readonly busyLimitMs: number;
  /** An open file, and a folder that holds one, can move. If not, the path of an open database is the proof of its file. */
  readonly movesOpenFolders: boolean;
  /** One text for each folder: links resolved, and on Windows also the letter case, short names and `subst` drives. */
  readonly realPath: (path: string) => string;
  /** A path from Git, in the form of `realPath`. Git can give a stored text, and on Windows it uses `/`. Throws for an absent path. */
  readonly fromGit: (path: string) => string;
  /** The variables that a worker needs in addition. */
  readonly workerVariables: readonly string[];
  readonly hasAccessList: boolean;
}

const posix: SystemRules = {
  isOwn: stat => stat.uid === BigInt(process.getuid?.() ?? -1),
  hasMode: (stat, mode) => (stat.mode & 0o7777n) === BigInt(mode),
  modeBits: (stat, bits) => Number(stat.mode & BigInt(bits)),
  noFollow: constants.O_NOFOLLOW | constants.O_NONBLOCK,
  folderOnly: constants.O_DIRECTORY | constants.O_NOFOLLOW,
  openFilesFolder: process.platform === 'darwin' ? '/dev/fd' : process.platform === 'linux' ? '/proc/self/fd' : undefined,
  flushAccess: 'read',
  flushesFolders: true,
  busyLimitMs: 0,
  movesOpenFolders: true,
  realPath: path => realpathSync(path),
  fromGit: path => path,
  workerVariables: [],
  hasAccessList: false,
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
  movesOpenFolders: false,
  realPath: path => realpathSync.native(path),
  fromGit: path => realpathSync.native(normalize(path)),
  workerVariables: ['USERPROFILE', 'TEMP', 'TMP'],
  hasAccessList: true,
};

export const system: SystemRules = process.platform === 'win32' ? windows : posix;

const LAST_PAUSE_MS = 50;

/** Do a replace or a delete. While another program holds the file, try again for a short time. The last failure stays. */
export function whileBusy<T>(run: () => T, limitMs: number = system.busyLimitMs): T {
  const end = performance.now() + limitMs;
  for (let wait = 5; ; wait = Math.min(wait * 2, LAST_PAUSE_MS)) {
    try {
      return run();
    } catch (cause) {
      const code = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
      if ((code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || performance.now() + wait > end) throw cause;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}
