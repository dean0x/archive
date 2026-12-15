import { createProject } from './data-folder.js';
import { withInstallLock, withPurgeLocks } from './install-lock.js';
import { installFingerprint } from './preflight.js';
import { checkPurgeAllowed, finishPurge, findPurgeLeftover, purgeData } from './purge.js';

/**
 * The steps of `init` and `uninstall` that need the lock, SQLite or the redaction engine. A hook process never loads
 * this module: `launch.ts` imports it at the first call, so the hook path stays small (contract 9.5).
 */
export const lifecycle = Object.freeze({
  checkPurgeAllowed, createProject, finishPurge, findPurgeLeftover, installFingerprint, purgeData, withInstallLock,
  withPurgeLocks,
});

export type Lifecycle = typeof lifecycle;
