import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  MACHINE_FILE_MAX_BYTES, MACHINE_LIST_MAX, NAMES, err, ok, parseJson, parseMachineFile,
} from '@internal/contract';
import type { MachineEntry, MachineFile, MachineProject, ProjectRef, Result } from '@internal/contract';
import { atomicWrite, makePrivateDir, statPath } from '../fsx.js';
import { PROJECT_PATH, readProjectFile, storePath } from '../guards.js';
import { withFileLock } from '../lock.js';
import { isManagedOnDisk, recheckProject } from '../project.js';
import { INSTALL_LOCK_WAIT_MS } from './install-lock.js';
import { isListed, isRow, placeIn, readAt, readMachineFile, rowOf } from './machine-read.js';
import type { MachinePlace } from './machine-read.js';

export { isListed, readMachineFile };
export type { MachineRead } from './machine-read.js';

/**
 * The machine file `<home>/.archive-machine/machine.json`: the projects that a user-level server can serve, and the
 * entries that we wrote into the settings of other agents. `machine-read.ts` reads it, and only this module writes it.
 * A file that is linked, of another owner, open to others, too large or not in its exact form is never used, replaced,
 * repaired or removed. A change takes one lock and publishes a complete file. It does not ask Git: a home folder can be
 * a repository.
 */

export type EntryWrite = 'written' | 'unchanged';
/** `taken`: a listed project that is still there has this root, store or id. */
export type ProjectWrite = EntryWrite | 'taken' | 'managed';
export type EntryKey = Pick<MachineEntry, 'agent' | 'kind' | 'file'>;

const EMPTY: MachineFile = Object.freeze({ v: 1, projects: Object.freeze([]), entries: Object.freeze([]) });

/** The next content and the answer to the caller. The same content means that nothing is written. */
interface Edit<T> {
  readonly next: MachineFile;
  readonly outcome: T;
}

/** The content to change: an absent file is an empty one, and an unsafe file is refused. */
function contentAt(place: MachinePlace): Result<MachineFile> {
  const read = readAt(place);
  if (!read.ok) return read;
  if (read.value.state === 'unsafe') return err('UNTRUSTED_FILE');
  return ok(read.value.state === 'valid' ? read.value.file : EMPTY);
}

/** Write only a content that reads back as it was meant and that stays below the size limit. */
function publish(path: string, next: MachineFile): Result<void> {
  const text = `${JSON.stringify(next)}\n`;
  if (Buffer.byteLength(text) > MACHINE_FILE_MAX_BYTES) return err('INPUT_TOO_LARGE');
  const json = parseJson(text);
  const back = json.ok ? parseMachineFile(json.value) : json;
  return back.ok && isDeepStrictEqual(back.value, next) ? atomicWrite(path, text) : err('BAD_INPUT');
}

/** Run `fn` while no other process writes the machine file. The lock is not reentrant. */
function locked<T>({ folder }: MachinePlace, fn: () => Result<T>): Result<T> {
  const made = makePrivateDir(folder);
  return made.ok ? withFileLock(join(folder, NAMES.nonGitInstallLock), INSTALL_LOCK_WAIT_MS, fn) : made;
}

/** Read, change and write the file. Only for a caller that holds the lock. */
function applyHeld<T>(place: MachinePlace, edit: (file: MachineFile) => Result<Edit<T>>): Result<T> {
  const present = contentAt(place);
  if (!present.ok) return present;
  const planned = edit(present.value);
  if (!planned.ok) return planned;
  const { next, outcome } = planned.value;
  if (isDeepStrictEqual(next, present.value)) return ok(outcome);
  const written = publish(place.path, next);
  return written.ok ? ok(outcome) : written;
}

/**
 * Apply one change. A change of nothing makes no folder and no lock file. Else the file is read again under the lock,
 * so that the change of another process stays.
 */
function change<T>(home: string, edit: (file: MachineFile) => Result<Edit<T>>): Result<T> {
  const place = placeIn(home);
  if (!place.ok) return place;
  const first = contentAt(place.value);
  if (first.ok) {
    const planned = edit(first.value);
    if (!planned.ok) return planned;
    if (isDeepStrictEqual(planned.value.next, first.value)) return ok(planned.value.outcome);
  } else if (first.error.code !== 'CONCURRENT_CHANGE') {
    return first;
  }
  return locked(place.value, () => applyHeld(place.value, edit));
}

