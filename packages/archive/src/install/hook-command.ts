import { realpathSync } from 'node:fs';
import { isAbsolute, normalize, relative, sep } from 'node:path';
import { HOOK_EVENTS, err, ok } from '@internal/contract';
import type { HookEvent, Result } from '@internal/contract';
import { statPath } from '../fsx.js';

/** The time limit of every hook entry, in seconds (Claude Code reads the field in seconds). */
export const HOOK_TIMEOUT_SECONDS = 5;

/**
 * The same limit for the start hook in another agent, in milliseconds. Gemini CLI reads the field in milliseconds. Qwen
 * Code reads it in seconds, but a value of 1,000 or more as milliseconds, which also older versions of it do.
 */
export const AGENT_HOOK_TIMEOUT_MS = HOOK_TIMEOUT_SECONDS * 1_000;

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const UNSAFE_DISPLAY = /[\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
// The cache folder of `npx`. A path in it can vanish at any time.
const NPX_CACHE = '_npx';
const HOOK_WORD = 'hook';

/** One hook entry as the settings helper writes it. */
export interface HookSpec {
  readonly event: HookEvent;
  readonly command: string;
  readonly timeout: number;
}

/** The two absolute paths that every hook command holds: the node binary and the entry of the cli. */
export interface HookCommandParts {
  readonly node: string;
  readonly entry: string;
}

export interface HookCommandSource {
  /** The node binary that runs `init`. */
  readonly node?: string;
  /** The entry that node runs, as `process.argv[1]` reports it. */
  readonly entry: string | undefined;
}

/** Wrap a value in POSIX single quotes. A quote inside it becomes `'\''`. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function absolutePath(path: unknown): path is string {
  return typeof path === 'string' && path.length > 0 && isAbsolute(path) && normalize(path) === path && !CONTROL.test(path);
}

export function insideRoot(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Resolve the parts of the hook command. The entry is a real path outside the project root and outside an npx cache.
 * A path with a control character is refused, because it could end the settings line.
 */
export function resolveHookParts(root: string, source: HookCommandSource): Result<HookCommandParts> {
  const node = source.node ?? process.execPath;
  if (!absolutePath(node) || !absolutePath(root) || source.entry === undefined || !isAbsolute(source.entry)) return err('BAD_INPUT');
  let entry: string;
  try {
    entry = realpathSync(source.entry);
  } catch {
    return err('BAD_INPUT');
  }
  if (!absolutePath(entry) || insideRoot(root, entry) || entry.split(sep).includes(NPX_CACHE)) return err('BAD_INPUT');
  const file = statPath(entry);
  return file.ok && file.value?.isFile() ? ok({ node, entry }) : err('BAD_INPUT');
}

/** The one canonical command of an event: `'<abs node>' '<abs cli entry>' hook <event>`. */
export function hookCommand(parts: HookCommandParts, event: HookEvent): string {
  return `${shellQuote(parts.node)} ${shellQuote(parts.entry)} ${HOOK_WORD} ${event}`;
}

const QUOTED_PATH = String.raw`'((?:[^']|'\\'')*)'`;
const HOOK_PARTS = new RegExp(`^${QUOTED_PATH} ${QUOTED_PATH} ${HOOK_WORD} [A-Za-z]+$`, 'u');

/** Read the paths of an owned command in the exact format that init writes. */
export function storedHookParts(command: string, event: HookEvent): HookCommandParts | undefined {
  const parts = HOOK_PARTS.exec(command);
  const node = parts?.[1]?.replaceAll("'\\''", "'");
  const entry = parts?.[2]?.replaceAll("'\\''", "'");
  if (!absolutePath(node) || !absolutePath(entry)) return undefined;
  return hookCommand({ node, entry }, event) === command ? { node, entry } : undefined;
}

/** The start hook in another agent: the command of the event, with the key of the agent. */
export function agentHookCommand(parts: HookCommandParts, agent: string): string {
  return `${hookCommand(parts, 'SessionStart')} --agent ${agent}`;
}

/** Read the paths of a start hook of another agent, in the exact format that we write. */
export function storedAgentHookParts(command: string, agent: string): HookCommandParts | undefined {
  const tail = ` --agent ${agent}`;
  return command.endsWith(tail) ? storedHookParts(command.slice(0, -tail.length), 'SessionStart') : undefined;
}

/** The entries for the union of the events that the handler lists need. Every handler runs for every event. */
export function hookSpecs(parts: HookCommandParts): readonly HookSpec[] {
  return HOOK_EVENTS.map(event => ({ event, command: hookCommand(parts, event), timeout: HOOK_TIMEOUT_SECONDS }));
}

/**
 * A command that looks like the module hook but is not the canonical string. Ownership needs exact equality, so
 * such a command belongs to someone else, and `doctor` reports it.
 */
export function isNearMatch(command: string, parts: HookCommandParts, event: HookEvent): boolean {
  if (command === hookCommand(parts, event)) return false;
  return command.includes(parts.entry) || command.trimEnd().endsWith(` ${HOOK_WORD} ${event}`);
}

/** The parts of the hook command for this node binary and this entry. A failure is a code, never a throw. */
export function hookParts(root: string, source: HookCommandSource): Result<HookCommandParts> {
  try {
    return resolveHookParts(root, source);
  } catch {
    return err('BAD_INPUT');
  }
}

/** The quoted node and entry paths, for display on one line. */
export function resolveInstallCommand(root: string, source: HookCommandSource): Result<string> {
  const parts = hookParts(root, source);
  if (!parts.ok) return parts;
  const { node, entry } = parts.value;
  if (UNSAFE_DISPLAY.test(node) || UNSAFE_DISPLAY.test(entry)) return err('BAD_INPUT');
  return ok(`${shellQuote(node)} ${shellQuote(entry)}`);
}

/** The entries of every event for this node binary and this entry. A failure is a code, never a throw. */
export function hookEntries(root: string, source: HookCommandSource): Result<readonly HookSpec[]> {
  const parts = hookParts(root, source);
  return parts.ok ? ok(hookSpecs(parts.value)) : parts;
}
