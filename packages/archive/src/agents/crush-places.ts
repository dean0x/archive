import { statSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, parseJson } from '@internal/contract';
import type { ErrorCode, ProjectRef, Result } from '@internal/contract';
import { isWithin } from '../capture/source-root.js';
import { readUserFile, statPath } from '../fsx.js';
import { readState } from '../store/state.js';
import { readMarks } from './cache-read.js';
import type { SharedDatabase } from './cache-read.js';
import type { ProjectPlaces, ProjectScope, Refusal } from './form.js';
import { cacheDigest } from './identity.js';
import { gitQuestions, realFolders, realOf } from './project-git.js';
import type { GitQuestions } from './project-git.js';
import { isHomePath } from './table.js';
import { fieldsOf } from './tools.js';

/**
 * Which databases of Crush belong to one project. Each project has its own database, `<data folder>/crush.db`. The
 * project list of Crush, `projects.json`, names the data folder of each start folder. A data folder `.crush` in a work
 * folder of the project is looked at also with no entry, so that the person hears of it. No setting and no script of a
 * project is read. A database is taken only if it is inside this project, if an entry of this project names it, if no
 * entry of another project names it and if Git does not track it, because no table of Crush says which project a
 * session is of.
 */

const DATABASE = 'crush.db';
/** The data folder of a project with no setting. */
export const CRUSH_DATA_FOLDER = '.crush';
const MAX_LIST_BYTES = 4 * 1024 * 1024;
const MAX_LIST_ENTRIES = 10_000;
const MAX_PATH_CHARS = 4_096;

interface Entry {
  /** The start folder, or undefined for one that is no path: it can be of another project. */
  readonly folder: string | undefined;
  readonly data: string;
}

/** The project that the start folder of an entry is in. `absent` is an entry of this place with no database. */
type Side = 'here' | 'other' | 'no-answer' | 'absent';

const pathOf = (value: unknown): string | undefined =>
  (typeof value === 'string' && value.length <= MAX_PATH_CHARS && isHomePath(value) ? value : undefined);

/**
 * The entries of the project list. A list that is not there has none. With an entry whose data folder is no path in
 * normal form, the list is not used: that folder can be one of this project.
 */
function listEntries(file: string): Result<readonly Entry[]> {
  const read = readUserFile(file, MAX_LIST_BYTES);
  if (!read.ok) return read;
  if (read.value === undefined) return ok([]);
  const json = parseJson(read.value.bytes.toString('utf8'));
  const projects: unknown = json.ok ? fieldsOf(json.value)?.['projects'] : undefined;
  if (!Array.isArray(projects)) return err('BAD_INPUT');
  if (projects.length > MAX_LIST_ENTRIES) return err('INPUT_TOO_LARGE');
  const entries = projects.map((value: unknown) =>
    ({ folder: pathOf(fieldsOf(value)?.['path']), data: pathOf(fieldsOf(value)?.['data_dir']) }));
  return entries.every((entry): entry is Entry => entry.data !== undefined) ? ok(entries) : err('BAD_INPUT');
}