/** A listed project is gone when its root or its store is gone, or when its store has another id now. */
function isGone(listed: MachineProject): boolean {
  for (const path of [listed.root, listed.store]) {
    const stat = statPath(path);
    if (stat.ok && stat.value === undefined) return true;
  }
  const id = readProjectFile(storePath({ root: listed.root, storeDir: listed.store }, PROJECT_PATH));
  return id.ok && id.value !== listed.id;
}

function withProject(file: MachineFile, row: MachineProject): Result<Edit<ProjectWrite>> {
  // The row with this id and root is this project. Its store can be new.
  const own = (listed: MachineProject) => listed.id === row.id && listed.root === row.root;
  const others = file.projects.filter(listed => !own(listed) &&
    (listed.id === row.id || listed.root === row.root || listed.store === row.store));
  if (!others.every(isGone)) return ok({ next: file, outcome: 'taken' });
  if (others.length === 0 && file.projects.some(listed => isRow(listed, row))) {
    return ok({ next: file, outcome: 'unchanged' });
  }
  const kept = file.projects.filter(listed => !own(listed) && !others.includes(listed));
  if (kept.length >= MACHINE_LIST_MAX.projects) return err('INPUT_TOO_LARGE');
  return ok({ next: { ...file, projects: [...kept, row] }, outcome: 'written' });
}

/** Put a project on the list, with its root and store. A managed project never goes on it. */
export function listProject(p: ProjectRef, home: string = homedir()): Result<ProjectWrite> {
  const managed = isManagedOnDisk(p);
  if (!managed.ok) return managed;
  if (managed.value) return ok('managed');
  const active = recheckProject(p);
  if (!active.ok) return active;
  return change(home, file => withProject(file, rowOf(p)));
}

/** Is a project on the list that is still there? */
export function hasLivingProject(file: MachineFile): boolean {
  return !file.projects.every(isGone);
}

/**
 * Take the project of this root off the list, also when its store is gone. The rows of projects that are gone leave
 * the list with it, so `left` is the number of living projects that stay listed.
 */
export function unlistProject(
  p: Pick<ProjectRef, 'root'>, home: string = homedir(),
): Result<{ readonly removed: boolean; readonly left: number }> {
  return change(home, file => {
    const others = file.projects.filter(listed => listed.root !== p.root);
    const projects = others.filter(listed => !isGone(listed));
    const removed = others.length < file.projects.length;
    return ok({ next: { ...file, projects }, outcome: { removed, left: projects.length } });
  });
}

const sameKey = (entry: MachineEntry, key: EntryKey): boolean =>
  entry.agent === key.agent && entry.kind === key.kind && entry.file === key.file;

/** The change that puts one row in the file, in place of a row with the same key. */
const withEntry = (entry: MachineEntry) => (file: MachineFile): Result<Edit<EntryWrite>> => {
  const at = file.entries.findIndex(present => sameKey(present, entry));
  if (at < 0 && file.entries.length >= MACHINE_LIST_MAX.entries) return err('INPUT_TOO_LARGE');
  const entries = at < 0 ? [...file.entries, entry] : file.entries.with(at, entry);
  const next = { ...file, entries };
  return ok({ next, outcome: isDeepStrictEqual(next, file) ? 'unchanged' : 'written' });
};

/** Keep what we wrote for one agent, kind and file. A new value takes the place of the old one. */
export function setEntry(entry: MachineEntry, home: string = homedir()): Result<EntryWrite> {
  return change(home, withEntry(entry));
}

/**
 * Run `fn` while no other process writes the machine file, so that a change of another file and its row are one step.
 * `fn` writes its rows with `set` only, because the lock is not taken again.
 */
export function holdingMachineFile<T>(
  home: string, fn: (set: (entry: MachineEntry) => Result<EntryWrite>) => T,
): Result<T> {
  const place = placeIn(home);
  if (!place.ok) return place;
  return locked(place.value, () => ok(fn(entry => applyHeld(place.value, withEntry(entry)))));
}

export function removeEntry(key: EntryKey, home: string = homedir()): Result<EntryWrite> {
  return change<EntryWrite>(home, file => {
    const entries = file.entries.filter(present => !sameKey(present, key));
    const outcome = entries.length < file.entries.length ? 'written' : 'unchanged';
    return ok({ next: { ...file, entries }, outcome });
  });
}
