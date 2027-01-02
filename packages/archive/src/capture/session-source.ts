import { join } from 'node:path';
import { NAMES, err, ok, parseSessionId, parseSubagentFileName } from '@internal/contract';
import type { ProjectRef, Result, SessionId } from '@internal/contract';
import { listSourceDir, statPath } from '../fsx.js';
import type { SessionSource } from '../parser/session.js';
import { system } from '../system.js';
import type { SystemRules } from '../system.js';
import { sourceOwner } from './source-root.js';
import type { RootCache } from './source-root.js';

const MAX_SOURCE_FOLDERS = 10_000;
const MAX_SUBAGENT_NAMES = 10_000;
const MAX_SUBAGENT_SOURCES = 1_000;
/** A SessionStart item waits this long for the first `cwd` of its session. After that, the item is invalid. */
export const CWD_WAIT_MAX_MS = 24 * 60 * 60 * 1_000;

export interface LocatedSession {
  /** The folder of the main source, as a name under the source root. */
  readonly folder: string;
  readonly main: SessionSource;
  /** Every subagent file of the session that is a regular file, in name order. */
  readonly subagents: readonly SessionSource[];
}

interface LocateOptions {
  readonly requireAll?: boolean;
  readonly canRead?: (() => boolean) | undefined;
}

function isRegularFile(path: string): Result<boolean> {
  const stat = statPath(path);
  if (!stat.ok) return stat;
  if (stat.value === undefined) return ok(false);
  return stat.value.isFile() ? ok(true) : err('UNTRUSTED_FILE');
}

function subagentSources(folderPath: string, sessionId: SessionId, requireAll: boolean): Result<readonly SessionSource[]> {
  const dir = join(folderPath, sessionId, NAMES.subagentsDir);
  const names = listSourceDir(dir, MAX_SUBAGENT_NAMES);
  if (!names.ok) return names.error.code === 'NOT_FOUND' ? ok([]) : names;
  const sources: SessionSource[] = [];
  for (const name of names.value.toSorted()) {
    if (!parseSubagentFileName(name).ok) continue;
    const path = join(dir, name);
    const regular = isRegularFile(path);
    // A link or another type of entry is not a source. Nothing reads it.
    if (!regular.ok || !regular.value) continue;
    if (sources.length === MAX_SUBAGENT_SOURCES) return err('INPUT_TOO_LARGE');
    sources.push({ key: name, path });
    if (!requireAll && sources.length === MAX_SUBAGENT_SOURCES) break;
  }
  return ok(sources);
}

/**
 * Compute the sources of a session from its id alone (contract 9.1b), never from a queue item: the main source is
 * `<source root>/<folder>/<session_id>.jsonl` in one of the accepted folders, a regular file whose first entry `cwd`
 * resolves to this project. The subagent sources lie next to it. A session that no folder holds gives `NOT_FOUND`. If
 * no folder is known to hold it and Git gave no answer for one, the result is `GIT_FAILED`. If the only file of the
 * session has no `cwd` yet, the result is `no-cwd-yet`: Claude Code can still write it.
 */
function findInFolders(
  p: ProjectRef, root: string, folders: Iterable<string>, sessionId: SessionId, cache?: RootCache, options: LocateOptions = {},
): Result<LocatedSession | 'no-cwd-yet'> {
  const id = parseSessionId(sessionId);
  if (!id.ok) return id;
  let refusal: 'NOT_FOUND' | 'UNTRUSTED_FILE' | 'NOT_A_PROJECT' = 'NOT_FOUND';
  let gitFailed = false;
  let noCwdYet = false;
  for (const folder of folders) {
    const folderPath = join(root, folder);
    const path = join(folderPath, `${id.value}${NAMES.jsonlSuffix}`);
    const regular = isRegularFile(path);
    if (!regular.ok) {
      refusal = 'UNTRUSTED_FILE';
      continue;
    }
    if (!regular.value) continue;
    if (options.canRead?.() === false) return err('NOT_ACTIVE');
    const owned = sourceOwner(p, path, cache);
    if (!owned.ok) {
      gitFailed = gitFailed || owned.error.code === 'GIT_FAILED';
      refusal = owned.error.code === 'UNTRUSTED_FILE' ? 'UNTRUSTED_FILE' : 'NOT_A_PROJECT';
      continue;
    }
    if (owned.value === 'unknown') {
      noCwdYet = true;
      continue;
    }
    if (owned.value === 'other') {
      refusal = 'NOT_A_PROJECT';
      continue;
    }
    const subagents = subagentSources(folderPath, id.value, options.requireAll === true);
    if (!subagents.ok) return subagents;
    return ok({ folder, main: { key: 'main', path }, subagents: subagents.value });
  }
  if (gitFailed) return err('GIT_FAILED');
  return noCwdYet && refusal === 'NOT_FOUND' ? ok('no-cwd-yet') : err(refusal);
}

/** Check each extra folder just before use. Stop at the first match. */
function* otherFolders(root: string, names: readonly string[], known: ReadonlySet<string>): Iterable<string> {
  for (const folder of names) {
    if (known.has(folder)) continue;
    const stat = statPath(join(root, folder));
    if (stat.ok && stat.value?.isDirectory()) yield folder;
  }
}

/** A session can use another name for the same folder. The source still needs a `cwd` in this project. */
export function findSession(
  p: ProjectRef, root: string, folders: readonly string[], sessionId: SessionId, cache?: RootCache, options?: LocateOptions,
  rules: Pick<SystemRules, 'foldersHaveMoreNames'> = system,
): Result<LocatedSession | 'no-cwd-yet'> {
  const found = findInFolders(p, root, folders, sessionId, cache, options);
  if (!rules.foldersHaveMoreNames || found.ok || found.error.code !== 'NOT_FOUND') return found;
  const names = listSourceDir(root, MAX_SOURCE_FOLDERS);
  if (!names.ok) return names;
  return findInFolders(p, root, otherFolders(root, names.value, new Set(folders)), sessionId, cache, options);
}

/** `findSession` for a caller that needs the sources now: a session with no `cwd` yet is `NOT_A_PROJECT`. */
export function locateSession(...args: Parameters<typeof findSession>): Result<LocatedSession> {
  const found = findSession(...args);
  if (!found.ok) return found;
  return found.value === 'no-cwd-yet' ? err('NOT_A_PROJECT') : ok(found.value);
}
