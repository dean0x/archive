import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { system } from './system.js';

/**
 * Who may read and change the store on Windows. The list of the store folder names only this user and the system. A
 * third entry says that the owner as such can only read the list. Each new file and folder in the store gets the same
 * list. The folders above the store must not give another account a right that moves or replaces them. All programs give
 * the ids of accounts, so no answer depends on the language of Windows.
 */

const TIMEOUT_MS = 10_000;
const SYSTEM = 'S-1-5-18';
const OWNER = 'S-1-3-4';
const USER_ID = /^S-1-(?:5-21|12-1)(?:-\d{1,10}){4}$/u;

const tool = (name: string): string => join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', name);
const run = (name: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): string => execFileSync(tool(name), args, {
  encoding: 'utf8', shell: false, windowsHide: true, timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env,
});

/** This user. `first` is true for the first administrator of this computer, which Windows writes as `LA`. */
export interface User { readonly id: string; readonly first: boolean }

let user: User | undefined;
export function currentUser(): User {
  if (user !== undefined) return user;
  const [, name = '', id = ''] = /^"([^"]+)","(S-1-[0-9-]+)"\s*$/u.exec(run('whoami.exe', ['/user', '/fo', 'csv', '/nh'])) ?? [];
  if (!USER_ID.test(id)) throw new Error('No user id');
  const local = name.toLowerCase().startsWith(`${hostname().slice(0, 15).toLowerCase()}\\`);
  user = { id, first: local && id.endsWith('-500') };
  return user;
}

interface Entry { readonly type: string; readonly flags: string; readonly rights: number; readonly account: string }
interface Access { readonly owner: string | undefined; readonly audit: boolean; readonly flags: string; readonly entries: readonly Entry[] }

const RIGHTS: Readonly<Record<string, number>> = {
  CC: 0x1, DC: 0x2, LC: 0x4, SW: 0x8, RP: 0x10, WP: 0x20, DT: 0x40, LO: 0x80, CR: 0x100, SD: 0x10000, RC: 0x20000, WD: 0x40000, WO: 0x80000,
  FA: 0x1f01ff, FR: 0x120089, FW: 0x120116, FX: 0x1200a0, GA: 0x1f01ff, GR: 0x120089, GW: 0x120116, GX: 0x1200a0,
};
const LIST = /^(?:O:(?<owner>S-1-[0-9-]+|[A-Z]{2}))?(?:G:(?:S-1-[0-9-]+|[A-Z]{2}))?D:(?<flags>[A-Z]*)(?<entries>(?:\([^()]*\))+)(?<audit>S:.*)?$/u;

function rightsOf(text: string): number | undefined {
  if (/^0x[0-9a-f]{1,8}$/iu.test(text)) return Number(text);
  const names = text.match(/../gu) ?? [];
  let bits = 0;
  for (const name of names) {
    const one = RIGHTS[name];
    if (one === undefined) return undefined;
    bits |= one;
  }
  return names.join('') === text && names.length > 0 ? bits : undefined;
}

/** The text form of Windows, read in full. Undefined for each form that this code does not know. */
export function parseAccess(text: string): Access | undefined {
  const found = LIST.exec(text)?.groups;
  if (found === undefined) return undefined;
  const entries: Entry[] = [];
  for (const [, entry = ''] of (found['entries'] ?? '').matchAll(/\(([^()]*)\)/gu)) {
    const [type = '', flags = '', rights = '', kind, inherited, account = '', ...more] = entry.split(';');
    const bits = rightsOf(rights);
    if (bits === undefined || kind !== '' || inherited !== '' || account === '' || more.length > 0) return undefined;
    entries.push({ type, flags, rights: bits, account });
  }
  return { owner: found['owner'], audit: found['audit'] !== undefined, flags: found['flags'] ?? '', entries };
}

const isUser = (account: string, { id, first }: User): boolean => account === id || (first && account === 'LA');

/** Exactly the three entries, each once, with these flags. */
function hasThree(access: Access, flags: string, me: User): boolean {
  const has = (rights: number, accepts: (account: string) => boolean): boolean => access.entries
    .filter(entry => entry.type === 'A' && entry.flags === flags && entry.rights === rights && accepts(entry.account)).length === 1;
  return !access.audit && access.entries.length === 3 && has(0x1f01ff, account => isUser(account, me)) &&
    has(0x1f01ff, account => account === 'SY' || account === SYSTEM) && has(0x20000, account => account === 'OW' || account === OWNER);
}

/** The list of the store folder: closed to the folder above, with exactly the three entries. */
export function isStoreAccess(text: string, me: User): boolean {
  const access = parseAccess(text);
  return access !== undefined && /^P(?:AI)?$/u.test(access.flags) && hasThree(access, 'OICI', me);
}

/** The list of a file or folder in the store: exactly the three entries, all from the store folder. */
export function isInnerAccess(text: string, folder: boolean, me: User): boolean {
  const access = parseAccess(text);
  return access?.flags === 'AI' && hasThree(access, folder ? 'OICIID' : 'ID', me);
}

const READS = 0x1200a9;
const ADDS = 0x6;
const INSTALLER = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464';
/** Where a folder is: it holds the store, it is further up, or it is the top of the drive, which nobody can move. */
export type Place = 'parent' | 'above' | 'drive';

/** True if the list, or a form that this code does not know, lets another account move or replace what the folder holds. */
export function othersCanChange(text: string, place: Place, me: User): boolean {
  const access = parseAccess(text);
  if (access === undefined) return true;
  const trusted = (account: string): boolean => isUser(account, me) || ['SY', SYSTEM, 'BA', 'S-1-5-32-544', 'LA', INSTALLER, 'OW', OWNER].includes(account);
  const allowed = place === 'parent' ? READS : place === 'above' ? READS | ADDS : 0x1301bf;
  return access.owner === undefined || !trusted(access.owner) || access.entries.some(({ type, flags, rights, account }) => {
    if (type === 'D' || /^(?:..)*?IO/u.test(flags) || trusted(account)) return false;
    return type !== 'A' || (rights & ~allowed) !== 0;
  });
}

