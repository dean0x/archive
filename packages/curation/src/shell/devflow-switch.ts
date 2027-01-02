import type { BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ErrorCode, ProjectRef } from '@internal/contract';
import { DEVFLOW_CONFIG_FILE, DEVFLOW_DIR, MAX_CONFIG_BYTES, planDisable, planRestore } from '../core/devflow-config.js';
import type { CurationErrorCode, ShellResult } from '../core/errors.js';
import { withTx } from './db.js';
import type { Row, Store, StoreDeadline, WriteTx } from './db.js';
import {
  createUserFile, inspectUserChain, readUserFile, removeUserFile, replaceUserFile, syncDirectory,
} from './fsguard.js';
import type { ChainPart } from './fsguard.js';
import { GIT_TIMEOUT_MS } from './git.js';
import type { GitPort } from './git.js';
import { randomSuffix } from './guarded-file.js';
import { withStore } from './purge.js';
import type { PurgeEnv } from './purge-tx.js';
import { damaged, flag, int, optionalText, text } from './rows.js';
import { guardedWrite, readIdentity } from './store.js';
import type { WriteGuard } from './store.js';

/** The store keeps at most this many undo rows: one for each checkout that the switch changed. */
export const MAX_UNDO_ROWS = 50;
/** The command that a user runs by hand when the switch refuses. Doctor offers it. */
export const MANUAL_DISABLE = 'In devflow 3, run `devflow curation --disable`.';

const CONFIG_REL = `${DEVFLOW_DIR}/${DEVFLOW_CONFIG_FILE}`;
const CHAIN: readonly ChainPart[] = [
  { name: DEVFLOW_DIR, kind: 'directory' }, { name: DEVFLOW_CONFIG_FILE, kind: 'file' },
];
/** A config file that the switch creates is private to the user. */
const CREATED_MODE = 0o600;

/** Why the switch or the restore did not touch a checkout. Every reason is a guard that failed closed. */
export type Refusal = 'not-in-project' | 'unsafe-path' | 'tracked' | 'too-large' | 'unparsable' | 'changed';

export interface SwitchEnv extends PurgeEnv {
  readonly git: GitPort;
  /** A worker checks its grant before it changes a checkout. */
  readonly isCurrent?: () => boolean;
  /** Report a manual restore before a purge removes the undo table. */
  readonly onKept?: (project: ProjectRef, checkout: string) => void;
  /** The hex text in the name of a temporary file. The default is 8 random bytes. */
  readonly nameSuffix?: () => string;
}

export type DisableOutcome =
  | { readonly kind: 'disabled'; readonly root: string; readonly created: boolean }
  | { readonly kind: 'unchanged'; readonly reason: 'no-devflow' | 'decided' }
  | { readonly kind: 'skipped'; readonly reason: 'full' }
  /** A guard failed. The config is unchanged, and doctor offers `manual` to the user. */
  | { readonly kind: 'refused'; readonly reason: Refusal; readonly manual: typeof MANUAL_DISABLE };

export interface RestoreOutcome {
  readonly root: string;
  /** `kept` means that the restore was unsafe: the config is unchanged and the undo row stays. */
  readonly kind: 'restored' | 'removed' | 'unchanged' | 'dropped' | 'kept';
  readonly reason?: Refusal;
}

interface Seen {
  readonly root: BigIntStats;
  readonly dir: BigIntStats | undefined;
  readonly config: { readonly stat: BigIntStats; readonly bytes: Buffer } | undefined;
}
type Inspection = { readonly seen: Seen } | { readonly reason: Refusal };

function refused(reason: Refusal): Extract<DisableOutcome, { readonly kind: 'refused' }> {
  return { kind: 'refused', reason, manual: MANUAL_DISABLE };
}

