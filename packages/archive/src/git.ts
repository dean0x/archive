import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { NAMES, err, ok, parseCommitSha } from '@internal/contract';
import type { Result } from '@internal/contract';
import { readUserFile, statPath } from './fsx.js';
import { system } from './system.js';
import type { SystemRules } from './system.js';

/** The wait of a command or a worker. A slow start of Git must not look like a folder without a project. */
const GIT_TIMEOUT_MS = 10_000;
/** The wait of a hook, which runs inside a session. */
const HOOK_GIT_TIMEOUT_MS = 1_000;
/**
 * The wait of a hook at the start of a session, for all its Git calls together. The first start of Git after the start
 * of a computer can be slow. With the limits of the input and of the handlers it stays below the time of a hook entry.
 */
const START_GIT_TIMEOUT_MS = 3_000;
const MAX_OUTPUT = 1024 * 1024;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const NO_REPO = Buffer.from(`fatal: not a git repository (or any of the parent directories): ${NAMES.gitDir}\n`);

type GitExit = { readonly status: 0 | 1 | 128; readonly stdout: Buffer; readonly stderr: Buffer };

/** How a hook calls Git: its direct program, if one is known, and its shorter wait. */
export interface GitCall {
  readonly directGit?: string | undefined;
  readonly timeoutMs?: number;
  /** The time of `performance.now()` at which the calls that share this value must all have ended. */
  readonly endsAt?: number;
}

/** The limits of a hook of this event. */
export function hookGitCall(event: string | undefined, directGit: string | undefined): GitCall {
  return event === 'SessionStart'
    ? { directGit, timeoutMs: START_GIT_TIMEOUT_MS, endsAt: performance.now() + START_GIT_TIMEOUT_MS }
    : { directGit, timeoutMs: HOOK_GIT_TIMEOUT_MS };
}

