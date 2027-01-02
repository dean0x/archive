import { constants, realpathSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { normalize } from 'node:path';

/** The rules that differ between the systems. This file is the one owner: no other file asks for the platform. */
export interface SystemRules {
  /** True if the file belongs to this user. Windows gives no owner: there the access list of the store is the proof. */
  readonly isOwn: (stat: BigIntStats) => boolean;
  /** True if the file has exactly this mode. Windows gives no mode. */
  readonly hasMode: (stat: BigIntStats, mode: number) => boolean;
  /** The mode bits that are set out of these. */
  readonly modeBits: (stat: BigIntStats, bits: number) => number;
  readonly noFollow: number;
  readonly folderOnly: number;
  /** The folder that lists the open files of this process. With none, the path of an open database is the proof. */
  readonly openFilesFolder: string | undefined;
  /** Windows flushes a file only through a handle that can write. */
  readonly flushAccess: 'read' | 'update';
  readonly flushesFolders: boolean;
  /** How long a replace or a delete is tried again while another program holds the file, in milliseconds. */
  readonly busyLimitMs: number;
  /** A folder can move while a file in it is open. */
  readonly movesOpenFolders: boolean;
  /** One text for each folder: links resolved, and on Windows also the letter case, short names and `subst` drives. */
  readonly realPath: (path: string) => string;
  /** A path from Git. */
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
  fromGit: path => normalize(path),
  workerVariables: ['USERPROFILE', 'TEMP', 'TMP'],
  hasAccessList: true,
};

export const system: SystemRules = process.platform === 'win32' ? windows : posix;