/** The file that a path gives, through each link, or undefined for none. */
function identityOf(path: string): string | undefined {
  try {
    const { dev, ino } = statSync(path, { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    return undefined;
  }
}

/** False only for a data folder that has no database for certain. */
function mayHold(data: string): boolean {
  const found = statPath(join(data, DATABASE));
  return !found.ok || found.value !== undefined;
}

/**
 * The project of a start folder. Git is asked only about a folder below a work folder of the project: each other one is
 * not of this project. A folder that is gone from a work folder counts as one of the project.
 */
function sideOf(git: GitQuestions, folders: readonly string[], { folder, data }: Entry): Side {
  if (folder === undefined) return 'other';
  const at = realOf(folder) ?? folder;
  if (!folders.some(work => isWithin(at, work))) return 'other';
  // With no database, the entry adds none, so Git is not asked about it.
  if (!mayHold(data)) return 'absent';
  const owner = git.entryOwner(folder);
  if (owner === undefined) return 'no-answer';
  return owner === 'other' ? 'other' : 'here';
}

/** The databases of entries of no project or of another one, by the file that each one gives. */
function takenElsewhere(entries: readonly Entry[], sides: readonly Side[]): ReadonlyMap<string, Refusal> {
  const taken = new Map<string, Refusal>();
  for (const [at, { data }] of entries.entries()) {
    const side = sides[at];
    const file = side === 'here' || side === 'absent' ? undefined : identityOf(join(data, DATABASE));
    if (file === undefined || taken.get(file) === 'shared') continue;
    taken.set(file, side === 'other' ? 'shared' : 'no-answer');
  }
  return taken;
}

/** Whether Git tracks the database or its log. With no answer, the database is not read. */
function tracking(git: GitQuestions, folder: string): Refusal | undefined {
  const tracked = git.tracked(folder, DATABASE, `${DATABASE}-wal`);
  if (tracked === undefined) return 'no-answer';
  return tracked ? 'tracked' : undefined;
}

/** What the project list says about the databases, each one named by the file that it is. */
interface ListFacts {
  /** False for a list that can not be taken. No database is read then. */
  readonly usable: boolean;
  /** Those that an entry of this project names. */
  readonly named: ReadonlySet<string | undefined>;
  readonly taken: ReadonlyMap<string, Refusal>;
}

function listFacts(entries: readonly Entry[], sides: readonly Side[], usable: boolean): ListFacts {
  const named = entries.flatMap(({ data }, at) => (sides[at] === 'here' ? [identityOf(join(data, DATABASE))] : []));
  return { usable, named: new Set(named), taken: takenElsewhere(entries, sides) };
}

/** Why the database `file` in `folder`, a real path, is not read, or undefined. */
function refusalOf(
  git: GitQuestions, folders: readonly string[], folder: string, file: string, list: ListFacts,
): Refusal | undefined {
  if (!folders.some(work => isWithin(folder, work))) return 'outside';
  // Another repository or project inside this one has its own root.
  const owner = git.placeOwner(folder);
  if (owner === undefined) return 'no-answer';
  if (owner !== 'this-project') return 'outside';
  if (!list.usable) return 'no-list';
  return list.taken.get(file) ?? tracking(git, folder) ?? (list.named.has(file) ? undefined : 'unlisted');
}

interface Judged {
  /** The file that the database is, so that one that two paths give counts one time. */
  readonly file: string;
  readonly path: string;
  readonly folder: string;
  readonly refusal: Refusal | undefined;
  /** Set if only the sessions that start after this second since 1970 are read. */
  readonly since?: number;
}

/**
 * The marks keep keyed digests of the path and file. Either digest identifies a shared database.
 * When only this project uses the database, it gets a time if every list entry has an answer.
 * Only sessions that start after that time can enter the archive. Use by another project clears the time.
 */
function barred(p: ProjectRef, judged: readonly Judged[], now: number | undefined): Result<{
  readonly all: readonly Judged[]; readonly shared: readonly SharedDatabase[];
}> {
  const wouldRead = (one: Judged): boolean => one.refusal === undefined || one.refusal === 'unlisted';
  // With no database to take and none that is shared now, no file of the store is needed.
  if (!judged.some(one => wouldRead(one) || one.refusal === 'shared')) return ok({ all: judged, shared: [] });
  const marks = readMarks(p);
  if (!marks.ok) return ok({
    all: judged.map(one => wouldRead(one) || one.refusal === 'shared' ? { ...one, refusal: 'no-marks' } : one),
    shared: [],
  });
  const kept = marks.value.shared;
  const state = readState(p);
  // A scan needs the state too. So without one, only `doctor` comes here, and with nothing kept it needs no key.
  if (!state.ok) return state.error.code === 'NOT_FOUND' && kept.length === 0 ? ok({ all: judged, shared: [] }) : state;
  const key = Buffer.from(state.value.hmac_key, 'hex');
  const shared: SharedDatabase[] = [];
  const all = judged.map((one): Judged => {
    const at = { path: cacheDigest(key, ['shared path', one.path]), file: cacheDigest(key, ['shared file', one.file]) };
    const fits = kept.filter(old => old.path === at.path || old.file === at.file);
    if (one.refusal !== 'shared' && !(wouldRead(one) && fits.length > 0)) return one;
    const times = fits.flatMap(old => old.since ?? []);
    const last = one.refusal !== 'shared' && times.length === fits.length ? Math.max(...times) : undefined;
    const since = last ?? (one.refusal === undefined ? now : undefined);
    // Each record that fits gets the same time, as one with no time would hold the database back.
    const known = fits.some(old => old.path === at.path && old.file === at.file);
    shared.push(...[...fits.filter(old => old.since !== since), ...(known ? [] : [at])].map(({ path, file }) =>
      ({ path, file, ...(since === undefined ? {} : { since }) })));
    return last === undefined ? { ...one, refusal: one.refusal ?? 'shared-before' } : { ...one, since: last };
  });
  return ok({ all, shared });
}

/** The database of one data folder, or undefined for a folder with none. */
function judge(git: GitQuestions, folders: readonly string[], data: string, list: ListFacts): Judged | undefined {
  const named = join(data, DATABASE);
  const found = statPath(named);
  if (found.ok && found.value === undefined) return undefined;
  const folder = realOf(data);
  if (!found.ok || found.value === undefined || folder === undefined) {
    return { file: named, path: named, folder: data, refusal: 'no-answer' };
  }
  const path = join(folder, DATABASE);
  if (!found.value.isFile()) return { file: path, path, folder, refusal: 'linked' };
  const file = `${found.value.dev}:${found.value.ino}`;
  return { file, path, folder, refusal: refusalOf(git, folders, folder, file, list) };
}

/** The entries of each list, and the code of the last list that could not be taken. */
function entriesOf(lists: readonly string[]): { readonly entries: readonly Entry[]; readonly unread?: ErrorCode } {
  let entries: readonly Entry[] = [];
  let unread: ErrorCode | undefined;
  for (const file of lists) {
    const listed = listEntries(file);
    if (listed.ok) entries = [...entries, ...listed.value];
    else unread = listed.error.code;
  }
  return { entries, ...(unread === undefined ? {} : { unread }) };
}

/**
 * The files to look at for new work of one project: the project lists, and the database and its log of each data folder
 * that can be one of the project. Git is asked nothing and no database is opened, so this can hold more than the reader
 * takes: a change of such a file only wakes the reader.
 */
export function crushWatched(lists: readonly string[], folders: readonly string[]): readonly string[] {
  const near = (path: string | undefined): boolean =>
    path !== undefined && folders.some(work => isWithin(path, work));
  const data = new Set([
    ...folders.map(folder => join(folder, CRUSH_DATA_FOLDER)),
    ...entriesOf(lists).entries.flatMap(entry => (near(entry.folder) || near(entry.data) ? [entry.data] : [])),
  ]);
  return [...lists, ...[...data].flatMap(folder => [join(folder, DATABASE), join(folder, `${DATABASE}-wal`)])];
}

/**
 * The databases of one project. `lists` holds the path of the project list. A list that can not be taken gives no
 * database, and says so.
 */
export function crushPlaces(lists: readonly string[], scope: ProjectScope): Result<ProjectPlaces> {
  const listed = entriesOf(lists);
  const { entries } = listed;
  let { unread } = listed;
  const folders = realFolders(scope);
  const git = gitQuestions(scope, folders);
  const sides = entries.map(entry => sideOf(git, folders, entry));
  if (sides.includes('no-answer')) unread ??= 'GIT_FAILED';
  // Judge this project's places first. Then check other entries for a data folder in this project.
  const own = new Set([
    ...folders.map(folder => join(folder, CRUSH_DATA_FOLDER)),
    ...entries.flatMap((entry, at) => (sides[at] === 'here' ? [entry.data] : [])),
  ]);
  const candidates = [...new Set([
    ...own,
    ...entries.flatMap(({ data }, at) => {
      if (sides[at] !== 'other') return [];
      const real = realOf(data) ?? data;
      return folders.some(folder => isWithin(real, folder)) ? [data] : [];
    }),
  ])].filter(mayHold);
  // With no database to judge, no database of another project is looked at.
  const facts = listFacts(candidates.length === 0 ? [] : entries, sides, listed.unread === undefined);
  const judged = new Map<string, Judged>();
  for (const data of candidates) {
    const made = judge(git, folders, data, facts);
    if (made === undefined || (made.refusal === 'outside' && !own.has(data))) continue;
    if (!judged.has(made.file)) judged.set(made.file, made);
  }
  const { now = Date.now } = scope;
  const checked = barred(scope.p, [...judged.values()], unread === undefined ? Math.floor(now() / 1000) : undefined);
  if (!checked.ok) return checked;
  const { all, shared } = checked.value;
  if (all.some(one => one.refusal === 'no-answer')) unread ??= 'GIT_FAILED';
  const since = all.flatMap(one =>
    (one.refusal === undefined && one.since !== undefined ? [[one.path, one.since] as const] : []));
  return ok({
    places: all.flatMap(one => (one.refusal === undefined ? [one.path] : [])).toSorted(),
    refused: all.flatMap(one => (one.refusal === undefined ? [] : [{ folder: one.folder, reason: one.refusal }])),
    ...(unread === undefined ? {} : { unread }),
    ...(since.length === 0 ? {} : { since: new Map(since) }),
    ...(shared.length === 0 ? {} : { shared }),
  });
}
