import { execFileSync } from 'node:child_process';
import { isAbsolute, normalize } from 'node:path';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';

// A local, read-only use of Git. The archive keeps its own runner internal, so this one repeats its rules:
// argv only, no shell, no inherited GIT_* variable, a caller timeout and a small output cap.
const MAX_OUTPUT = 64 * 1024;
const MAX_TIMEOUT_MS = 10_000;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** The wait of a caller that is not a hook. A hook passes the time that is left of its deadline. */
export const GIT_TIMEOUT_MS = MAX_TIMEOUT_MS;

/** The work folder that holds a path, and the git directory that all work folders of the repository share. */
export interface GitCheckout {
  readonly root: string;
  readonly commonDir: string;
}

/**
 * The read-only git questions of the devflow switch. Tests replace it to script faults. Each call waits for at
 * most `timeoutMs`. A wait of less than one millisecond starts no git process and gives `IO_ERROR`.
 */
export interface GitPort {
  /** The checkout that holds `cwd`: its top folder and its common git directory, both absolute and physical. */
  checkout(cwd: string, timeoutMs: number): Result<GitCheckout>;
  /** True when git tracks the path, or any path below it. A doubt is an error, never `false`. */
  isTracked(root: string, relPath: string, timeoutMs: number): Result<boolean>;
}

function runGit(cwd: string, args: readonly string[], timeoutMs: number): Result<Buffer> {
  if (!isAbsolute(cwd) || CONTROL.test(cwd)) return err('NOT_A_PROJECT');
  // A timeout of zero would mean no limit for the child process, so a spent wait never reaches it.
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) return err('IO_ERROR');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  try {
    const stdout = execFileSync('git', args, {
      cwd, env: { ...env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_DISCOVERY_ACROSS_FILESYSTEM: '1' },
      shell: false, timeout: Math.min(MAX_TIMEOUT_MS, Math.floor(timeoutMs)), killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return ok(stdout);
  } catch {
    return err('IO_ERROR');
  }
}

function plainPath(path: string | undefined): path is string {
  return path !== undefined && isAbsolute(path) && normalize(path) === path && !CONTROL.test(path);
}

function checkout(cwd: string, timeoutMs: number): Result<GitCheckout> {
  const git = runGit(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], timeoutMs);
  if (!git.ok) return err('NOT_A_PROJECT');
  const [root, commonDir, end, extra] = git.value.toString('utf8').split('\n', 4);
  if (!plainPath(root) || !plainPath(commonDir) || end !== '' || extra !== undefined) return err('NOT_A_PROJECT');
  return ok({ root, commonDir });
}

function isTracked(root: string, relPath: string, timeoutMs: number): Result<boolean> {
  // The disk can resolve a tracked path under a different spelling.
  const git = runGit(root, ['ls-files', '-z', '--', `:(icase,literal)${relPath}`], timeoutMs);
  if (!git.ok) return git;
  const stdout = git.value;
  if (stdout.length > 0 && stdout.at(-1) !== 0) return err('IO_ERROR');
  return ok(stdout.length > 0);
}

export const git: GitPort = Object.freeze({ checkout, isTracked });
