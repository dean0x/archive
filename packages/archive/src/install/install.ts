import { HOOK_EVENTS, INSTALL_HOOKS_MAX, NAMES, err, ok, parseInstall, parseJson } from '@internal/contract';
import type { InstallHook, InstallState, ProjectRef, Result } from '@internal/contract';
import { atomicWrite, readPrivate, removePrivate } from '../fsx.js';
import { archivePath, guardPath, storePath } from '../guards.js';
import { recheckProject } from '../project.js';
import { HOOK_TIMEOUT_SECONDS, hookParts, hookSpecs, isNearMatch } from './hook-command.js';
import type { HookCommandParts, HookCommandSource, HookSpec } from './hook-command.js';
import { listHookCommands, mergeSettings, readSettings, removeSettings } from './settings-file.js';

const INSTALL_BYTES = 64 * 1024;
const INSTALL_PATH = archivePath(NAMES.install);
// Design rule: no native auto memory or dreaming where the modules run (contract 9.3).
const OWNED_KEYS = Object.freeze({ autoMemoryEnabled: false, autoDreamEnabled: false });
type OwnedValues = Omit<InstallState, 'hooks'>;
const KEY_NAMES = Object.freeze(Object.keys(OWNED_KEYS)) as readonly (keyof OwnedValues & string)[];

/** A guard that failed at a write step passed in the preflight, so something changed in between. */
function writeGuard(p: ProjectRef): Result<void> {
  const guard = guardPath(p, INSTALL_PATH, 'write', undefined, storePath(p, INSTALL_PATH));
  return guard.ok ? guard : err('CONCURRENT_CHANGE');
}

function readRecord(p: ProjectRef): Result<InstallState | undefined> {
  const path = storePath(p, INSTALL_PATH);
  const safe = guardPath(p, INSTALL_PATH, 'read', undefined, path);
  if (!safe.ok) return safe;
  const bytes = readPrivate(path, INSTALL_BYTES);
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
    const saved = atomicWrite(storePath(p, INSTALL_PATH), `${JSON.stringify(old)}\n`);
    if (!saved.ok) return saved.error.code === 'UNTRUSTED_FILE' ? err('CONCURRENT_CHANGE') : saved;
  }
  const written = mergeSettings(p, { keys: OWNED_KEYS });
  return written.ok ? ok(undefined) : written;
}

const sameHook = (a: InstallHook, b: InstallHook): boolean => a.event === b.event && a.command === b.command;

/**
 * Step 3 of `init`, before the hook entries reach the settings: add their exact commands to `install.json`, so that
 * `uninstall` still finds them after the node binary or the cli entry moved. A recorded command that the settings no
 * longer hold is dropped, so the list stays as short as the real entries. An unchanged list writes nothing.
 */
export function recordHooks(p: ProjectRef, specs: readonly HookSpec[]): Result<void> {
  const active = recheckProject(p);
  if (!active.ok) return active;
  const guard = writeGuard(p);
  if (!guard.ok) return guard;
  const record = readRecord(p);
  if (!record.ok) return record;
  const settings = readSettings(p.root);
  if (!settings.ok) return settings;
  const known = record.value?.hooks ?? [];
  const present = (hook: InstallHook): boolean => listHookCommands(settings.value.settings, hook.event).includes(hook.command);
  const hooks: InstallHook[] = known.filter(present);
  for (const { event, command } of specs) {
    if (!hooks.some(hook => sameHook(hook, { event, command }))) hooks.push({ event, command });
  }
  if (hooks.length > INSTALL_HOOKS_MAX) return err('INPUT_TOO_LARGE');
  if (hooks.length === known.length && hooks.every((hook, index) => known[index] !== undefined && sameHook(hook, known[index]))) {
    return ok(undefined);
  }
  const saved = atomicWrite(storePath(p, INSTALL_PATH), `${JSON.stringify({ ...record.value, hooks })}\n`);
  if (!saved.ok) return saved.error.code === 'UNTRUSTED_FILE' ? err('CONCURRENT_CHANGE') : saved;
  return ok(undefined);
}

/** True when no owned entry exists and a command looks like the hook command of this tool (the rule of `doctor`). */
function onlyLookAlikes(settings: Readonly<Record<string, unknown>>, owned: readonly HookSpec[], parts: HookCommandParts): boolean {
  let lookAlike = false;
  for (const event of HOOK_EVENTS) {
    for (const command of listHookCommands(settings, event)) {
      if (owned.some(spec => spec.event === event && spec.command === command)) return false;
      lookAlike ||= isNearMatch(command, parts, event);
    }
  }
  return lookAlike;
}

/**
 * The hook entries that `uninstall` removes, by exact command: the commands that `init` recorded, plus the ones that
 * this node binary and entry would write now. A record with no hook list falls back to the second set. With nothing
 * recorded, a hook command that does not resolve is `BAD_INPUT`. When no owned entry exists but a look-alike does,
 * the answer is `SETTINGS_UNTRUSTED`: a look-alike belongs to someone else, and it must not pass as uninstalled.
 */
export function ownedHooks(p: ProjectRef, source: HookCommandSource): Result<readonly HookSpec[]> {
  const active = recheckProject(p);
  if (!active.ok) return active;
  const record = readRecord(p);
  if (!record.ok) return record;
  const recorded = (record.value?.hooks ?? []).map(({ event, command }): HookSpec => ({ event, command, timeout: HOOK_TIMEOUT_SECONDS }));
  const parts = hookParts(p.root, source);
  if (!parts.ok && recorded.length === 0) return parts;
  const owned = [...recorded];
  for (const spec of parts.ok ? hookSpecs(parts.value) : []) {
    if (!owned.some(known => known.event === spec.event && known.command === spec.command)) owned.push(spec);
  }
  const settings = readSettings(p.root);
  if (!settings.ok) return settings;
  return parts.ok && onlyLookAlikes(settings.value.settings, owned, parts.value) ? err('SETTINGS_UNTRUSTED') : ok(owned);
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
  return removePrivate(storePath(p, INSTALL_PATH));
}
