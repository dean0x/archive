import { mkdirSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { readUserFile, replaceUserFile, statPath } from '../fsx.js';
import { checkClaudeDir } from '../guards.js';
import { newFileKeepsAccess } from '../access.js';
import { recheckProject } from '../project.js';
import type { HookSpec } from './hook-command.js';

const MAX_BYTES = 1024 * 1024;
const NEW_FILE_MODE = 0o600;
const NEW_DIR_MODE = 0o700;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

type Json = Record<string, unknown>;

/** The file as read: its parsed object, its exact bytes (null when absent) and its identity. */
export interface SettingsRead {
  readonly settings: Readonly<Json>;
  readonly bytes: Buffer | null;
  readonly stat: BigIntStats | undefined;
}

/** What a write did. `bytes` are the bytes now on disk (null when the file is absent). */
export interface SettingsWrite {
  readonly changed: boolean;
  readonly bytes: Buffer | null;
}

export interface SettingsMerge {
  /** Top-level keys to set. */
  readonly keys?: Readonly<Json>;
  readonly hooks?: readonly HookSpec[];
  readonly replaceHooks?: readonly HookSpec[];
}

export interface SettingsRemoval {
  /** Top-level keys to set back to an old value. */
  readonly restore?: Readonly<Json>;
  /** Top-level keys to delete. */
  readonly unset?: readonly string[];
  readonly hooks?: readonly HookSpec[];
}

export interface SettingsOptions {
  /** A test seam, injected only. It runs between the parse and the pre-rename check. */
  readonly afterParse?: () => void;
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function settingsPath(root: string): string {
  return join(root, NAMES.claudeDir, NAMES.settingsLocal);
}

function decode(bytes: Buffer): Result<Json> {
  const body = bytes.subarray(0, BOM.length).equals(BOM) ? bytes.subarray(BOM.length) : bytes;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return err('SETTINGS_UNPARSABLE');
  }
  if (text.trim() === '') return ok({});
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? ok(parsed) : err('SETTINGS_UNPARSABLE');
  } catch {
    return err('SETTINGS_UNPARSABLE');
  }
}

/** Read and parse the local settings of a project root. The checks of `checkClaudeDir` come first. */
export function readSettings(root: string): Result<SettingsRead> {
  const dir = checkClaudeDir(root);
  if (!dir.ok) return dir;
  const file = readUserFile(settingsPath(root), MAX_BYTES);
  if (!file.ok) {
    if (file.error.code === 'UNTRUSTED_FILE') return err('SETTINGS_UNTRUSTED');
    return file.error.code === 'INPUT_TOO_LARGE' ? err('SETTINGS_UNPARSABLE') : file;
  }
  if (file.value === undefined) return ok({ settings: {}, bytes: null, stat: undefined });
  const settings = decode(file.value.bytes);
  return settings.ok ? ok({ settings: settings.value, bytes: file.value.bytes, stat: file.value.stat }) : settings;
}

function hooksOf(group: unknown): readonly unknown[] {
  return isObject(group) && Array.isArray(group.hooks) ? group.hooks : [];
}

function isOwned(hook: unknown, spec: HookSpec): boolean {
  return isObject(hook) && hook.type === 'command' && hook.command === spec.command;
}

/** The event arrays of a settings object, or a refusal when a part has an unexpected shape. */
function eventGroups(draft: Json, event: string): Result<{ hooks: Json | undefined; groups: readonly unknown[] | undefined }> {
  const hooks = draft.hooks;
  if (hooks !== undefined && !isObject(hooks)) return err('SETTINGS_UNPARSABLE');
  const groups: unknown = hooks?.[event];
  if (groups !== undefined && !Array.isArray(groups)) return err('SETTINGS_UNPARSABLE');
  return ok({ hooks, groups });
}