/** The owner and the list of each folder, in one call. `|` is in no name of a folder. */
export function readFullAccess(folders: readonly string[]): readonly string[] {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'));
  const text = run('WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; foreach ($f in $env:ARCHIVE_FOLDERS.Split('|')) { (Get-Acl -LiteralPath $f).Sddl }"],
  { ...env, ARCHIVE_FOLDERS: folders.join('|') });
  const lines = text.trim().split(/\r?\n/u);
  if (lines.length !== folders.length) throw new Error('No answer for each folder');
  return lines;
}

/** The folders above a store, from the one that holds it up to the top of the drive. */
export function foldersAbove(store: string): readonly string[] {
  const all: string[] = [];
  for (let folder = dirname(store); all.length < 256; folder = dirname(folder)) {
    all.push(folder);
    if (dirname(folder) === folder) return all;
  }
  throw new Error('Too many folders');
}

export const placeOf = (folder: string, index: number): Place => dirname(folder) === folder ? 'drive' : index === 0 ? 'parent' : 'above';

/** The uppermost folder above the store that another account can change. A change there can close the folders in it. */
export function openFolder(store: string, me: User = currentUser()): string | undefined {
  const folders = foldersAbove(store);
  const lists = readFullAccess(folders);
  return folders.findLast((folder, index) => othersCanChange(lists[index] ?? '', placeOf(folder, index), me));
}

const closed = new Set<string>();

/**
 * Refuse a store below a folder that another account can change: it could put another store in this place. `init` also
 * asks for the owner of each folder, which needs a slower program. Each later run asks for the lists only.
 */
export function checkFoldersAbove(store: string, owners = false): Result<void> {
  if (!system.hasAccessList || closed.has(store)) return ok(undefined);
  try {
    const me = currentUser();
    const open = owners ? openFolder(store, me)
      : foldersAbove(store).find((folder, index) => othersCanChange(`O:SY${readAccess(folder)}`, placeOf(folder, index), me));
    if (open !== undefined) return err('SHARED_FOLDER');
  } catch {
    return err('SHARED_FOLDER');
  }
  closed.add(store);
  return ok(undefined);
}

/** Who can write below the home of the user can already run programs as this user, so the report of the tool goes there. */
function savedAccess(folder: string, args: readonly string[]): string {
  const temp = mkdtempSync(join(homedir(), '.archive-access-'));
  try {
    const file = join(temp, 'list');
    run('icacls.exe', [folder, '/save', file, ...args, '/q']);
    return readFileSync(file, 'utf16le');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** The report has the name on one line and the list on the next one. No name can start with `D:`. */
export const readAccess = (folder: string): string => savedAccess(folder, []).split(/\r?\n/u).find(line => line.startsWith('D:')) ?? '';

const ownEntries = (text: string): string => text.replace(/^D:[A-Z]*/u, 'D:').replaceAll(/;((?:OI|CI|NP|IO)*)ID;/gu, ';$1;');

/** True if a new file in this folder gets the same rights as the file that it would replace. */
export function newFileKeepsAccess(path: string): boolean {
  if (!system.hasAccessList) return true;
  const fresh = join(dirname(path), `.archive-${randomBytes(6).toString('hex')}`);
  writeFileSync(fresh, '', { flag: 'wx' });
  try {
    return ownEntries(readAccess(path)) === ownEntries(readAccess(fresh));
  } finally {
    unlinkSync(fresh);
  }
}

/** The names in a store whose list is not exactly the one that they get from the store. Each name comes with its list. */
export function wrongInside(store: string, me: User = currentUser()): readonly string[] {
  const lines = savedAccess(store, ['/t', '/l']).split(/\r?\n/u);
  const wrong: string[] = [];
  for (let at = 2; at + 1 < lines.length; at += 2) {
    const list = lines[at + 1] ?? '';
    if (!isInnerAccess(list, true, me) && !isInnerAccess(list, false, me)) wrong.push(lines[at] ?? '');
  }
  return wrong;
}

/** The store folder when its list was read. A change of the list changes this time too. */
const checked = new Map<string, string>();
const mark = (folder: string): string => {
  const { dev, ino, ctimeNs } = lstatSync(folder, { bigint: true });
  return `${dev} ${ino} ${ctimeNs}`;
};

/** Check the list. A process that checked it before reads it again only after a change of the folder. */
export function checkAccess(folder: string): Result<void> {
  if (!system.hasAccessList) return ok(undefined);
  try {
    const now = mark(folder);
    if (checked.get(folder) === now) return ok(undefined);
    if (!isStoreAccess(readAccess(folder), currentUser())) return err('UNTRUSTED_FILE');
    checked.set(folder, now);
    return ok(undefined);
  } catch {
    return err('UNTRUSTED_FILE');
  }
}

/** Give a new folder its list, then read the list back. */
export function setAccess(folder: string): Result<void> {
  if (!system.hasAccessList) return ok(undefined);
  try {
    // A new folder can hold entries of the folder above that do not count as inherited. The reset turns them into inherited ones.
    run('icacls.exe', [folder, '/reset', '/q']);
    run('icacls.exe', [folder, '/inheritance:r', '/grant:r', `*${SYSTEM}:(OI)(CI)F`, `*${currentUser().id}:(OI)(CI)F`, `*${OWNER}:(OI)(CI)(RC)`, '/q']);
  } catch {
    return err('UNTRUSTED_FILE');
  }
  return checkAccess(folder);
}
