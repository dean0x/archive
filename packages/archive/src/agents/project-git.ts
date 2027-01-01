import { realpathSync } from 'node:fs';
import type { Result } from '@internal/contract';
import { sessionFolderOwner } from '../capture/source-root.js';
import type { SessionFolderOwner } from '../capture/source-root.js';
import { gitTracked } from '../git.js';
import type { ProjectScope } from './form.js';

/** What the readers of the files or databases of each project ask Git about a place, with the limits of one call. */

/** The folders of entries, and the places, that one call asks Git about. Each question can take seconds. */
const MAX_ASKED_FOLDERS = 100;
const MAX_ASKED_PLACES = 100;

/** The real path, in the letters in which the file system holds each name, also for a path that is typed in other ones. */
export function realOf(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

/** The project folder and each known work folder, by its real path where it is there, each one time. */
export const realFolders = ({ p, folders }: ProjectScope): readonly string[] =>
  [...new Set([p.root, ...folders].map(folder => realOf(folder) ?? folder))];

/**
 * The questions to Git of one call, with their limits. After the first one with no answer, none is asked. `undefined`
 * is no answer.
 */
export function gitQuestions({ p, roots = new Map() }: ProjectScope, folders: readonly string[]) {
  const start = roots.size;
  let silent = false;
  let places = 0;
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
    /** The owner of the folder of a file or database that a reader can take. */
    placeOwner: (folder: string): SessionFolderOwner | undefined => {
      places += 1;
      return places > MAX_ASKED_PLACES ? undefined : owner(folder);
    },
    tracked: (folder: string, name: string): boolean | undefined => answer(() => gitTracked(folder, name)),
  };
}

export type GitQuestions = ReturnType<typeof gitQuestions>;