function addHook(draft: Json, spec: HookSpec): Result<boolean> {
  const found = eventGroups(draft, spec.event);
  if (!found.ok) return found;
  const { hooks, groups = [] } = found.value;
  if (groups.some(group => hooksOf(group).some(hook => isOwned(hook, spec)))) return ok(false);
  const entry = { hooks: [{ type: 'command', command: spec.command, timeout: spec.timeout }] };
  draft.hooks = { ...hooks, [spec.event]: [...groups, entry] };
  return ok(true);
}

/**
 * Remove the hooks that equal the entry, one hook at a time. A group keeps the hooks of the user, in their order, and
 * goes only when nothing is left in it. A group of another shape stays. Empty event lists and an empty `hooks` go.
 */
function removeHook(draft: Json, spec: HookSpec): Result<boolean> {
  const found = eventGroups(draft, spec.event);
  if (!found.ok) return found;
  const { hooks, groups } = found.value;
  if (hooks === undefined || groups === undefined) return ok(false);
  let removed = false;
  const kept: unknown[] = [];
  for (const group of groups) {
    const all = hooksOf(group);
    const remaining = all.filter(hook => !isOwned(hook, spec));
    if (remaining.length === all.length) {
      kept.push(group);
      continue;
    }
    removed = true;
    if (remaining.length > 0 && isObject(group)) kept.push({ ...group, hooks: remaining });
  }
  if (!removed) return ok(false);
  const { [spec.event]: _gone, ...others } = hooks;
  if (kept.length > 0) {
    draft.hooks = { ...others, [spec.event]: kept };
  } else if (Object.keys(others).length > 0) {
    draft.hooks = others;
  } else {
    delete draft.hooks;
  }
  return ok(true);
}

function setKeys(draft: Json, keys: Readonly<Json> | undefined): boolean {
  let changed = false;
  for (const [key, value] of Object.entries(keys ?? {})) {
    if (Object.hasOwn(draft, key) && sameJson(draft[key], value)) continue;
    Object.defineProperty(draft, key, { value, writable: true, enumerable: true, configurable: true });
    changed = true;
  }
  return changed;
}

type Change = (draft: Json) => Result<boolean>;

function pending(read: SettingsRead, change: Change): Result<{ draft: Json; changed: boolean }> {
  const draft: Json = structuredClone(read.settings);
  const changed = change(draft);
  return changed.ok ? ok({ draft, changed: changed.value }) : changed;
}

function sameBytes(a: Buffer | null, b: Buffer | null): boolean {
  return a === null || b === null ? a === b : a.equals(b);
}

/** Check the file again: the same identity, the same bytes and a trusted `.claude` folder. */
function recheck(root: string, read: SettingsRead): Result<void> {
  if (!checkClaudeDir(root).ok) return err('CONCURRENT_CHANGE');
  const now = readUserFile(settingsPath(root), MAX_BYTES);
  if (!now.ok) return err('CONCURRENT_CHANGE');
  const unchanged = now.value === undefined
    ? read.stat === undefined
    : read.stat !== undefined && now.value.stat.dev === read.stat.dev && now.value.stat.ino === read.stat.ino &&
      sameBytes(now.value.bytes, read.bytes);
  return unchanged ? ok(undefined) : err('CONCURRENT_CHANGE');
}

function ensureClaudeDir(root: string): Result<void> {
  const dir = join(root, NAMES.claudeDir);
  const current = statPath(dir);
  if (!current.ok) return err('SETTINGS_UNTRUSTED');
  if (current.value !== undefined) return ok(undefined);
  try {
    mkdirSync(dir, NEW_DIR_MODE);
  } catch {
    return err('CONCURRENT_CHANGE');
  }
  return checkClaudeDir(root);
}