function refusalOf(code: ErrorCode | CurationErrorCode): Refusal {
  switch (code) {
    case 'NOT_A_PROJECT': return 'not-in-project';
    case 'TRACKED_FILES': return 'tracked';
    case 'INPUT_TOO_LARGE': case 'CURATION_LIMIT': return 'too-large';
    case 'CURATION_SCHEMA': return 'unparsable';
    case 'CONCURRENT_CHANGE': return 'changed';
    default: return 'unsafe-path';
  }
}

type GitEnv = Pick<SwitchEnv, 'git'>;

/** The checkout that holds `cwd`, if it belongs to the git common directory of the project. */
function verifyCheckout(
  p: ProjectRef, cwd: string, env: GitEnv,
): { readonly root: string } | { readonly reason: Refusal } {
  const located = env.git.checkout(cwd, GIT_TIMEOUT_MS);
  if (!located.ok || located.value.commonDir !== join(p.root, NAMES.gitDir)) return { reason: 'not-in-project' };
  return { root: located.value.root };
}

/**
 * Guard the checkout folder, `.devflow/` and `config.json`, and only then read the config. A part must be no link
 * and owned by this user, and nobody else can write to it. The config must be absent or a regular file that git
 * does not track, under the size cap. The read uses a no-follow descriptor and checks the identity that the
 * guard saw.
 */
function inspectFolders(root: string, env: GitEnv): Inspection {
  const chain = inspectUserChain(root, CHAIN);
  if (!chain.ok) return { reason: refusalOf(chain.error.code) };
  const [top, dir, config] = chain.value;
  if (top === undefined) return { reason: 'unsafe-path' };
  if (dir === undefined) return { seen: { root: top, dir, config: undefined } };
  const tracked = env.git.isTracked(root, CONFIG_REL, GIT_TIMEOUT_MS);
  if (!tracked.ok) return { reason: 'unsafe-path' };
  if (tracked.value) return { reason: 'tracked' };
  if (config === undefined) return { seen: { root: top, dir, config: undefined } };
  const read = readUserFile(join(root, DEVFLOW_DIR, DEVFLOW_CONFIG_FILE), MAX_CONFIG_BYTES, config);
  if (!read.ok) return { reason: refusalOf(read.error.code) };
  return { seen: { root: top, dir, config: { stat: read.value.stat, bytes: read.value.bytes } } };
}

function sameIdentity(a: BigIntStats | undefined, b: BigIntStats | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino);
}

function sameSeen(a: Seen, b: Seen): boolean {
  return sameIdentity(a.root, b.root) && sameIdentity(a.dir, b.dir) && sameIdentity(a.config?.stat, b.config?.stat) &&
    (a.config === undefined ? b.config === undefined : b.config !== undefined && a.config.bytes.equals(b.config.bytes));
}

/** The whole guard again, under the lock: the checkout, the identities and the bytes must be the ones that were planned. */
function recheck(p: ProjectRef, root: string, env: GitEnv, expected: Seen): Inspection {
  const located = verifyCheckout(p, root, env);
  if ('reason' in located) return located;
  if (located.root !== root) return { reason: 'not-in-project' };
  const now = inspectFolders(root, env);
  if ('reason' in now) return now;
  return sameSeen(expected, now.seen) ? now : { reason: 'changed' };
}

/**
 * Write the config through a new temporary file in the same folder, then put it in place: a rename over the file
 * that was read, or a hard link when the file did not exist. Nothing else in the folder is written.
 */
function writeConfig(
  root: string, bytes: Uint8Array, current: Seen['config'], env: SwitchEnv,
): { readonly stat: BigIntStats } | { readonly reason: Refusal } {
  const dir = join(root, DEVFLOW_DIR);
  const target = join(dir, DEVFLOW_CONFIG_FILE);
  const temp = join(dir, `${DEVFLOW_CONFIG_FILE}.${(env.nameSuffix ?? randomSuffix)()}.tmp`);
  const mode = current === undefined ? CREATED_MODE : Number(current.stat.mode & 0o777n);
  const made = createUserFile(temp, bytes, mode, 'discard', 'sync');
  if (!made.ok) return { reason: refusalOf(made.error.code) };
  const placed = replaceUserFile(temp, made.value, target, current?.stat, bytes);
  if (!placed.ok) {
    removeUserFile(temp, made.value);
    return { reason: refusalOf(placed.error.code) };
  }
  // The new name is in place. A failed folder sync cannot undo it, and the caller must still record it.
  syncDirectory(dir);
  return { stat: made.value };
}

