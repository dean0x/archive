import { NAMES, err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { SYSTEMS } from './system.js';
import type { SystemName } from './system.js';

/** The install record: a sibling of the git anchor that names the one `claude` file that curation may launch. */
export const INSTALL_RECORD_NAME = `${NAMES.anchorPrefix}curation-install`;
/** A search path with more entries than this is read only up to this many. */
export const MAX_PATH_DIRECTORIES = 64;

const MAX_PATH_BYTES = 4_096;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
const DECIMAL = /^(0|[1-9][0-9]{0,19})$/u;
const VERSION = /^[0-9]{1,4}(\.[0-9]{1,4}){1,3}$/u;
/** The version of the form of each record file. */
export const RECORD_VERSION = 1;
const RECORD_KEYS = ['dev', 'ino', 'path', 'v'] as const;

/** The executable's physical path, device and inode, and the launcher path when the program can move or change. */
export interface InstallRecord {
  readonly path: string;
  readonly dev: string;
  readonly ino: string;
  readonly launcher?: string;
}

/** True for a physical absolute path: no empty, `.` or `..` part, no control character and a bounded length. */
export function isPhysicalPath(path: unknown, system: SystemName = 'posix'): path is string {
  if (typeof path !== 'string' || path.length < 2 || path.length > MAX_PATH_BYTES || CONTROL.test(path)) return false;
  if (system === 'windows') {
    return /^[A-Za-z]:\\/u.test(path) && path.slice(3).split('\\').every(part =>
      part !== '' && !/[<>:"/|?*]|[. ]$/u.test(part));
  }
  return path.startsWith('/') && path.slice(1).split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

const recordPath = (path: unknown): path is string => isPhysicalPath(path) || isPhysicalPath(path, 'windows');

export function encodeInstallRecord(record: InstallRecord): Uint8Array {
  const { path, dev, ino, launcher } = record;
  return new TextEncoder().encode(JSON.stringify({ v: RECORD_VERSION, path, dev, ino, launcher }));
}

/** The values of a record file: UTF-8 JSON of one plain object. */
export type RecordValues = Readonly<Record<string, unknown>>;

export function parseRecordValues(bytes: Uint8Array): Result<RecordValues> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return err('UNTRUSTED_FILE');
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? ok(value as RecordValues) : err('UNTRUSTED_FILE');
}

/** True when the record has each of the `expected` keys and no other key. */
export function hasExactKeys(values: RecordValues, expected: readonly string[]): boolean {
  const keys = Object.keys(values).sort();
  const wanted = expected.toSorted();
  return keys.length === wanted.length && keys.every((key, index) => key === wanted[index]);
}

/**
 * The executable that the values of a record name: absolute paths in normal form and decimal identity text. A record
 * with a launcher has its key, so its value is never `undefined`.
 */
export function recordedExecutable({ path, dev, ino, launcher }: RecordValues): InstallRecord | undefined {
  if (!recordPath(path)) return undefined;
  if (typeof dev !== 'string' || !DECIMAL.test(dev) || typeof ino !== 'string' || !DECIMAL.test(ino)) return undefined;
  if (launcher === undefined) return { path, dev, ino };
  return recordPath(launcher) ? { path, dev, ino, launcher } : undefined;
}

/** Parse the exact keys and the executable that they name. */
export function parseInstallRecord(bytes: Uint8Array): Result<InstallRecord> {
  const parsed = parseRecordValues(bytes);
  if (!parsed.ok) return parsed;
  const values = parsed.value;
  const keys = Object.hasOwn(values, 'launcher') ? [...RECORD_KEYS, 'launcher'] : RECORD_KEYS;
  if (!hasExactKeys(values, keys) || values['v'] !== RECORD_VERSION) return err('UNTRUSTED_FILE');
  const executable = recordedExecutable(values);
  return executable === undefined ? err('UNTRUSTED_FILE') : ok(executable);
}

export function sameExecutable(a: InstallRecord, b: InstallRecord): boolean {
  return a.path === b.path && a.dev === b.dev && a.ino === b.ino;
}

/** A Windows folder can have a final slash in the search path or the temp variable. Check the result before use. */
export const windowsDirectory = (value: string): string => value.replaceAll('/', '\\').replace(/\\$/u, '');

export type SearchUse = 'program' | 'child';

/** The Claude alias in WindowsApps starts the desktop app, not Claude Code. Keep it only on the child search path. */
export function windowsSearchDirectory(path: string, use: SearchUse): boolean {
  if (!isPhysicalPath(path, 'windows') || path.includes(';')) return false;
  return use === 'child' || !path.toLowerCase().endsWith('\\windowsapps');
}

/**
 * The folders of a search path value, in order. An empty or relative entry means the current folder in a shell, so
 * it is never searched. A repeated entry counts once. At most `MAX_PATH_DIRECTORIES` entries are read.
 */
export function pathDirectories(value: string | undefined, system: SystemName = 'posix', use: SearchUse = 'child'): readonly string[] {
  if (value === undefined) return [];
  const seen = new Set<string>();
  for (const entry of value.split(SYSTEMS[system].separator, MAX_PATH_DIRECTORIES)) {
    if (system === 'windows') {
      const unquoted = entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry;
      const path = windowsDirectory(unquoted);
      if (windowsSearchDirectory(path, use)) seen.add(path);
    } else if (entry.startsWith('/') && entry.length <= MAX_PATH_BYTES && !CONTROL.test(entry)) seen.add(entry);
  }
  return [...seen];
}

/** The version number of `claude --version`: the first word of the first line, if it is digits and dots only. */
export function parseVersion(output: string): string | undefined {
  const word = output.split('\n', 1)[0]?.trim().split(/\s+/u, 1)[0];
  return word !== undefined && VERSION.test(word) ? word : undefined;
}

/** The oldest `claude` that curation launches: the lowest version on which the whole argument list was measured. */
export const MIN_CLAUDE_VERSION = '2.1.286';

/** How a call gets its answer: `structured` in the fixed JSON form, `text` as the text of the model. */
export type AnswerForm = 'structured' | 'text';

export function answerFormOf(_version: string): AnswerForm {
  return 'text';
}

/**
 * True when `version` is `minimum` or newer. Both hold digits and dots, at most four groups, and a missing group
 * counts as zero. A text that is not a version number is never at least the minimum.
 */
export function versionAtLeast(version: string, minimum: string): boolean {
  const left = version.split('.', 4).map(Number);
  const right = minimum.split('.', 4).map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}
