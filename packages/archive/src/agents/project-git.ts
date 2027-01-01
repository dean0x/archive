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
/**
 * The time for all questions of one call. After it, there is no answer. Crush and Aider ask one after the other. With
 * one last Git command of 10 s each, that is 2 × (15 s + 10 s) = 50 s, below the 60 s after which `worker.pid` is stale.
 * A question about a folder can run a second command and so take longer. That costs at most one extra worker, which the
 * lock makes safe.
 */
const MAX_ASKING_MS = 15_000;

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
export function gitQuestions(
  { p, roots = new Map() }: ProjectScope, folders: readonly string[], clock: () => number = () => performance.now(),
) {
  const start = roots.size;
  let silent = false;
  let places = 0;
  /** Set at the first question. */
  let ends: number | undefined;
  const answer = <T>(ask: () => Result<T>): T | undefined => {
    ends ??= clock() + MAX_ASKING_MS;
    if (silent || clock() >= ends) return undefined;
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
    tracked: (folder: string, name: string, ...more: readonly string[]): boolean | undefined =>
      answer(() => gitTracked(folder, name, ...more)),
  };
}

export type GitQuestions = ReturnType<typeof gitQuestions>;