// Use Git's argv and exit status. Do not inherit Git variables that redirect its searches.
// A Git that does not start, or that is stopped at the limit, gives GIT_FAILED: its answer is not known.
function runGit(
  cwd: string, args: readonly string[], { directGit, timeoutMs = GIT_TIMEOUT_MS, endsAt = Number.POSITIVE_INFINITY }: GitCall = {},
): Result<GitExit> {
  if (!isAbsolute(cwd) || CONTROL.test(cwd)) return err('NOT_A_PROJECT');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const programs = directGit === undefined ? ['git'] : [directGit, 'git'];
  for (const program of programs) {
    const timeout = Math.ceil(Math.min(timeoutMs, endsAt - performance.now()));
    // A limit of zero would be no limit.
    if (timeout <= 0) return err('GIT_FAILED');
    try {
      const stdout = execFileSync(program, args, {
        cwd, env: { ...env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_DISCOVERY_ACROSS_FILESYSTEM: '1' },
        shell: false, timeout, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return ok({ status: 0, stdout, stderr: Buffer.alloc(0) });
    } catch (cause) {
      if (typeof cause === 'object' && cause !== null && 'status' in cause) {
        if (program !== 'git' && cause.status === null && 'code' in cause &&
          (cause.code === 'ENOENT' || cause.code === 'EACCES')) continue;
        if ((cause.status === 1 || cause.status === 128) && 'stdout' in cause && 'stderr' in cause &&
          Buffer.isBuffer(cause.stdout) && Buffer.isBuffer(cause.stderr)) {
          return ok({ status: cause.status, stdout: cause.stdout, stderr: cause.stderr });
        }
      }
      return err('GIT_FAILED');
    }
  }
  return err('GIT_FAILED');
}

type GitLayout = { readonly common: string; readonly admin: string; readonly top: string };

type GitPathRules = Pick<SystemRules, 'fromGit'>;

function absoluteGitPath(path: string | undefined): path is string {
  return path !== undefined && isAbsolute(path) && normalize(path) === path.replaceAll('/', sep) && !CONTROL.test(path);
}

function gitPath(path: string, rules: GitPathRules): string | undefined {
  try {
    const name = rules.fromGit(path);
    return absoluteGitPath(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

const MAX_MARKER_ANCESTORS = 256;

type MarkerScan = { readonly physical: string; readonly marker: string | null };

/** Find at most one Git marker. An uncertain result needs the full Git probe. */
function scanMarkers(cwd: string): MarkerScan | undefined {
  if (!isAbsolute(cwd) || CONTROL.test(cwd)) return undefined;
  let physical: string;
  try { physical = realpathSync.native(cwd); } catch { return undefined; }
  let marker: string | null = null;
  let folder = physical;
  for (let depth = 0; depth < MAX_MARKER_ANCESTORS; depth += 1) {
    const dotGit = statPath(join(folder, NAMES.gitDir));
    if (!dotGit.ok) return undefined;
    // A bare repository has no .git entry, but Git still needs HEAD.
    const found = dotGit.value === undefined ? statPath(join(folder, 'HEAD')) : dotGit;
    if (!found.ok) return undefined;
    if (found.value !== undefined) {
      if (marker !== null) return undefined;
      marker = folder;
    }
    const parent = dirname(folder);
    if (parent === folder) return { physical, marker };
    folder = parent;
  }
  return undefined;
}

function strictlyAbove(parent: string, path: string): boolean {
  return path !== parent && path.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

function gitLayout(cwd: string, call: GitCall, rules: GitPathRules): Result<GitLayout | null> {
  const scan = scanMarkers(cwd);
  if (scan === undefined) return probeLayout(cwd, true, call, rules);
  const short = probeLayout(cwd, false, call, rules);
  if (!short.ok || short.value === null) return short;
  const { top } = short.value;
  if ((top !== scan.physical && !strictlyAbove(top, scan.physical)) ||
      (scan.marker !== null && strictlyAbove(scan.marker, top))) return probeLayout(cwd, true, call, rules);
  return short;
}

function probeLayout(cwd: string, checkSuperproject: boolean, call: GitCall, rules: GitPathRules): Result<GitLayout | null> {
  const git = runGit(cwd, [
    'rev-parse', '--path-format=absolute', '--git-common-dir', '--absolute-git-dir', '--show-toplevel',
    '--is-inside-work-tree', '--is-bare-repository',
    ...(checkSuperproject ? ['--show-superproject-working-tree'] : []),
  ], call);
  if (!git.ok) return git;
  const { status, stdout, stderr } = git.value;
  if (status === 128 && stdout.length === 0 && NO_REPO.equals(stderr)) return ok(null);
  if (status !== 0) return err('NOT_A_PROJECT');
  const [rawCommon, rawAdmin, rawTop] = stdout.toString('utf8').split('\n', 4);
  // A bare repository has no top level. A submodule adds a line for its superproject.
  if (!absoluteGitPath(rawCommon) || !absoluteGitPath(rawAdmin) || !absoluteGitPath(rawTop) ||
    !Buffer.from(`${rawCommon}\n${rawAdmin}\n${rawTop}\ntrue\nfalse\n`).equals(stdout)) return err('NOT_A_PROJECT');
  const common = gitPath(rawCommon, rules);
  const admin = gitPath(rawAdmin, rules);
  const top = gitPath(rawTop, rules);
  return common === undefined || admin === undefined || top === undefined ? err('NOT_A_PROJECT') : ok({ common, admin, top });
}

/** The project record must name this linked worktree. */
function pointsBack(admin: string, top: string, rules: GitPathRules): boolean {
  const file = readUserFile(join(admin, 'gitdir'), 64 * 1024);
  if (!file.ok || file.value === undefined || !isUtf8(file.value.bytes)) return false;
  const name = file.value.bytes.toString('utf8').replace(/\r?\n$/u, '');
  if (name.length === 0 || CONTROL.test(name)) return false;
  try {
    // Resolve the folder, not the marker. The marker itself must not be a link.
    const folder = rules.fromGit(realpathSync.native(top));
    return rules.fromGit(realpathSync.native(resolve(admin, name))) === join(folder, NAMES.gitDir);
  } catch {
    return false;
  }
}

export function gitCommonDir(cwd: string, call: GitCall = {}, rules: GitPathRules = system): Result<string | null> {
  const layout = gitLayout(cwd, call, rules);
  if (!layout.ok) return layout;
  if (layout.value === null) return ok(null);
  const { common, admin, top } = layout.value;
  if (basename(common) !== NAMES.gitDir) return err('NOT_A_PROJECT');
  if (admin === common) return common === join(top, NAMES.gitDir) ? ok(common) : err('NOT_A_PROJECT');
  const worktrees = join(common, NAMES.gitWorktreesDir);
  if (dirname(admin) !== worktrees) return err('NOT_A_PROJECT');
  for (const dir of [worktrees, admin]) {
    const stat = statPath(dir);
    if (!stat.ok || !stat.value?.isDirectory()) return err('NOT_A_PROJECT');
  }
  if (!pointsBack(admin, top, rules)) return err('NOT_A_PROJECT');
  const main = gitLayout(dirname(common), call, rules);
  if (!main.ok) return main;
  return main.value?.admin === common && main.value.common === common &&
    main.value.top === dirname(common) ? ok(common) : err('NOT_A_PROJECT');
}

const MAX_WORKTREES = 256;

/** HEAD of one git folder, read by argv. A folder that is absent, or that has no commit yet, gives null. */
export function gitHead(gitDir: string): Result<string | null> {
  if (!isAbsolute(gitDir) || CONTROL.test(gitDir)) return err('BAD_INPUT');
  const folder = statPath(gitDir);
  if (!folder.ok) return err('IO_ERROR');
  if (folder.value === undefined || !folder.value.isDirectory()) return ok(null);
  const git = runGit(gitDir, [`--git-dir=${gitDir}`, 'rev-parse', '--verify', '-q', 'HEAD']);
  if (!git.ok) return git;
  if (git.value.status !== 0) return ok(null);
  const text = git.value.stdout.toString('utf8');
  const head = parseCommitSha(text.endsWith('\n') ? text.slice(0, -1) : text);
  return ok(head.ok ? head.value : null);
}

/** The work folders that `git worktree list --porcelain` reports, the main one first. A bare entry is left out. */
export function gitWorktrees(root: string, rules: GitPathRules = system): Result<readonly string[]> {
  const git = runGit(root, ['worktree', 'list', '--porcelain']);
  if (!git.ok) return git;
  if (git.value.status !== 0) return err('IO_ERROR');
  const folders: string[] = [];
  let bare = false;
  let current: string | undefined;
  const flush = (): void => {
    if (current !== undefined && !bare) folders.push(current);
    current = undefined;
    bare = false;
  };
  for (const line of git.value.stdout.toString('utf8').split('\n')) {
    if (line === '') flush();
    else if (line === 'bare') bare = true;
    else if (line.startsWith('worktree ')) {
      flush();
      const path = line.slice('worktree '.length);
      if (absoluteGitPath(path)) current = path;
    }
    if (folders.length > MAX_WORKTREES) return err('INPUT_TOO_LARGE');
  }
  flush();
  return ok(folders.map(path => gitPath(path, rules)).filter(path => path !== undefined));
}

/**
 * The folders that hold the content of a project: its root and each linked worktree. A root with no Git folder has
 * only itself, and Git is not asked: it could answer for a repository above it.
 */
export function workFoldersOf(root: string): Result<readonly string[]> {
  const git = statPath(join(root, NAMES.gitDir));
  if (git.ok && git.value === undefined) return ok([root]);
  const listed = gitWorktrees(root);
  return listed.ok ? ok([...new Set([root, ...listed.value])]) : listed;
}

/**
 * True if Git tracks any of the paths. `ls-files` can start the file monitor of the repository that it reads, so the
 * monitor is off for this call.
 */
export function gitTracked(root: string, path: string, ...more: readonly string[]): Result<boolean> {
  const git = runGit(root, ['-c', 'core.fsmonitor=false', '--literal-pathspecs', 'ls-files', '-z', '--', path, ...more]);
  if (!git.ok) return git;
  if (git.value.status !== 0) return err('IO_ERROR');
  const { stdout } = git.value;
  if (stdout.length > 0 && stdout.at(-1) !== 0) return err('IO_ERROR');
  return ok(stdout.length > 0);
}

export function gitIgnored(root: string, relativePath: string): Result<boolean> {
  const git = runGit(root, ['check-ignore', '-q', '--', relativePath]);
  if (!git.ok) return git;
  if (git.value.stdout.length !== 0 || git.value.stderr.length !== 0) return err('IO_ERROR');
  if (git.value.status === 0) return ok(true);
  return git.value.status === 1 ? ok(false) : err('IO_ERROR');
}

const MAX_REMOTE_BYTES = 2048;

/** The `origin` URL as Git stores it, or null when none is set or the value is not plain text of a fit size. */
export function gitOriginUrl(root: string): Result<string | null> {
  const git = runGit(root, ['config', '--get', 'remote.origin.url']);
  if (!git.ok) return git;
  if (git.value.status === 1) return ok(null);
  if (git.value.status !== 0) return err('IO_ERROR');
  const text = git.value.stdout.toString('utf8');
  const url = text.endsWith('\n') ? text.slice(0, -1) : text;
  return ok(url.length === 0 || Buffer.byteLength(url) > MAX_REMOTE_BYTES || CONTROL.test(url) ? null : url);
}
