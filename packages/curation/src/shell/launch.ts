import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { isAbsolute, normalize } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import type { Launcher } from './hooks.js';

// The real launcher of the hook path. It loads no SQLite, no store and no worker thread: it only starts a process.

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;

export type SpawnFunction = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface LauncherOptions {
  /** The bin that runs the hook (`process.argv[1]`). The worker is the same file with the internal command. */
  readonly entry: string | undefined;
  readonly execPath?: string;
  readonly spawn?: SpawnFunction;
}

function checkedEntry(entry: string | undefined): Result<string> {
  if (entry === undefined || !isAbsolute(entry) || normalize(entry) !== entry || CONTROL.test(entry)) return err('BAD_INPUT');
  return ok(entry);
}

/**
 * Start the detached curation worker: shell false, ignored stdio, the folder and the environment of the request, then
 * unref. Argv holds only the internal command name. A failure is a result, never a throw.
 */
export function createLauncher(options: LauncherOptions): Launcher {
  return request => {
    const entry = checkedEntry(options.entry);
    if (!entry.ok) return entry;
    try {
      const run: SpawnFunction = options.spawn ?? ((command, args, spawnOptions) => nodeSpawn(command, [...args], spawnOptions));
      const child = run(
        options.execPath ?? process.execPath,
        ['--disable-warning=ExperimentalWarning', entry.value, NAMES.curationWorkerCommand],
        { shell: false, detached: true, stdio: 'ignore', windowsHide: true, cwd: request.cwd, env: { ...request.env } },
      );
      // A start that fails later must not raise an unhandled error in the hook parent.
      child.on('error', () => undefined);
      child.unref();
      return ok(undefined);
    } catch {
      return err('IO_ERROR');
    }
  };
}
