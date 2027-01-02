import { realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { NAMES, err, ok, parseJson } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { readSourceHead } from '../fsx.js';
import { resolveProject } from '../project.js';

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// Most heads fit the first size. A first entry with a large prompt or an image needs the second one.
const HEAD_STEPS = [64 * 1024, 1024 * 1024] as const;
const LEAD_LINES = 16;

/**
 * The folder of the Claude Code transcripts: `$CLAUDE_CONFIG_DIR/projects`, else `$HOME/.claude/projects`.
 * No other variable changes it, and no option does (contract 9.1b). A test sets HOME to a temp folder.
 */
export function sourceRoot(env: NodeJS.ProcessEnv): Result<string> {
  const config = env[NAMES.claudeConfigDirEnv];
  const home = env['HOME'] || env['USERPROFILE'];
  const base = config !== undefined && config !== '' ? config : home === undefined || home === '' ? undefined : join(home, NAMES.claudeDir);
  if (base === undefined || !isAbsolute(base) || normalize(base) !== base || CONTROL.test(base)) return err('BAD_INPUT');
  try {
    // The config folder itself may be a link to a dotfiles folder. Entries inside it are checked one by one.
    const path = realpathSync(join(base, NAMES.claudeProjectsDir));
    return CONTROL.test(path) ? err('BAD_INPUT') : ok(path);
  } catch {
    return err('NOT_FOUND');
  }
}

/** Claude Code names the folder of a project by its path, with each character outside A-Z, a-z and 0-9 as a dash. */
export function encodeFolderName(path: string): string {
  return path.replace(/[^A-Za-z0-9]/gu, '-');
}

/** The `cwd` of the first complete line of a head that has one, and the number of complete lines it looked at. */
function cwdInHead(head: Buffer): { readonly cwd: string | undefined; readonly lines: number } {
  const end = head.lastIndexOf(0x0a);
  if (end < 0) return { cwd: undefined, lines: 0 };
  const lines = head.subarray(0, end).toString('utf8').split('\n', LEAD_LINES);
  for (const line of lines) {
    if (line.trim() === '') continue;
    const entry = parseJson(line);
    if (entry.ok && typeof entry.value === 'object' && entry.value !== null && 'cwd' in entry.value &&
        typeof entry.value.cwd === 'string') return { cwd: entry.value.cwd, lines: lines.length };
  }
  return { cwd: undefined, lines: lines.length };
}

/**
 * The `cwd` of the first entry of a source that has one, within the first lines. A transcript of a resumed session may
 * begin with entries that carry no `cwd`, so the read goes on for a bounded number of lines. A head that ends inside
 * a long entry is read again with the larger size, so a long first prompt does not hide the session.
 * `undefined` means that the file is still short: a later line can bring the `cwd`. A source whose lead has no `cwd`
 * never gets one, and that is `BAD_INPUT`.
 */
export function sourceCwd(path: string): Result<string | undefined> {
  for (const size of HEAD_STEPS) {
    const head = readSourceHead(path, size);
    if (!head.ok) return head;
    const found = cwdInHead(head.value);
    if (found.cwd !== undefined) return ok(found.cwd);
    if (found.lines >= LEAD_LINES) break;
    if (head.value.length < size) return ok(undefined);
  }
  return err('BAD_INPUT');
}

function rootOf(cwd: string): Result<string | undefined> {
  const location = resolveProject(cwd);
  if (location.ok) return ok(location.value.root);
  return location.error.code === 'GIT_FAILED' ? location : ok(undefined);
}

/**
 * Cache of `cwd` to project root for one run. A backfill meets the same folder in many files. A `GIT_FAILED` stays in
 * the cache too, so one run waits for a folder with a slow Git only once.
 */
export type RootCache = Map<string, Result<string | undefined>>;

/** `unknown` is a source with no `cwd` yet. */
export type SourceOwner = 'this-project' | 'other' | 'unknown';

/**
 * The owner of a source: this project if the first entry `cwd` resolves to its root (contract 2.1). When Git gives no
 * answer, the result is `GIT_FAILED`, never `other`.
 */
export function sourceOwner(p: ProjectRef, path: string, cache: RootCache = new Map()): Result<SourceOwner> {
  const cwd = sourceCwd(path);
  if (!cwd.ok) return cwd;
  return cwd.value === undefined ? ok('unknown') : folderOwner(p, cwd.value, cache);
}

function folderOwner(p: ProjectRef, cwd: string, cache: RootCache): Result<'this-project' | 'other'> {
  const known = cache.get(cwd) ?? rootOf(cwd);
  cache.set(cwd, known);
  return known.ok ? ok(known.value === p.root ? 'this-project' : 'other') : known;
}

/** `gone` is a folder that is not there and whose project is not known. */
export type SessionFolderOwner = 'this-project' | 'other' | 'gone';

const MAX_ANCESTORS = 256;

export const isWithin = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}${sep}`);

/** The nearest folder of a path that is there, by its real path, and the rest of the path below it. */
function nearestFolder(path: string): { readonly real: string; readonly rest: string } | undefined {
  let at = path;
  for (let depth = 0; depth < MAX_ANCESTORS; depth += 1) {
    try {
      const real = realpathSync(at);
      if (statSync(real).isDirectory()) return { real, rest: relative(at, path) };
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined;
    }
    if (at === dirname(at)) return undefined;
    at = dirname(at);
  }
  return undefined;
}

/**
 * The owner of the first folder of a session of another agent. `folders` are the work folders that Git named. No answer
 * of Git is `GIT_FAILED`.
 *
 * A missing folder belongs to the project only if the deepest work folder that holds it is gone too. With that work
 * folder still there, the missing folder can have been its own repository, so the answer is `gone`, or `other` if the
 * nearest folder that is there is in another project. A work folder that is gone leaves the decision to the nearest
 * folder that is there, if a work folder holds that one.
 */
export function sessionFolderOwner(
  p: ProjectRef, cwd: string, folders: readonly string[], cache: RootCache,
): Result<SessionFolderOwner> {
  if (!isAbsolute(cwd) || normalize(cwd) !== cwd || CONTROL.test(cwd)) return ok('other');
  const found = nearestFolder(cwd);
  if (found === undefined) return ok('gone');
  const { real, rest } = found;
  if (rest === '') return folderOwner(p, real, cache);
  const path = join(real, rest);
  const within = folders.filter(folder => isWithin(path, folder));
  const [deepest] = within.toSorted((a, b) => b.length - a.length);
  if (deepest === undefined) return ok('gone');
  if (isWithin(real, deepest)) {
    const owner = folderOwner(p, real, cache);
    return owner.ok && owner.value === 'this-project' ? ok('gone') : owner;
  }
  return within.some(folder => isWithin(real, folder)) ? folderOwner(p, real, cache) : ok('this-project');
}
