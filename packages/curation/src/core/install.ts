import { NAMES, err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';

/** The install record: a sibling of the git anchor that names the one `claude` file that curation may launch. */
export const INSTALL_RECORD_NAME = `${NAMES.anchorPrefix}curation-install`;
/** The command that install looks for on the search path. */
export const CLAUDE_COMMAND = 'claude';
/** A search path with more entries than this is read only up to this many. */
export const MAX_PATH_DIRECTORIES = 64;

const MAX_PATH_BYTES = 4_096;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
const DECIMAL = /^(0|[1-9][0-9]{0,19})$/u;
const VERSION = /^[0-9]{1,4}(\.[0-9]{1,4}){1,3}$/u;
const RECORD_VERSION = 1;
const RECORD_KEYS = ['dev', 'ino', 'path', 'v'] as const;
const LAUNCHER_RECORD_KEYS = ['dev', 'ino', 'launcher', 'path', 'v'] as const;

/** The executable's physical path, device and inode, and the launcher path if it differs from the target. */
export interface InstallRecord {
  readonly path: string;
  readonly dev: string;
  readonly ino: string;
  readonly launcher?: string;
}

/** True for a physical absolute path: no empty, `.` or `..` part, no control character and a bounded length. */
export function isPhysicalPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length < 2 || path.length > MAX_PATH_BYTES) return false;
  if (!path.startsWith('/') || CONTROL.test(path)) return false;
  return path.slice(1).split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

export function encodeInstallRecord(record: InstallRecord): Uint8Array {
  const { path, dev, ino, launcher } = record;
  return new TextEncoder().encode(JSON.stringify({ v: RECORD_VERSION, path, dev, ino, launcher }));
}

/** Parse the exact keys, absolute paths in normal form and decimal identity text. */
export function parseInstallRecord(bytes: Uint8Array): Result<InstallRecord> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return err('UNTRUSTED_FILE');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return err('UNTRUSTED_FILE');
  const keys = Object.keys(value).sort();
  const hasLauncher = keys.includes('launcher');
  const expected = hasLauncher ? LAUNCHER_RECORD_KEYS : RECORD_KEYS;
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) return err('UNTRUSTED_FILE');
  const { v, path, dev, ino, launcher } = value as Record<(typeof LAUNCHER_RECORD_KEYS)[number], unknown>;
  if (v !== RECORD_VERSION || !isPhysicalPath(path)) return err('UNTRUSTED_FILE');
  if (typeof dev !== 'string' || !DECIMAL.test(dev) || typeof ino !== 'string' || !DECIMAL.test(ino)) return err('UNTRUSTED_FILE');
  if (!hasLauncher) return ok({ path, dev, ino });
  return isPhysicalPath(launcher) ? ok({ path, dev, ino, launcher }) : err('UNTRUSTED_FILE');
}

export function sameExecutable(a: InstallRecord, b: InstallRecord): boolean {
  return a.path === b.path && a.dev === b.dev && a.ino === b.ino;
}

/**
 * The folders of a search path value, in order. An empty or relative entry means the current folder in a shell, so
 * it is never searched. A repeated entry counts once. At most `MAX_PATH_DIRECTORIES` entries are read.
 */
export function pathDirectories(value: string | undefined): readonly string[] {
  if (value === undefined) return [];
  const seen = new Set<string>();
  for (const entry of value.split(':', MAX_PATH_DIRECTORIES)) {
    if (entry.startsWith('/') && entry.length <= MAX_PATH_BYTES && !CONTROL.test(entry)) seen.add(entry);
  }
  return [...seen];
}

/** True when `path` is `root` or lies below it. Both are physical absolute paths. */
export function isInside(root: string, path: string): boolean {
  const base = root.endsWith('/') ? root : `${root}/`;
  return path === root || path.startsWith(base);
}

/** The version number of `claude --version`: the first word of the first line, if it is digits and dots only. */
export function parseVersion(output: string): string | undefined {
  const word = output.split('\n', 1)[0]?.trim().split(/\s+/u, 1)[0];
  return word !== undefined && VERSION.test(word) ? word : undefined;
}

/** The oldest `claude` that curation launches: the lowest version on which the whole argument list was measured. */
export const MIN_CLAUDE_VERSION = '2.1.286';

/**
 * The oldest `claude` that curation asks for an answer in a fixed JSON form. An earlier version can report a success
 * with no answer, or lose the answer.
 */
export const MIN_FORM_VERSION = '2.1.354';

/** How a call gets its answer: `structured` in the fixed JSON form, `text` as the text of the model. */
export type AnswerForm = 'structured' | 'text';

export function answerFormOf(version: string): AnswerForm {
  return versionAtLeast(version, MIN_FORM_VERSION) ? 'structured' : 'text';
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
