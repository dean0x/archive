import { randomBytes } from 'node:crypto';
import { readSync, renameSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { NAMES, err, ok, parseCheckout, parseJson, parseQueueItem, parseQueueName } from '@internal/contract';
import type { AgentId, Checkout, HookEvent, ProjectRef, QueueItem, Result, SessionId } from '@internal/contract';
import {
  createPrivate, createPrivateUnsynced, inspectPrivate, listPrivateDir, makePrivateDir, readPrivate, removePrivate, sameFile,
  sameFileVersion, statPath, withSourceHandle, writePrivateUnsynced,
} from '../fsx.js';
import { archivePath, checkWriterFiles, guardPath, storePath } from '../guards.js';
import { HOOK_FILE_WAIT_MS, system, whileBusy } from '../system.js';
import type { BusyRules } from '../system.js';

/** The queue holds about this many items. The bound is soft (contract 9.1b). */
export const QUEUE_BOUND = 5_000;
/** An item is at most this big, so the full queue stays under 5 MB. */
export const ITEM_MAX_BYTES = 1_024;
export const TEMP_MAX_AGE_MS = 60 * 60 * 1_000;

const WALK_LEVELS = 64;
const GIT_FILE_MAX_BYTES = 4_096;
const LISTING_SLACK = 1_024;
const TIME_DIGITS = 16;
const QUEUE_PATH = archivePath(NAMES.queueDir);
const GITDIR_PREFIX = 'gitdir: ';

export interface WorkInput {
  readonly event: HookEvent;
  readonly sessionId: SessionId;
  readonly agentId: AgentId | null;
  readonly checkout: Checkout;
}

export interface EnqueueOptions {
  /** The soft bound. A test passes a small one. */
  readonly bound?: number;
  readonly clock?: () => number;
  readonly rules?: BusyRules;
}

export type Enqueued = 'queued' | 'overflow';

const queuePath = (name: string): string => join(QUEUE_PATH, name);

function guarded(p: Pick<ProjectRef, 'root'>, name: string, mode: 'read' | 'write'): Result<string> {
  const path = queuePath(name);
  const guard = guardPath(p, path, mode);
  return guard.ok ? ok(storePath(p, path)) : guard;
}

/** Create a flag file. A flag that exists already is the same flag. */
function raiseFlag(p: ProjectRef, name: string): Result<void> {
  const path = guarded(p, name, 'write');
  if (!path.ok) return path;
  const made = createPrivate(path.value, '');
  return made.ok || made.error.code === 'CONCURRENT_CHANGE' ? ok(undefined) : made;
}

function queueIsFull(p: ProjectRef, bound: number): Result<boolean> {
  const names = listPrivateDir(storePath(p, QUEUE_PATH), bound + LISTING_SLACK);
  if (!names.ok) return names.error.code === 'INPUT_TOO_LARGE' ? ok(true) : names;
  return ok(names.value.filter(name => !name.startsWith('.')).length >= bound);
}

function itemName(clock: number, random: string): string {
  return `${String(clock).padStart(TIME_DIGITS, '0')}-${random}${NAMES.jsonSuffix}`;
}

/** The write that `enqueue` still has to do after its checks: the overflow flag, or one item through a temp name. */
type EnqueuePlan =
  | { readonly kind: 'overflow'; readonly flag: string }
  | { readonly kind: 'item'; readonly bytes: string; readonly temp: string; readonly target: string };

/**
 * The checks and the names of one enqueue, with no write to a queue item. The writer files are checked first. A full
 * queue gets no item: the plan is to raise the overflow flag instead.
 */
function planEnqueue(p: ProjectRef, input: WorkInput, options: EnqueueOptions = {}): Result<EnqueuePlan> {
  const bound = options.bound ?? QUEUE_BOUND;
  if (!Number.isSafeInteger(bound) || bound < 1) return err('BAD_INPUT');
  const files = checkWriterFiles(p);
  if (!files.ok) return files;
  const folder = guarded(p, '', 'write');
  if (!folder.ok) return folder;
  const made = makePrivateDir(folder.value);
  if (!made.ok) return made;
  const full = queueIsFull(p, bound);
  if (!full.ok) return full;
  if (full.value) {
    const flag = guarded(p, NAMES.queueOverflow, 'write');
    return flag.ok ? ok({ kind: 'overflow', flag: flag.value }) : flag;
  }

  const now = (options.clock ?? Date.now)();
  const item = parseQueueItem({
    v: 1, event: input.event, session_id: input.sessionId, agent_id: input.agentId, checkout: input.checkout,
    at: new Date(now).toISOString(),
  });
  if (!item.ok) return item;
  const bytes = `${JSON.stringify(item.value)}\n`;
  if (Buffer.byteLength(bytes) > ITEM_MAX_BYTES) return err('INPUT_TOO_LARGE');
  const random = randomBytes(9).toString('base64url');
  const temp = guarded(p, `${NAMES.queueTempPrefix}${random}`, 'write');
  if (!temp.ok) return temp;
  const name = itemName(now, random);
  const target = parseQueueName(name).ok ? guarded(p, name, 'write') : err('INTERNAL');
  return target.ok ? ok({ kind: 'item', bytes, temp: temp.value, target: target.value }) : target;
}

function moveQueued(
  p: ProjectRef, from: string, to: string, expected: BigIntStats, rules: BusyRules, end?: number,
): Result<void> {
  let previous: BigIntStats | undefined;
  let keep = false;
  try {
    return whileBusy(() => {
      if (rules.busyLimitMs > 0) {
        for (const path of [from, to]) {
          const safe = guarded(p, basename(path), 'write');
          if (!safe.ok) return safe;
        }
        const source = inspectPrivate(from, 'file');
        if (!source.ok) return source;
        if (previous !== undefined && !sameFileVersion(source.value, previous)) {
          keep = true;
          return err('CONCURRENT_CHANGE');
        }
        const target = inspectPrivate(to, 'file');
        if (!target.ok) return target;
        if (!sameFile(source.value, expected).value || target.value !== undefined) return err('CONCURRENT_CHANGE');
        previous = source.value;
      }
      renameSync(from, to);
      keep = true;
      return ok(undefined);
    }, end === undefined ? undefined : end - performance.now(), rules);
  } catch {
    return err('IO_ERROR');
  } finally {
    if (!keep && end !== undefined) {
      removePrivate(from, rules.busyLimitMs > 0 ? { expected, limitMs: end - performance.now(), rules } : undefined);
    }
  }
}

/**
 * The hook parent writes one work item (contract 9.1b): ids only, no path, no cwd, no text. The checks and the folder
 * come first (`planEnqueue`). The item goes to a temp name, then is renamed, so the worker never sees a partial item.
 * The worker syncs the item and its folder. The parent never takes the lock.
 */
export function enqueue(p: ProjectRef, input: WorkInput, options: EnqueueOptions = {}): Result<Enqueued> {
  const plan = planEnqueue(p, input, options);
  if (!plan.ok) return plan;
  if (plan.value.kind === 'overflow') {
    const made = createPrivateUnsynced(plan.value.flag, '');
    return made.ok || made.error.code === 'CONCURRENT_CHANGE' ? ok('overflow') : made;
  }
  const { bytes, temp, target } = plan.value;
  const written = writePrivateUnsynced(temp, bytes);
  if (!written.ok) return written;
  const rules = options.rules ?? system;
  const moved = moveQueued(p, temp, target, written.value, rules, performance.now() + HOOK_FILE_WAIT_MS);
  return moved.ok ? ok('queued') : moved;
}

function gitEntry(folder: string): Result<'directory' | 'file' | undefined> {
  const stat = statPath(join(folder, NAMES.gitDir));
  if (!stat.ok) return stat;
  if (stat.value === undefined) return ok(undefined);
  if (stat.value.isDirectory()) return ok('directory');
  return stat.value.isFile() ? ok('file') : err('UNTRUSTED_FILE');
}

/** `gitdir: <git common dir>/worktrees/<name>` gives the checkout `l:<name>`. Anything else gives null. */
function linkedCheckout(folder: string): Checkout {
  const text = withSourceHandle(join(folder, NAMES.gitDir), (fd, stat) => {
    if (stat.size > BigInt(GIT_FILE_MAX_BYTES)) return err('INPUT_TOO_LARGE');
    const bytes = Buffer.allocUnsafe(Number(stat.size));
    return readSync(fd, bytes, 0, bytes.length, 0) === bytes.length ? ok(bytes.toString('utf8')) : err('CONCURRENT_CHANGE');
  });
  if (!text.ok) return null;
  const line = text.value.split('\n', 1)[0] ?? '';
  if (!line.startsWith(GITDIR_PREFIX)) return null;
  const target = line.slice(GITDIR_PREFIX.length).trim();
  if (target === '') return null;
  const path = isAbsolute(target) ? normalize(target) : resolve(folder, target);
  const checkout = parseCheckout(`l:${basename(path)}`);
  const linked = basename(dirname(path)) === NAMES.gitWorktreesDir;
  return linked && checkout.ok ? checkout.value : null;
}

/**
 * Name the checkout of the folder in `CLAUDE_PROJECT_DIR` without a path. The walk goes up at most 64 levels to the
 * first folder with a `.git` entry and reads only that entry: a folder gives `p`, a link file gives `l:<name>`.
 */
export function deriveCheckout(start: string | undefined): Checkout {
  if (start === undefined || !isAbsolute(start) || normalize(start) !== start) return null;
  let folder = start;
  for (let level = 0; level < WALK_LEVELS; level += 1) {
    const entry = gitEntry(folder);
    if (!entry.ok) return null;
    if (entry.value === 'directory') return 'p';
    if (entry.value === 'file') return linkedCheckout(folder);
    const parent = dirname(folder);
    if (parent === folder) return null;
    folder = parent;
  }
  return null;
}

export interface QueueListing {
  /** Valid item names, oldest first. */
  readonly items: readonly string[];
  /** Names that are not dot names and not item names. The worker drops them. */
  readonly stray: readonly string[];
  readonly temps: readonly string[];
  readonly overflow: boolean;
  readonly claimed: boolean;
}

/** The time in the name of an item: when its hook queued it. */
export function timeOf(name: string): number {
  return Number(name.slice(0, name.indexOf('-')));
}

/** True if the item is at most this old. A time that far in the future is past the limit too. */
export function isYoungerThan(name: string, limitMs: number): boolean {
  return Math.abs(Date.now() - timeOf(name)) <= limitMs;
}

/** One readdir. The worker lists only names that do not start with a dot, plus the dot names that it owns. */
export function listQueue(p: ProjectRef, bound: number = QUEUE_BOUND): Result<QueueListing> {
  const files = checkWriterFiles(p);
  if (!files.ok) return files;
  const names = listPrivateDir(storePath(p, QUEUE_PATH), bound + LISTING_SLACK);
  if (!names.ok) return names;
  const items: string[] = [];
  const stray: string[] = [];
  const temps: string[] = [];
  for (const name of names.value) {
    if (name.startsWith(NAMES.queueTempPrefix)) temps.push(name);
    else if (!name.startsWith('.')) (parseQueueName(name).ok ? items : stray).push(name);
  }
  items.sort((a, b) => timeOf(a) - timeOf(b) || (a < b ? -1 : Number(a > b)));
  return ok({
    items, stray, temps,
    overflow: names.value.includes(NAMES.queueOverflow), claimed: names.value.includes(NAMES.queueOverflowClaimed),
  });
}

/** True if the queue folder has a name that gives work. A missing folder has none. */
export function queueHasWork(p: ProjectRef, bound: number = QUEUE_BOUND): Result<boolean> {
  const listing = listQueue(p, bound);
  if (!listing.ok) return listing.error.code === 'NOT_FOUND' ? ok(false) : listing;
  const { items, stray, overflow, claimed } = listing.value;
  return ok(items.length > 0 || stray.length > 0 || overflow || claimed);
}

/** Read one item by name. An extra key, a bad version or a bad id gives `BAD_INPUT`. */
export function readQueueItem(p: ProjectRef, name: string): Result<QueueItem> {
  const parsed = parseQueueName(name);
  if (!parsed.ok) return parsed;
  const path = guarded(p, name, 'read');
  if (!path.ok) return path;
  const bytes = readPrivate(path.value, ITEM_MAX_BYTES);
  if (!bytes.ok) return bytes;
  const text = bytes.value.toString('utf8');
  const json = parseJson(text.endsWith('\n') ? text.slice(0, -1) : text);
  return json.ok ? parseQueueItem(json.value) : json;
}

/** Call under the main lock, after the outcome of each item is durable. A name that is absent is already removed. */
export function removeQueueEntries(p: ProjectRef, names: readonly string[]): Result<number> {
  let removed = 0;
  for (const name of names) {
    const path = guarded(p, name, 'write');
    if (!path.ok) return path;
    const stat = inspectPrivate(path.value, 'file');
    if (!stat.ok) return stat;
    if (stat.value === undefined) continue;
    const gone = removePrivate(path.value);
    if (!gone.ok) return gone;
    removed += 1;
  }
  return ok(removed);
}

/** Call under the main lock. A temp item older than one hour belongs to a parent that died. */
export function removeStaleTemps(p: ProjectRef, temps: readonly string[], nowMs: number): Result<number> {
  const stale: string[] = [];
  for (const name of temps) {
    const path = guarded(p, name, 'write');
    if (!path.ok) return path;
    const stat = inspectPrivate(path.value, 'file');
    if (!stat.ok) return stat;
    if (stat.value !== undefined && nowMs - Number(stat.value.mtimeMs) > TEMP_MAX_AGE_MS) stale.push(name);
  }
  return removeQueueEntries(p, stale);
}

/** Make the overflow flag. The worker does it when it finds the queue over its bound. */
export function raiseOverflow(p: ProjectRef): Result<void> {
  return raiseFlag(p, NAMES.queueOverflow);
}

/**
 * Call under the main lock. Claim the flag by a rename of `.overflow` to `.overflow-claimed`. A claimed flag that
 * exists already is a pass to continue. A new `.overflow` that appears later stays for the next pass.
 */
export function claimOverflow(p: ProjectRef): Result<'claimed' | 'continuing' | 'none'> {
  const claimed = guarded(p, NAMES.queueOverflowClaimed, 'write');
  const flag = guarded(p, NAMES.queueOverflow, 'write');
  if (!claimed.ok) return claimed;
  if (!flag.ok) return flag;
  const existing = inspectPrivate(claimed.value, 'file');
  if (!existing.ok) return existing;
  if (existing.value !== undefined) return ok('continuing');
  const raised = inspectPrivate(flag.value, 'file');
  if (!raised.ok) return raised;
  if (raised.value === undefined) return ok('none');
  const moved = moveQueued(p, flag.value, claimed.value, raised.value, system);
  return moved.ok ? ok('claimed') : moved;
}

/** Call under the main lock, after the last page of every folder. */
export function releaseOverflow(p: ProjectRef): Result<void> {
  const claimed = guarded(p, NAMES.queueOverflowClaimed, 'write');
  return claimed.ok ? removePrivate(claimed.value) : claimed;
}
