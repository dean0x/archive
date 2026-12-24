import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, normalize, relative } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const COPIED = ['PATH', 'HOME', 'TMPDIR', 'LANG', NAMES.claudeProjectDirEnv, NAMES.claudeConfigDirEnv] as const;

export type SpawnFunction = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface SpawnWorkerOptions {
  /** The absolute path of the bin that the hook runs. The worker is the same file with an internal command. */
  readonly entry: string;
  /** The environment of the hook parent. Only the allow list is copied. */
  readonly env: NodeJS.ProcessEnv;
  readonly execPath?: string;
  readonly spawn?: SpawnFunction;
  /** Folders to try as the working directory, in order. The first one outside the project folder wins. */
  readonly outside?: readonly string[];
}

/** The env of the worker: the allow list of contract 9.1b and nothing else. */
export function workerEnv(source: NodeJS.ProcessEnv, root: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of COPIED) {
    const value = source[key];
    if (typeof value === 'string' && value !== '' && !value.includes('\0')) env[key] = value;
  }
  const consentPath = source[NAMES.consentFileEnv];
  if (consentPath !== undefined) env[NAMES.consentFileEnv] = consentPath.includes('\0') ? '' : consentPath;
  env[NAMES.internalEnv] = '1';
  env[NAMES.projectRootEnv] = root;
  return env;
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel));
}

function outsideFolder(root: string, candidates: readonly string[]): string | undefined {
  return candidates.find(path => {
    try {
      return isAbsolute(path) && !CONTROL.test(path) && statSync(path).isDirectory() && !isInside(root, path);
    } catch {
      return false;
    }
  });
}

/**
 * Start the detached capture worker (contract 9.1b): shell false, ignored stdio, a working directory outside the
 * project, then unref. Argv holds only the internal command name. A failure is a result, never a throw.
 */
export function spawnWorker(p: ProjectRef, options: SpawnWorkerOptions): Result<void> {
  const { entry } = options;
  if (!isAbsolute(entry) || normalize(entry) !== entry || CONTROL.test(entry)) return err('BAD_INPUT');
  const cwd = outsideFolder(p.root, options.outside ?? [tmpdir(), homedir(), '/']);
  if (cwd === undefined) return err('IO_ERROR');
  try {
    const run: SpawnFunction = options.spawn ?? ((command, args, spawnOptions) => nodeSpawn(command, [...args], spawnOptions));
    const child = run(
      options.execPath ?? process.execPath,
      ['--disable-warning=ExperimentalWarning', entry, NAMES.captureWorkerCommand],
      { shell: false, detached: true, stdio: 'ignore', cwd, env: workerEnv(options.env, p.root) },
    );
    // A start that fails later must not raise an unhandled error in the hook parent.
    child.on('error', () => undefined);
    child.unref();
    return ok(undefined);
  } catch {
    return err('IO_ERROR');
  }
}