function apply(root: string, change: Change, options: SettingsOptions | undefined): Result<SettingsWrite> {
  const read = readSettings(root);
  if (!read.ok) return read;
  const next = pending(read.value, change);
  if (!next.ok) return next;
  if (!next.value.changed) return ok({ changed: false, bytes: read.value.bytes });
  const bytes = Buffer.from(`${JSON.stringify(next.value.draft, null, 2)}\n`);
  if (bytes.length > MAX_BYTES) return err('INPUT_TOO_LARGE');
  const dir = ensureClaudeDir(root);
  if (!dir.ok) return dir;
  // A replace would give the file the rights of its folder.
  if (read.value.stat !== undefined && !newFileKeepsAccess(settingsPath(root))) return err('SETTINGS_UNTRUSTED');
  const mode = read.value.stat === undefined ? NEW_FILE_MODE : Number(read.value.stat.mode & 0o777n);
  const written = replaceUserFile(settingsPath(root), bytes, mode, () => {
    options?.afterParse?.();
    return recheck(root, read.value);
  });
  if (!written.ok) return written;
  // Parse the result again. A file that does not read back as intended is an error, never a silent success.
  const after = readSettings(root);
  return after.ok && sameJson(after.value.settings, next.value.draft) && after.value.bytes?.equals(bytes) === true
    ? ok({ changed: true, bytes })
    : err('IO_ERROR');
}

/** Set keys and add hook entries. Every other key and hook entry stays. Nothing is written when nothing changes. */
export function mergeSettings(p: ProjectRef, entries: SettingsMerge, options?: SettingsOptions): Result<SettingsWrite> {
  const active = recheckProject(p);
  if (!active.ok) return active;
  return apply(p.root, draft => {
    let changed = setKeys(draft, entries.keys);
    for (const spec of entries.replaceHooks ?? []) {
      const removed = removeHook(draft, spec);
      if (!removed.ok) return removed;
      changed ||= removed.value;
    }
    for (const spec of entries.hooks ?? []) {
      const added = addHook(draft, spec);
      if (!added.ok) return added;
      changed ||= added.value;
    }
    return ok(changed);
  }, options);
}

function removeEntries(root: string, entries: SettingsRemoval, options?: SettingsOptions): Result<SettingsWrite> {
  return apply(root, draft => {
    let changed = setKeys(draft, entries.restore);
    for (const key of entries.unset ?? []) {
      if (!Object.hasOwn(draft, key)) continue;
      delete draft[key];
      changed = true;
    }
    for (const spec of entries.hooks ?? []) {
      const removed = removeHook(draft, spec);
      if (!removed.ok) return removed;
      changed ||= removed.value;
    }
    return ok(changed);
  }, options);
}

/** Restore or delete keys, and remove the hook entries that equal an entry exactly. Foreign entries stay. */
export function removeSettings(p: ProjectRef, entries: SettingsRemoval, options?: SettingsOptions): Result<SettingsWrite> {
  const active = recheckProject(p);
  return active.ok ? removeEntries(p.root, entries, options) : active;
}

/** The caller proves store absence under the install lock. Remove exact commands only. */
export function removeUnstoredHooks(root: string, hooks: readonly HookSpec[]): Result<SettingsWrite> {
  return removeEntries(root, { hooks });
}

/** The only writer of the settings file (contract 9.2). */
export const settingsFile = Object.freeze({ merge: mergeSettings, remove: removeSettings });

/** The command strings of the command hooks of one event, in file order. `doctor` reads them. */
export function listHookCommands(settings: Readonly<Json>, event: string): readonly string[] {
  const hooks = settings.hooks;
  const groups: unknown = isObject(hooks) ? hooks[event] : undefined;
  if (!Array.isArray(groups)) return [];
  const commands: string[] = [];
  for (const group of groups) {
    for (const hook of hooksOf(group)) {
      if (isObject(hook) && hook.type === 'command' && typeof hook.command === 'string') commands.push(hook.command);
    }
  }
  return commands;
}

/** Parse one settings file of any scope, with no folder check. A missing file gives `undefined`. `doctor` reads these. */
export function readSettingsFile(path: string): Result<Readonly<Json> | undefined> {
  const file = readUserFile(path, MAX_BYTES);
  if (!file.ok) return file.error.code === 'INPUT_TOO_LARGE' ? err('SETTINGS_UNPARSABLE') : file;
  if (file.value === undefined) return ok(undefined);
  return decode(file.value.bytes);
}
