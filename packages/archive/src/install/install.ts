import { HOOK_EVENTS, INSTALL_HOOKS_MAX, NAMES, err, ok, parseInstall, parseJson } from '@internal/contract';
import type { InstallHook, InstallState, ProjectRef, Result } from '@internal/contract';
import { atomicWrite, readPrivate, removePrivate } from '../fsx.js';
import { archivePath, guardPath, storePath } from '../guards.js';
import { removeHookMisses, removeSkippedStarts } from '../hook-misses.js';
import { recheckProject } from '../project.js';
import { HOOK_TIMEOUT_SECONDS, hookParts, hookSpecs, isNearMatch } from './hook-command.js';
import type { HookCommandParts, HookCommandSource, HookSpec } from './hook-command.js';
import { listHookCommands, mergeSettings, readSettings, removeSettings, removeUnstoredHooks } from './settings-file.js';

const INSTALL_BYTES = 64 * 1024;
const INSTALL_PATH = archivePath(NAMES.install);
const LEGACY_MEMORY_KEYS = ['autoMemoryEnabled', 'autoDreamEnabled'] as const;
const FRESH_INSTALL = Object.freeze({ nativeMemoryUntouched: true } as const);

/** A guard that failed at a write step passed in the preflight, so something changed in between. */
function writeGuard(p: ProjectRef): Result<void> {
  const guard = guardPath(p, INSTALL_PATH, 'write');
  return guard.ok ? guard : err('CONCURRENT_CHANGE');
}

function readRecord(p: ProjectRef): Result<InstallState | undefined> {
  const path = storePath(p, INSTALL_PATH);
  const safe = guardPath(p, INSTALL_PATH, 'read');
  if (!safe.ok) return safe;
  const bytes = readPrivate(path, INSTALL_BYTES);
  if (!bytes.ok) return bytes.error.code === 'NOT_FOUND' ? ok(undefined) : bytes;
  const json = parseJson(bytes.value.toString('utf8'));
  if (!json.ok) return err('UNTRUSTED_FILE');
  const record = parseInstall(json.value);
  return record.ok ? record : err('UNTRUSTED_FILE');
}

/** Write the install record before the hooks. An existing record stays intact. */
export function install(p: ProjectRef): Result<void> {
  const active = recheckProject(p);
  if (!active.ok) return active;
  const guard = writeGuard(p);
  if (!guard.ok) return guard;
  const record = readRecord(p);
  if (!record.ok) return record;
  if (record.value !== undefined) return ok(undefined);
  const saved = atomicWrite(storePath(p, INSTALL_PATH), `${JSON.stringify(FRESH_INSTALL)}\n`);
  return !saved.ok && saved.error.code === 'UNTRUSTED_FILE' ? err('CONCURRENT_CHANGE') : saved;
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
  const next = parseInstall({ ...(record.value ?? FRESH_INSTALL), hooks });
  if (!next.ok) return next;
  const bytes = `${JSON.stringify(next.value)}\n`;
  if (Buffer.byteLength(bytes) > INSTALL_BYTES) return err('INPUT_TOO_LARGE');
  const saved = atomicWrite(storePath(p, INSTALL_PATH), bytes);
  if (!saved.ok) return saved.error.code === 'UNTRUSTED_FILE' ? err('CONCURRENT_CHANGE') : saved;
  return ok(undefined);
}

const recordedSpecs = (record: InstallState | undefined): readonly HookSpec[] =>
  (record?.hooks ?? []).map(({ event, command }) => ({ event, command, timeout: HOOK_TIMEOUT_SECONDS }));

