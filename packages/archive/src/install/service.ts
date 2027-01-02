import { unusedLegacyStoreNote } from '../project.js';
import { addableEntry, leaveMachine } from './agent-entries.js';
import { ensureSettingsIgnored } from './exclude.js';
import { existingInitProject, flushProjectMode, waitForCapture, withInitMainLock, writeProjectMode } from './project-mode.js';
import { createProject } from './data-folder.js';
import { waitForWrites, withInstallLock, withPurgeLocks } from './install-lock.js';
import { cleanUnstoredHooks, installHooks } from './install.js';
import { joinAgents } from './join-agents.js';
import { registerMcp, removeMcp } from './mcp-register.js';
import { installFingerprint } from './preflight.js';
import { checkPurgeAllowed, checkRemovalFolders, findMissingInstall, finishPurge, findPurgeLeftover, purgeData, purgeNeedsClosedLocks } from './purge.js';

/**
 * The steps of `init` and `uninstall` that need the lock, SQLite, the redaction engine or a child process. A hook
 * process never loads this module: `launch.ts` imports it at the first call, so the hook path stays small (contract 9.5).
 */
export const lifecycle = Object.freeze({
  addableEntry, checkPurgeAllowed, checkRemovalFolders, cleanUnstoredHooks, createProject, findMissingInstall, finishPurge,
  findPurgeLeftover, installFingerprint, installHooks, joinAgents, leaveMachine, purgeData, purgeNeedsClosedLocks, registerMcp, removeMcp,
  ensureSettingsIgnored, existingInitProject, flushProjectMode, waitForCapture, withInitMainLock, writeProjectMode,
  unusedLegacyStoreNote, waitForWrites, withInstallLock, withPurgeLocks,
});

export type Lifecycle = typeof lifecycle;
