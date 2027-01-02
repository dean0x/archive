import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import type { Result } from '@internal/contract';
import { initGitRepo } from './git.js';

export const PROJECT_ID = '12345678-1234-4234-8234-123456789abc';
export const OTHER_ID = '12345678-1234-4234-8234-123456789def';

export function projectBytes(id = PROJECT_ID): string {
  return JSON.stringify({ schema: 1, project_id: id, created_at: '2026-12-14T00:00:00Z', remote: null });
}

/** A project folder with no data folder yet. */
export function emptyRoot(git = false): string {
  const root = (realpathSync.native ?? realpathSync)(mkdtempSync(join(homedir(), 'project-')));
  if (git) initGitRepo(root);
  return root;
}

export function initializedRoot(git = false): string {
  const root = emptyRoot(git);
  mkdirSync(join(root, NAMES.dataDir), { mode: 0o700 });
  mkdirSync(join(root, NAMES.dataDir, NAMES.archiveDir), { mode: 0o700 });
  writeFileSync(join(root, NAMES.dataDir, NAMES.project), projectBytes(), { mode: 0o600 });
  if (git) {
    writeFileSync(join(root, NAMES.dataDir, NAMES.ignoreFile), '*\n', { mode: 0o600 });
    writeFileSync(join(root, NAMES.gitDir, NAMES.anchor), `${PROJECT_ID}\n`, { mode: 0o600 });
  }
  return root;
}

/** `initializedRoot` with the install record that `init` writes. A scan of other agents runs only with it. */
export function installedRoot(git = false): string {
  const root = initializedRoot(git);
  writeFileSync(join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.install),
    `${JSON.stringify({ nativeMemoryUntouched: true })}\n`, { mode: 0o600 });
  return root;
}

export function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}
