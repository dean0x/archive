import { isUtf8 } from 'node:buffer';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  MACHINE_FILE_MAX_BYTES, MACHINE_LIST_MAX, NAMES, err, ok, parseJson, parseMachineFile,
} from '@internal/contract';
import type { MachineEntry, MachineFile, MachineProject, ProjectRef, Result } from '@internal/contract';
import { atomicWrite, inspectPrivate, makePrivateDir, readPrivate, statPath } from '../fsx.js';
import type { PathStat } from '../fsx.js';
import { PROJECT_PATH, readProjectFile, storePath } from '../guards.js';
import { withFileLock } from '../lock.js';
import { isManagedOnDisk, recheckProject } from '../project.js';
import { INSTALL_LOCK_WAIT_MS } from './install-lock.js';

/**
 * The machine file `<home>/.archive-machine/machine.json`: the projects that a user-level server can serve, and the
 * entries that we wrote into the settings of other agents. Only this module reads and writes it. A file that is linked,
 * of another owner, open to others, too large or not in its exact form is never used, replaced, repaired or removed.
 * A change takes one lock and publishes a complete file. It does not ask Git: a home folder can be a repository.
 */

export type MachineRead =
  | { readonly state: 'absent' | 'unsafe' }
  | { readonly state: 'valid'; readonly file: MachineFile };

export type EntryWrite = 'written' | 'unchanged';
/** `taken`: a listed project that is still there has this root, store or id. */
export type ProjectWrite = EntryWrite | 'taken' | 'managed';
export type EntryKey = Pick<MachineEntry, 'agent' | 'kind' | 'file'>;

const EMPTY: MachineFile = Object.freeze({ v: 1, projects: Object.freeze([]), entries: Object.freeze([]) });

interface Place {
  readonly folder: string;
  readonly path: string;
}

/** The next content and the answer to the caller. The same content means that nothing is written. */
interface Edit<T> {
  readonly next: MachineFile;
  readonly outcome: T;
}

/** A home that is a link is resolved first, because the lock asks for a real folder. */
function placeIn(home: string): Result<Place> {
  if (typeof home !== 'string' || !isAbsolute(home)) return err('BAD_INPUT');
  let real: string;
  try {
    real = realpathSync(home);
  } catch {
    return err('BAD_INPUT');
  }
  const stat = statPath(real);
  if (!stat.ok || !stat.value?.isDirectory() || real === dirname(real)) return err('BAD_INPUT');
  const folder = join(real, NAMES.machineDir);
  return ok({ folder, path: join(folder, NAMES.machineFile) });
}

const UNSAFE: Result<MachineRead> = ok(Object.freeze({ state: 'unsafe' }));
const ABSENT: Result<MachineRead> = ok(Object.freeze({ state: 'absent' }));

function readAt({ folder, path }: Place, stat?: PathStat): Result<MachineRead> {
  for (const [target, kind] of [[folder, 'directory'], [path, 'file']] as const) {
    const found = inspectPrivate(target, kind, stat);
    if (!found.ok) return UNSAFE;
    if (found.value === undefined) return ABSENT;
  }
  const bytes = readPrivate(path, MACHINE_FILE_MAX_BYTES);
  if (!bytes.ok) {
    if (bytes.error.code === 'CONCURRENT_CHANGE') return bytes;
    return bytes.error.code === 'NOT_FOUND' ? ABSENT : UNSAFE;
  }
  if (!isUtf8(bytes.value)) return UNSAFE;
  const json = parseJson(bytes.value.toString('utf8'));
  const file = json.ok ? parseMachineFile(json.value) : json;
  return file.ok ? ok({ state: 'valid', file: file.value }) : UNSAFE;
}

/** The content to change: an absent file is an empty one, and an unsafe file is refused. */
function contentAt(place: Place): Result<MachineFile> {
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
  const { folder, path } = place.value;
  const made = makePrivateDir(folder);
  if (!made.ok) return made;
  return withFileLock(join(folder, NAMES.nonGitInstallLock), INSTALL_LOCK_WAIT_MS, () => {
    const present = contentAt(place.value);
    if (!present.ok) return present;
    const planned = edit(present.value);
    if (!planned.ok) return planned;
    const { next, outcome } = planned.value;
    if (isDeepStrictEqual(next, present.value)) return ok(outcome);
    const written = publish(path, next);
    return written.ok ? ok(outcome) : written;
  });
}

export function readMachineFile(home: string = homedir(), stat?: PathStat): Result<MachineRead> {
  const place = placeIn(home);
  return place.ok ? readAt(place.value, stat) : place;
}

const rowOf = (p: ProjectRef): MachineProject => ({ id: p.projectId, root: p.root, store: p.storeDir });

const isRow = (a: MachineProject, b: MachineProject): boolean =>
  a.id === b.id && a.root === b.root && a.store === b.store;

/** Is this project on the list, with the same id, root and store? */
export function isListed(file: MachineFile, p: ProjectRef): boolean {
  const row = rowOf(p);
  return file.projects.some(listed => isRow(listed, row));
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

/** Keep what we wrote for one agent, kind and file. A new value takes the place of the old one. */
export function setEntry(entry: MachineEntry, home: string = homedir()): Result<EntryWrite> {
  return change<EntryWrite>(home, file => {
    const at = file.entries.findIndex(present => sameKey(present, entry));
    if (at < 0 && file.entries.length >= MACHINE_LIST_MAX.entries) return err('INPUT_TOO_LARGE');
    const entries = at < 0 ? [...file.entries, entry] : file.entries.with(at, entry);
    const next = { ...file, entries };
    return ok({ next, outcome: isDeepStrictEqual(next, file) ? 'unchanged' : 'written' });
  });
}

export function removeEntry(key: EntryKey, home: string = homedir()): Result<EntryWrite> {
  return change<EntryWrite>(home, file => {
    const entries = file.entries.filter(present => !sameKey(present, key));
    const outcome = entries.length < file.entries.length ? 'written' : 'unchanged';
    return ok({ next: { ...file, entries }, outcome });
  });
}
