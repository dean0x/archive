import { realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, parseJson } from '@internal/contract';
import type { ErrorCode, Result } from '@internal/contract';
import { isWithin, sessionFolderOwner } from '../capture/source-root.js';
import type { SessionFolderOwner } from '../capture/source-root.js';
import { readUserFile, statPath } from '../fsx.js';
import { gitTracked } from '../git.js';
import type { ProjectPlaces, ProjectScope, Refusal } from './form.js';
import { isHomePath } from './table.js';
import { fieldsOf } from './tools.js';

/**
 * Which databases of Crush belong to one project. Each project has its own database, `<data folder>/crush.db`. The
 * project list of Crush, `projects.json`, names the data folder of each start folder, and a data folder `.crush` can
 * also stand in a work folder of the project with no entry. No setting and no script of a project is read. A database
 * is taken only if it is inside this project, if no entry of another project names it and if Git does not track it,
 * because no table of Crush says which project a session is of.
 */

const DATABASE = 'crush.db';
/** The data folder of a project with no setting. */
export const CRUSH_DATA_FOLDER = '.crush';
const MAX_LIST_BYTES = 4 * 1024 * 1024;
const MAX_LIST_ENTRIES = 10_000;
const MAX_PATH_CHARS = 4_096;
/** The folders of entries, and the databases, that one call asks Git about. Each question can take seconds. */
const MAX_ASKED_FOLDERS = 100;
const MAX_ASKED_DATABASES = 100;

interface Entry {
  /** The start folder, or undefined for one that is no path: it can be of another project. */
  readonly folder: string | undefined;
  readonly data: string;
}

/** The project that the start folder of an entry is in. */
type Side = 'here' | 'other' | 'no-answer';

const pathOf = (value: unknown): string | undefined =>
  (typeof value === 'string' && value.length <= MAX_PATH_CHARS && isHomePath(value) ? value : undefined);

/** The entries of the project list. A list that is not there has none. An entry with no usable data folder is left out. */
function listEntries(file: string): Result<readonly Entry[]> {
  const read = readUserFile(file, MAX_LIST_BYTES);
  if (!read.ok) return read;
  if (read.value === undefined) return ok([]);
  const json = parseJson(read.value.bytes.toString('utf8'));
  const projects: unknown = json.ok ? fieldsOf(json.value)?.['projects'] : undefined;
  if (!Array.isArray(projects)) return err('BAD_INPUT');
  if (projects.length > MAX_LIST_ENTRIES) return err('INPUT_TOO_LARGE');
  return ok(projects.flatMap((value: unknown) => {
    const data = pathOf(fieldsOf(value)?.['data_dir']);
    return data === undefined ? [] : [{ folder: pathOf(fieldsOf(value)?.['path']), data }];
  }));
}

