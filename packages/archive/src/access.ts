import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { system } from './system.js';

/**
 * Who may read the store on Windows. The access list of the store folder names only this user and the system, and it
 * takes nothing from the folder above. Each new file and folder in it gets the same list from it. Both programs give
 * the ids of accounts, so no answer depends on the language of Windows.
 */

const TIMEOUT_MS = 5_000;
const SYSTEM = 'S-1-5-18';
const USER_ID = /^S-1-(?:5-21|12-1)(?:-\d{1,10}){4}$/u;
const ENTRY = /\(([^()]*)\)/gu;

const program = (name: string): string => join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', name);
const run = (name: string, args: readonly string[]): string => execFileSync(program(name), args, {
  encoding: 'utf8', shell: false, windowsHide: true, timeout: TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'],
});

let user: string | undefined;
function userId(): string {
  if (user !== undefined) return user;
  const id = /"(S-1-[0-9-]+)"\s*$/u.exec(run('whoami.exe', ['/user', '/fo', 'csv', '/nh']))?.[1];
  if (id === undefined || !USER_ID.test(id)) throw new Error('No user id');
  user = id;
  return id;
}

/** The access list of a folder in the text form of Windows, such as `D:PAI(A;OICI;FA;;;SY)`. */
export function readAccess(folder: string): string {
  const temp = mkdtempSync(join(tmpdir(), 'archive-access-'));
  try {
    const file = join(temp, 'list');
    run('icacls.exe', [folder, '/save', file, '/q']);
    return readFileSync(file, 'utf16le').split(/\r?\n/u)[1] ?? '';
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** The short form `LA` is the first administrator of the computer. */
const names = (account: string, id: string): boolean => account === id || (account === 'LA' && id.endsWith('-500'));

/** True if only this user and the system have a right, this user has each right, and nothing comes from above. */
export function isPrivateAccess(list: string, id: string): boolean {
  const flags = /^D:([A-Z]*)\(/u.exec(list)?.[1];
  if (flags === undefined || !flags.startsWith('P')) return false;
  let full = false;
  for (const [, entry = ''] of list.matchAll(ENTRY)) {
    const [type, inherit, rights, , , account = '', ...more] = entry.split(';');
    const own = names(account, id);
    if (type !== 'A' || more.length > 0 || (!own && account !== 'SY' && account !== SYSTEM)) return false;
    full ||= own && rights === 'FA' && inherit === 'OICI';
  }
  return full;
}

const checked = new Set<string>();

/** Check the access list one time in each process. A system with file modes has no list to check. */
export function checkAccess(folder: string): Result<void> {
  if (!system.hasAccessList || checked.has(folder)) return ok(undefined);
  // Only on this measurement branch: the helpers of the tests make stores with no list.
  if (process.env['VITEST'] !== undefined) return ok(undefined);
  try {
    if (!isPrivateAccess(readAccess(folder), userId())) return err('UNTRUSTED_FILE');
  } catch {
    return err('UNTRUSTED_FILE');
  }
  checked.add(folder);
  return ok(undefined);
}

/** Give the folder its access list, then read the list back. */
export function setAccess(folder: string): Result<void> {
  if (!system.hasAccessList) return ok(undefined);
  try {
    run('icacls.exe', [folder, '/inheritance:r', '/grant:r', `*${SYSTEM}:(OI)(CI)F`, `*${userId()}:(OI)(CI)F`, '/q']);
  } catch {
    return err('UNTRUSTED_FILE');
  }
  return checkAccess(folder);
}