/** Record the intent with the identities of the folders and of the config file as they are now. Ok false: the table is full. */
function recordIntent(
  tx: WriteTx, root: string, seen: Seen, dir: BigIntStats, created: boolean, nowMs: number,
): ShellResult<boolean> {
  const known = tx.get('SELECT 1 AS known FROM devflow_undo WHERE root = ?', root) !== undefined;
  const rows = int(tx.get('SELECT count(*) AS n FROM devflow_undo') ?? {}, 'n');
  if (rows === undefined) return damaged();
  if (!known && rows >= MAX_UNDO_ROWS) return ok(false);
  tx.run(`INSERT OR REPLACE INTO devflow_undo (root, state, root_dev, root_ino, dir_dev, dir_ino, config_dev,
    config_ino, config_created, created_ms) VALUES (?, 'intent', ?, ?, ?, ?, ?, ?, ?, ?)`,
  root, seen.root.dev.toString(), seen.root.ino.toString(), dir.dev.toString(), dir.ino.toString(),
  seen.config?.stat.dev.toString() ?? null, seen.config?.stat.ino.toString() ?? null, created ? 1 : 0, nowMs);
  return ok(true);
}

function applyDisable(
  store: Store, deadline: StoreDeadline, p: ProjectRef, root: string, seen: Seen, dir: BigIntStats,
  write: { readonly bytes: Uint8Array; readonly created: boolean }, env: SwitchEnv,
): ShellResult<DisableOutcome> {
  const state = withTx(store, { mode: 'read', deadline }, tx => readIdentity(tx, store));
  if (!state.ok) return state;
  const guard: WriteGuard = { generation: state.value.generation, ...(env.isCurrent && { isCurrent: env.isCurrent }) };
  // Hold 1: the undo intent is durable before the config changes.
  const recorded = guardedWrite(store, { deadline, guard }, tx => recordIntent(tx, root, seen, dir, write.created, env.now()));
  if (!recorded.ok) return recorded;
  if (!recorded.value) return ok({ kind: 'skipped', reason: 'full' });
  // Hold 2: the final guard, the rename and the undo state share one writer transaction, as does the restore.
  return guardedWrite<DisableOutcome>(store, { deadline, guard }, tx => {
    const refuse = (reason: Refusal): ShellResult<DisableOutcome> => {
      tx.run('DELETE FROM devflow_undo WHERE root = ?', root);
      return ok(refused(reason));
    };
    const again = recheck(p, root, env, seen);
    if (env.isCurrent?.() === false) return err('NOT_ACTIVE');
    if ('reason' in again) return refuse(again.reason);
    const written = writeConfig(root, write.bytes, again.seen.config, env);
    if ('reason' in written) return refuse(written.reason);
    tx.run(`UPDATE devflow_undo SET state = 'applied', config_dev = ?, config_ino = ? WHERE root = ?`,
      written.stat.dev.toString(), written.stat.ino.toString(), root);
    return ok({ kind: 'disabled', root, created: write.created });
  });
}

/** An outcome that the plan alone can reach: no file or row was changed. */
type Settled = Exclude<DisableOutcome, { readonly kind: 'disabled' | 'skipped' }>;

type Planned =
  | { readonly outcome: Settled }
  | {
    readonly root: string;
    readonly seen: Seen;
    readonly dir: BigIntStats;
    readonly write: { readonly bytes: Uint8Array; readonly created: boolean };
  };