function realOf(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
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

/**
 * The questions to Git of one call, with their limits. After the first one with no answer, none is asked. `undefined`
 * is no answer.
 */
function gitQuestions({ p, roots = new Map() }: ProjectScope, folders: readonly string[]) {
  const start = roots.size;
  let silent = false;
  let databases = 0;
  const answer = <T>(ask: () => Result<T>): T | undefined => {
    if (silent) return undefined;
    const given = ask();
    silent = !given.ok;
    return given.ok ? given.value : undefined;
  };
  const owner = (folder: string): SessionFolderOwner | undefined =>
    answer(() => sessionFolderOwner(p, folder, folders, roots));
  return {
    /** The owner of the start folder of an entry. A folder that Git was asked about before costs nothing. */
    entryOwner: (folder: string): SessionFolderOwner | undefined =>
      (roots.size - start >= MAX_ASKED_FOLDERS ? undefined : owner(folder)),
    databaseOwner: (folder: string): SessionFolderOwner | undefined => {
      databases += 1;
      return databases > MAX_ASKED_DATABASES ? undefined : owner(folder);
    },
    tracked: (folder: string, name: string): boolean | undefined => answer(() => gitTracked(folder, name)),
  };
}

type GitQuestions = ReturnType<typeof gitQuestions>;

/**
 * The project of a start folder. Git is asked only about a folder below a work folder of the project: each other one is
 * not of this project. A folder that is gone from a work folder counts as one of the project.
 */
function sideOf(git: GitQuestions, folders: readonly string[], folder: string | undefined): Side {
  if (folder === undefined) return 'other';
  const at = realOf(folder) ?? folder;
  if (!folders.some(work => isWithin(at, work))) return 'other';
  const owner = git.entryOwner(folder);
  if (owner === undefined) return 'no-answer';
  return owner === 'other' ? 'other' : 'here';
}

/** The databases of entries of no project or of another one, by the file that each one gives. */
function takenElsewhere(entries: readonly Entry[], sides: readonly Side[]): ReadonlyMap<string, Refusal> {
  const taken = new Map<string, Refusal>();
  for (const [at, { data }] of entries.entries()) {
    const side = sides[at];
    const file = side === 'here' ? undefined : identityOf(join(data, DATABASE));
    if (file === undefined || taken.get(file) === 'shared') continue;
    taken.set(file, side === 'other' ? 'shared' : 'no-answer');
  }
  return taken;
}

/** Whether Git tracks the database or its log. With no answer, the database is not read. */
function tracking(git: GitQuestions, folder: string): Refusal | undefined {
  for (const name of [DATABASE, `${DATABASE}-wal`]) {
    const tracked = git.tracked(folder, name);
    if (tracked === undefined) return 'no-answer';
    if (tracked) return 'tracked';
  }
  return undefined;
}

/** Why the database in `folder`, a real path, is not read, or undefined. */
function refusalOf(
  git: GitQuestions, folders: readonly string[], folder: string, taken: Refusal | undefined,
): Refusal | undefined {
  if (!folders.some(work => isWithin(folder, work))) return 'outside';
  // Another repository or project inside this one has its own root.
  const owner = git.databaseOwner(folder);
  if (owner === undefined) return 'no-answer';
  if (owner !== 'this-project') return 'outside';
  return taken ?? tracking(git, folder);
}

interface Judged {
  /** The file that the database is, so that one that two paths give counts one time. */
  readonly file: string;
  readonly path: string;
  readonly folder: string;
  readonly refusal: Refusal | undefined;
}

/** The database of one data folder, or undefined for a folder with none. */
function judge(
  git: GitQuestions, folders: readonly string[], data: string, taken: ReadonlyMap<string, Refusal>,
): Judged | undefined {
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
  return { file, path, folder, refusal: refusalOf(git, folders, folder, taken.get(file)) };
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
 * The databases of one project. `lists` holds the path of the project list. A list that can not be taken gives the
 * databases in the work folders only, and says so.
 */
export function crushPlaces(lists: readonly string[], scope: ProjectScope): Result<ProjectPlaces> {
  const listed = entriesOf(lists);
  const { entries } = listed;
  let { unread } = listed;
  const folders = [...new Set([scope.p.root, ...scope.folders].map(folder => realOf(folder) ?? folder))];
  const git = gitQuestions(scope, folders);
  const sides = entries.map(entry => sideOf(git, folders, entry.folder));
  if (sides.includes('no-answer')) unread ??= 'GIT_FAILED';
  // The work folders are first, so that no entry of the list uses up the questions before them.
  const candidates = new Set([
    ...folders.map(folder => join(folder, CRUSH_DATA_FOLDER)),
    ...entries.flatMap((entry, at) => (sides[at] === 'here' ? [entry.data] : [])),
  ]);
  const taken = takenElsewhere(entries, sides);
  const judged = new Map<string, Judged>();
  for (const data of candidates) {
    const made = judge(git, folders, data, taken);
    if (made !== undefined && !judged.has(made.file)) judged.set(made.file, made);
  }
  const all = [...judged.values()];
  if (all.some(one => one.refusal === 'no-answer')) unread ??= 'GIT_FAILED';
  return ok({
    places: all.flatMap(one => (one.refusal === undefined ? [one.path] : [])).toSorted(),
    refused: all.flatMap(one => (one.refusal === undefined ? [] : [{ folder: one.folder, reason: one.refusal }])),
    ...(unread === undefined ? {} : { unread }),
  });
}
