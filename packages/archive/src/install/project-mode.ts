import { dirname } from 'node:path';
import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { workerPidState } from '../capture/pid.js';
import { atomicWrite, statPath, syncDirectory } from '../fsx.js';
import { PROJECT_PATH, guardPath, readProjectRecord, storePath } from '../guards.js';
import { withLock } from '../lock.js';
import { checkActiveProjectFast, isManagedProject, resolveInstallProject } from '../project.js';
import type { InitPlan } from './preflight.js';

export const INIT_WORKER_WAIT_MS = 10_000;
const POLL_MS = 100;
const INIT_LOCK_WAIT_MS = 2_000;

export function existingInitProject(plan: InitPlan): Result<ProjectRef | undefined> {
  const location = resolveInstallProject(plan.root);
  if (!location.ok) return location;
  if (location.value.storeDir !== plan.storeDir || location.value.commonDir !== plan.commonDir) return err('CONCURRENT_CHANGE');
  const existing = statPath(plan.storeDir);
  if (!existing.ok) return existing;
  // The install may still need to add the ignore file. Check the store identity without that file.
  return existing.value === undefined ? ok(undefined) : checkActiveProjectFast(location.value);
}

export async function waitForCapture(p: ProjectRef, onWait: () => void): Promise<Result<void>> {
  if (isManagedProject(p)) return ok(undefined);
  const end = performance.now() + INIT_WORKER_WAIT_MS;
  for (let poll = 0; poll <= INIT_WORKER_WAIT_MS / POLL_MS; poll += 1) {
    const state = workerPidState(p);
    if (!state.ok) return state;
    if (state.value !== 'alive') return ok(undefined);
    const left = end - performance.now();
    if (left <= 0) break;
    if (poll === 0) onWait();
    await new Promise<void>(resolve => setTimeout(resolve, Math.min(left, POLL_MS)));
  }
  return err('LOCK_BUSY');
}

/** Call with the main lock held. Keep the inode when the mode and path match. */
export function writeProjectMode(p: ProjectRef, managed: boolean, consentFile?: string): Result<void> {
  const record = readProjectRecord(p);
  if (!record.ok) return record;
  if (record.value.project_id !== p.projectId) return err('NOT_ACTIVE');
  const { managed: old, consent_file: oldPath, ...fields } = record.value;
  if ((old === true) === managed && oldPath === consentFile) return ok(undefined);
  const safe = guardPath(p, PROJECT_PATH, 'write');
  if (!safe.ok) return safe;
  const path = storePath(p, PROJECT_PATH);
  const value = managed ? { ...fields, managed: true, consent_file: consentFile } : fields;
  const saved = atomicWrite(path, `${JSON.stringify(value)}\n`);
  return saved.ok ? syncDirectory(dirname(path)) : saved;
}

/** A prior init can stop after rename and before the directory flush. */
export function flushProjectMode(p: ProjectRef): Result<void> {
  return syncDirectory(p.storeDir);
}

export function withInitMainLock<T>(p: ProjectRef, run: () => Result<T>): Result<T> {
  return withLock(p, INIT_LOCK_WAIT_MS, INIT_WORKER_WAIT_MS, run);
}