/** The read-only half of the switch: every guard, the read of the config and the plan. It changes nothing. */
function planSwitch(p: ProjectRef, startDir: string, env: GitEnv): Planned {
  const located = verifyCheckout(p, startDir, env);
  if ('reason' in located) return { outcome: refused(located.reason) };
  const inspected = inspectFolders(located.root, env);
  if ('reason' in inspected) return { outcome: refused(inspected.reason) };
  const { seen } = inspected;
  const { dir } = seen;
  if (dir === undefined) return { outcome: { kind: 'unchanged', reason: 'no-devflow' } };
  const plan = planDisable(seen.config?.bytes ?? null);
  if (!plan.ok) return { outcome: refused(refusalOf(plan.error.code)) };
  if (plan.value.kind === 'none') return { outcome: { kind: 'unchanged', reason: 'decided' } };
  return { root: located.root, seen, dir, write: plan.value };
}

/** What `disableDevflow` would find now. `ready` means that it would turn devflow curation off. */
export type SwitchCheck = Settled | { readonly kind: 'ready' };

/**
 * Run every guard of the switch for the checkout that holds `startDir`, and change nothing: no file, no store row.
 * Doctor uses it to tell the user whether the switch can run and to offer the manual command when a guard fails.
 */
export function checkDevflow(p: ProjectRef, startDir: string, env: Pick<SwitchEnv, 'archive' | 'git'>): ShellResult<SwitchCheck> {
  const trusted = env.archive.guardPath(p, NAMES.dataDir, 'read');
  if (!trusted.ok) return trusted;
  const planned = planSwitch(p, startDir, env);
  return ok('outcome' in planned ? planned.outcome : { kind: 'ready' });
}

/**
 * Turn devflow curation off for the checkout that holds `startDir` (the value of `CLAUDE_PROJECT_DIR`, passed in
 * by the caller). The checkout must belong to the git common directory of the project, so a linked worktree and a
 * start in a subfolder change only their own checkout. Nothing changes unless `.devflow/` exists and its config
 * is a safe, untracked file with no `features.curation` key. A guard that fails closed returns `refused` and
 * leaves every file as it was. A busy store returns `LOCK_BUSY` and a full undo table returns `skipped`: the caller
 * retries later. The file `.devflow/project.json` is never opened.
 */
export function disableDevflow(p: ProjectRef, startDir: string, env: SwitchEnv): ShellResult<DisableOutcome> {
  const trusted = env.archive.guardPath(p, NAMES.dataDir, 'read');
  if (!trusted.ok) return trusted;
  const planned = planSwitch(p, startDir, env);
  if ('outcome' in planned) return ok(planned.outcome);
  const { root, seen, dir, write } = planned;
  return withStore(p, env, (store, deadline) => applyDisable(store, deadline, p, root, seen, dir, write, env));
}

function sameRecorded(dev: string | undefined, ino: string | undefined, stat: BigIntStats | undefined): boolean {
  return stat !== undefined && dev === stat.dev.toString() && ino === stat.ino.toString();
}