/** Replace recorded commands in one settings write. Keep both sets in the record until the write completes. */
export function installHooks(p: ProjectRef, specs: readonly HookSpec[]): Result<void> {
  const active = recheckProject(p);
  if (!active.ok) return active;
  const record = readRecord(p);
  if (!record.ok) return record;
  const settings = readSettings(p.root);
  if (!settings.ok) return settings;
  const stale = recordedSpecs(record.value).filter(known => !specs.some(spec => sameHook(known, spec)));
  const duplicates = specs.filter(spec =>
    listHookCommands(settings.value.settings, spec.event).filter(command => command === spec.command).length > 1);
  const saved = recordHooks(p, specs);
  if (!saved.ok) return saved;
  const merged = mergeSettings(p, { hooks: specs, replaceHooks: [...stale, ...duplicates] });
  if (!merged.ok) return merged;
  return stale.length === 0 ? ok(undefined) : recordHooks(p, specs);
}

/** Tell if the settings hold an owned command, and if another command looks like a hook command of this tool (the rule of `doctor`). */
function hookPresence(settings: Readonly<Record<string, unknown>>, owned: readonly HookSpec[], parts: HookCommandParts) {
  let exact = false;
  let lookAlike = false;
  for (const event of HOOK_EVENTS) {
    for (const command of listHookCommands(settings, event)) {
      if (owned.some(spec => spec.event === event && spec.command === command)) exact = true;
      else lookAlike ||= isNearMatch(command, parts, event);
    }
  }
  return { exact, lookAlike };
}

/** With no store, the caller holds the install lock. Only commands from this binary count. */
export function cleanUnstoredHooks(root: string, source: HookCommandSource): Result<{ removed: boolean; lookAlike: boolean }> {
  const parts = hookParts(root, source);
  if (!parts.ok) return parts;
  const owned = hookSpecs(parts.value);
  const settings = readSettings(root);
  if (!settings.ok) return settings;
  const { exact, lookAlike } = hookPresence(settings.value.settings, owned, parts.value);
  if (!exact && lookAlike) return ok({ removed: false, lookAlike });
  const removed = removeUnstoredHooks(root, owned);
  return removed.ok ? ok({ removed: removed.value.changed, lookAlike }) : removed;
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
  const recorded = recordedSpecs(record.value);
  const parts = hookParts(p.root, source);
  if (!parts.ok && recorded.length === 0) return parts;
  const owned = [...recorded];
  for (const spec of parts.ok ? hookSpecs(parts.value) : []) {
    if (!owned.some(known => known.event === spec.event && known.command === spec.command)) owned.push(spec);
  }
  const settings = readSettings(p.root);
  if (!settings.ok) return settings;
  if (parts.ok) {
    const { exact, lookAlike } = hookPresence(settings.value.settings, owned, parts.value);
    if (!exact && lookAlike) return err('SETTINGS_UNTRUSTED');
  }
  return ok(owned);
}

/** Is the tool installed in this project? `init` writes the record and `uninstall` removes it, also when the store stays. */
export function isInstalled(p: ProjectRef): boolean {
  const record = readRecord(p);
  return record.ok && record.value !== undefined;
}

/** Restore the native memory values of an older install, then remove the install record. */
export function uninstall(p: ProjectRef): Result<void> {
  const active = recheckProject(p);
  if (!active.ok) return active;
  const guard = writeGuard(p);
  if (!guard.ok) return guard;
  // The counts of a hook hold no session data. A file that fails its checks stays, and the uninstall goes on.
  removeHookMisses(p);
  removeSkippedStarts(p);
  const record = readRecord(p);
  if (!record.ok) return record;
  if (record.value === undefined) return ok(undefined);
  const saved = record.value;
  if (saved.nativeMemoryUntouched) return removePrivate(storePath(p, INSTALL_PATH));
  const restore: Record<string, unknown> = {};
  const unset: string[] = [];
  for (const key of LEGACY_MEMORY_KEYS) {
    if (Object.hasOwn(saved, key)) restore[key] = saved[key];
    else unset.push(key);
  }
  const restored = removeSettings(p, { restore, unset });
  if (!restored.ok) return restored;
  return removePrivate(storePath(p, INSTALL_PATH));
}
