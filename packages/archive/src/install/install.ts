import { join } from 'node:path';
import { NAMES, err, ok, parseInstall, parseJson } from '@internal/contract';
import type { InstallState, ProjectRef, Result } from '@internal/contract';
import { atomicWrite, readPrivate, removePrivate } from '../fsx.js';
import { archivePath, guardPath } from '../guards.js';
import { recheckProject } from '../project.js';
import { mergeSettings, readSettings, removeSettings } from './settings-file.js';

const INSTALL_BYTES = 64 * 1024;
const INSTALL_PATH = archivePath(NAMES.install);
// Founder rule: no native auto memory or dreaming where the modules run (contract 9.3).
const OWNED_KEYS = Object.freeze({ autoMemoryEnabled: false, autoDreamEnabled: false });
const KEY_NAMES = Object.freeze(Object.keys(OWNED_KEYS)) as readonly (keyof InstallState & string)[];

/** A guard that failed at a write step passed in the preflight, so something changed in between. */
function writeGuard(p: ProjectRef): Result<void> {
  const guard = guardPath(p, INSTALL_PATH, 'write');
  return guard.ok ? guard : err('CONCURRENT_CHANGE');
}

function readRecord(p: ProjectRef): Result<InstallState | undefined> {
  const bytes = readPrivate(join(p.root, INSTALL_PATH), INSTALL_BYTES);
  if (!bytes.ok) return bytes.error.code === 'NOT_FOUND' ? ok(undefined) : bytes;
  const json = parseJson(bytes.value.toString('utf8'));
  if (!json.ok) return err('UNTRUSTED_FILE');
  const record = parseInstall(json.value);
  return record.ok ? record : err('UNTRUSTED_FILE');
}

/**
 * Step 2 of `init` after the data folder exists (contract 9.1): save the old values of the two settings keys in
 * `install.json`, then write the keys. The record comes first and an existing record is never overwritten, so a crash
 * at any point leaves the old values safe and a rerun finishes the work.
 */
export function install(p: ProjectRef): Result<void> {
  const active = recheckProject(p);
  if (!active.ok) return active;
  const guard = writeGuard(p);
  if (!guard.ok) return guard;
  const record = readRecord(p);
  if (!record.ok) return record;
  if (record.value === undefined) {
    const current = readSettings(p.root);
    if (!current.ok) return current;
    const old: Record<string, unknown> = {};
    for (const key of KEY_NAMES) {
      if (Object.hasOwn(current.value.settings, key)) old[key] = current.value.settings[key];
    }
    const saved = atomicWrite(join(p.root, INSTALL_PATH), `${JSON.stringify(old)}\n`);
    if (!saved.ok) return saved.error.code === 'UNTRUSTED_FILE' ? err('CONCURRENT_CHANGE') : saved;
  }
  const written = mergeSettings(p, { keys: OWNED_KEYS });
  return written.ok ? ok(undefined) : written;
}

/**
 * Put the old values back from `install.json`: a saved value is restored and a key that was absent is deleted. Then
 * remove the record, so a later `init` saves the values of that day. Keys of the user and every other file stay.
 */
export function uninstall(p: ProjectRef): Result<void> {
  const active = recheckProject(p);
  if (!active.ok) return active;
  const guard = writeGuard(p);
  if (!guard.ok) return guard;
  const record = readRecord(p);
  if (!record.ok) return record;
  if (record.value === undefined) return ok(undefined);
  const saved = record.value;
  const restore: Record<string, unknown> = {};
  const unset: string[] = [];
  for (const key of KEY_NAMES) {
    if (Object.hasOwn(saved, key)) restore[key] = saved[key];
    else unset.push(key);
  }
  const restored = removeSettings(p, { restore, unset });
  if (!restored.ok) return restored;
  return removePrivate(join(p.root, INSTALL_PATH));
}
