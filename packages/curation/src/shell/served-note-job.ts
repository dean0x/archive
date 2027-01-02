import { homedir, tmpdir } from 'node:os';
import { parse } from 'node:path';
import type { ProjectRef } from '@internal/contract';
import { hookArchive } from './hook-archive.js';
import { startNoteJob } from './hooks.js';
import type { HookEnv } from './hooks.js';
import { createLauncher } from './launch.js';
import type { SpawnFunction } from './launch.js';

/** The folders to try as the working directory of a worker. */
export const outsideFolders = (): readonly string[] => [tmpdir(), homedir(), parse(process.execPath).root];

export interface ServedNoteJob {
  readonly entry: string | undefined;
  readonly env: HookEnv;
  /** A test passes its own, so that no process starts. It is no part of the public options. */
  readonly spawn?: SpawnFunction;
}

/**
 * Start the note job of the project for the server of another agent, as the hooks of Claude Code do at the start and
 * at the end of a session. A start that fails is left to the next one.
 */
export function startServedNoteJob(p: ProjectRef, event: 'SessionStart' | 'SessionEnd', { entry, env, spawn }: ServedNoteJob): void {
  startNoteJob(event, p, {
    archive: hookArchive, launch: createLauncher({ entry, ...(spawn === undefined ? {} : { spawn }) }), entry,
    outside: outsideFolders(), env: () => env,
  });
}