function restoreRow(tx: WriteTx, p: ProjectRef, root: string, env: SwitchEnv): ShellResult<RestoreOutcome> {
  const row: Row | undefined = tx.get(`SELECT state, root_dev, root_ino, dir_dev, dir_ino, config_dev, config_ino,
    config_created FROM devflow_undo WHERE root = ?`, root);
  if (row === undefined) return ok({ root, kind: 'unchanged' });
  const drop = (kind: RestoreOutcome['kind']): ShellResult<RestoreOutcome> => {
    tx.run('DELETE FROM devflow_undo WHERE root = ?', root);
    return ok({ root, kind });
  };
  const kept = (reason: Refusal): ShellResult<RestoreOutcome> => ok({ root, kind: 'kept', reason });
  // An intent never proves that the switch wrote the file, so it never removes anything.
  if (row.state === 'intent') return drop('dropped');
  const created = flag(row, 'config_created');
  const rootDev = text(row, 'root_dev');
  const rootIno = text(row, 'root_ino');
  const dirDev = text(row, 'dir_dev');
  const dirIno = text(row, 'dir_ino');
  const configDev = optionalText(row, 'config_dev');
  const configIno = optionalText(row, 'config_ino');
  if (created === undefined || rootDev === undefined || rootIno === undefined || dirDev === undefined ||
    dirIno === undefined || configDev === undefined || configIno === undefined) {
    return damaged();
  }
  const located = verifyCheckout(p, root, env);
  if ('reason' in located) return kept(located.reason);
  if (located.root !== root) return kept('not-in-project');
  const inspected = inspectFolders(root, env);
  if ('reason' in inspected) return kept(inspected.reason);
  const { seen } = inspected;
  if (!sameRecorded(rootDev, rootIno, seen.root) || !sameRecorded(dirDev, dirIno, seen.dir)) return kept('changed');
  if (seen.config === undefined) return drop('unchanged');
  if (!sameRecorded(configDev ?? undefined, configIno ?? undefined, seen.config.stat)) return kept('changed');
  const plan = planRestore(seen.config.bytes, created);
  if (!plan.ok) return kept(refusalOf(plan.error.code));
  const step = plan.value;
  switch (step.kind) {
    case 'none':
      return drop('unchanged');
    case 'write': {
      const written = writeConfig(root, step.bytes, seen.config, env);
      return 'reason' in written ? kept(written.reason) : drop('restored');
    }
    case 'remove': {
      const removed = removeUserFile(join(root, DEVFLOW_DIR, DEVFLOW_CONFIG_FILE), seen.config.stat);
      if (!removed.ok) return kept(refusalOf(removed.error.code));
      syncDirectory(join(root, DEVFLOW_DIR));
      return drop('removed');
    }
    default: {
      const exhaustive: never = step;
      return exhaustive;
    }
  }
}

/**
 * Undo what the switch did, for every checkout in the undo table (at most 50), one writer transaction for each.
 * Each restore repeats every guard of the switch and checks the recorded folder and file identities. It removes
 * only the key that the switch wrote, or a file that holds that key alone. A user change stays, and so does an
 * undo row when the restore is unsafe: the outcome is `kept` with a reason. A file that this module only meant to
 * change (an `intent` row) is never touched. It runs for a disabled identity: uninstall calls it.
 */
export function restoreDevflow(p: ProjectRef, env: SwitchEnv): ShellResult<readonly RestoreOutcome[]> {
  const trusted = env.archive.guardPath(p, NAMES.dataDir, 'read');
  if (!trusted.ok) return trusted;
  return withStore(p, env, (store, deadline) => {
    const state = withTx(store, { mode: 'read', deadline }, tx => {
      const identity = readIdentity(tx, store);
      if (!identity.ok) return identity;
      const rows = tx.all('SELECT root FROM devflow_undo ORDER BY root LIMIT ?', MAX_UNDO_ROWS + 1);
      const roots = rows.map(row => text(row, 'root'));
      if (rows.length > MAX_UNDO_ROWS || roots.some(root => root === undefined)) return damaged();
      return ok({ generation: identity.value.generation, roots: roots.filter(root => root !== undefined) });
    });
    if (!state.ok) return state;
    const guard: WriteGuard = { generation: state.value.generation, allowDisabled: true };
    const outcomes: RestoreOutcome[] = [];
    for (const root of state.value.roots) {
      const done = guardedWrite(store, { deadline, guard }, tx => restoreRow(tx, p, root, env));
      if (!done.ok) return done;
      if (done.value.kind === 'kept') env.onKept?.(p, root);
      outcomes.push(done.value);
    }
    return ok(outcomes);
  });
}
