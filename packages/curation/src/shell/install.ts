import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import type { ShellResult } from '../core/errors.js';
import { INSTALL_RECORD_NAME, encodeInstallRecord, parseInstallRecord, sameExecutable } from '../core/install.js';
import type { InstallRecord } from '../core/install.js';
import { closeStore, createStore, withTx } from './db.js';
import type { Store, StoreDeadline, WriteTx } from './db.js';
import { disableDevflow, restoreDevflow } from './devflow-switch.js';
import type { SwitchEnv } from './devflow-switch.js';
import { executableIdentity, locateClaude, resolveLauncher } from './executable.js';
import { GIT_TIMEOUT_MS } from './git.js';
import { refreshIndexFile, removeIndexFile } from './index-file.js';
import { readLegacyLedger } from './legacy-ledger.js';
import { needsIndexRefresh } from './loader.js';
import type { ArchivePort } from './ports.js';
import { withStore } from './purge.js';
import { callDeadline } from './purge-tx.js';
import { guardedWrite, readIdentity, writeOp } from './store.js';
import type { StoreIdentity } from './store.js';

/** The environment that a call reads. The default binding is `process.env`; tests pass their own. */
export type EnvMap = Readonly<Record<string, string | undefined>>;

export interface InstallDeps extends SwitchEnv {
  readonly archive: Pick<ArchivePort, 'guardPath' | 'readAnchorSibling' | 'scanSecrets' | 'writeAnchorSibling'>;
  /** Only the search path is read from it. */
  readonly env: () => EnvMap;
  /** The working folder of `init`. The devflow switch runs for the checkout that holds it. */
  readonly cwd: () => string;
}

export interface RecordDeps {
  readonly archive: Pick<ArchivePort, 'readAnchorSibling'>;
}

/** What an install changed. Each part says `unchanged` when the call wrote nothing there. */
export interface InstallOutcome {
  readonly store: 'created' | 'unchanged' | 'reactivated';
  readonly record: 'written' | 'unchanged';
}

type StoreStep = 'create' | 'keep' | 'reactivate';

/** The record bytes, or undefined when none exists. No anchor, or a record that fails the archive checks, refuses. */
function readRecord(p: ProjectRef, deps: RecordDeps): Result<Uint8Array | undefined> {
  const read = deps.archive.readAnchorSibling(p, INSTALL_RECORD_NAME);
  if (read.ok) return ok(read.value);
  return read.error.code === 'NOT_FOUND' ? ok(undefined) : read;
}

/** Read only: what the store needs. An absent store is created, a disabled one is reactivated, and any refusal passes. */
function planStore(p: ProjectRef, deps: InstallDeps): ShellResult<StoreStep> {
  const identity = withStore(p, deps, (store, deadline) => withTx(store, { mode: 'read', deadline }, tx => readIdentity(tx, store)), 'read');
  if (identity.ok) return ok(identity.value.enabled ? 'keep' : 'reactivate');
  return identity.error.code === 'NOT_FOUND' ? ok('create') : identity;
}

function reactivate(store: Store, deadline: StoreDeadline, nowMs: number): ShellResult<void> {
  const state = withTx(store, { mode: 'read', deadline }, tx => readIdentity(tx, store));
  if (!state.ok) return state;
  const guard = { generation: state.value.generation, allowDisabled: true };
  return guardedWrite(store, { deadline, guard }, (tx, identity) => {
    if (identity.enabled) return ok(undefined);
    tx.run('UPDATE identity SET enabled = 1, generation = generation + 1 WHERE id = 1');
    writeOp(tx, nowMs, identity.revision + 1, { op: 'reactivate' });
    return ok(undefined);
  });
}

function applyStore(p: ProjectRef, step: StoreStep, deps: InstallDeps): ShellResult<InstallOutcome['store']> {
  switch (step) {
    case 'keep':
      return ok('unchanged');
    case 'create': {
      const created = createStore(p, { deadline: callDeadline(deps), archive: deps.archive, stages: deps.stages });
      if (!created.ok) return created;
      closeStore(created.value);
      return ok('created');
    }
    case 'reactivate': {
      const done = withStore(p, deps, (store, deadline) => reactivate(store, deadline, deps.now()));
      return done.ok ? ok('reactivated') : done;
    }
    default: {
      const exhaustive: never = step;
      return exhaustive;
    }
  }
}

/**
 * Install curation for a project. Every check runs before the first change: the git anchor (a non-git folder
 * refuses with `NO_ANCHOR` and gets no store), the `claude` file on the search path, and the state of the store.
 * A foreign, unknown or unsafe store, including an empty database file that this module cannot prove it made,
 * refuses and stays as it is. Then the store is created, or reactivated with a higher generation, or kept; an enabled
 * store of this project is not touched. The record of the executable is written last and only when its bytes
 * differ, so a later call finishes an install that stopped before the record. No credential file is read.
 * When the install is complete, check the old ledger before the devflow switch. A ledger error leaves the config
 * as it was. Doctor reports the error. A switch that refuses or fails does not fail the install.
 */
export function install(p: ProjectRef, deps: InstallDeps): ShellResult<InstallOutcome> {
  const existing = readRecord(p, deps);
  if (!existing.ok) return existing;
  const executable = locateClaude(p, deps.env().PATH);
  if (!executable.ok) return executable;
  const step = planStore(p, deps);
  if (!step.ok) return step;
  const store = applyStore(p, step.value, deps);
  if (!store.ok) return store;
  const bytes = encodeInstallRecord(executable.value);
  const matching = existing.value !== undefined && Buffer.from(existing.value).equals(Buffer.from(bytes));
  if (!matching) {
    const written = deps.archive.writeAnchorSibling(p, INSTALL_RECORD_NAME, bytes);
    if (!written.ok) return written;
  }
  if (needsIndexRefresh(p, deps.archive)) {
    const refreshed = withStore(p, deps, (opened, deadline) => refreshIndexFile(opened, deps, deadline));
    if (!refreshed.ok) return refreshed;
  }
  const cwd = deps.cwd();
  if (readLegacyLedger(p, cwd, { git: deps.git, timeoutMs: GIT_TIMEOUT_MS }).ok) disableDevflow(p, cwd, deps);
  return ok({ store: store.value, record: matching ? 'unchanged' : 'written' });
}

/**
 * Check the install record before every version probe or launch. If it names a launcher, check its current target.
 * Otherwise, the executable must match the stored path, device and inode. A file system can reuse a deleted inode.
 * The type, owner and mode checks still apply in both cases.
 */
export function validateExecutable(p: ProjectRef, deps: RecordDeps): Result<InstallRecord> {
  const bytes = readRecord(p, deps);
  if (!bytes.ok) return bytes;
  if (bytes.value === undefined) return err('NOT_FOUND');
  const recorded = parseInstallRecord(bytes.value);
  if (!recorded.ok) return recorded;
  const { launcher, path } = recorded.value;
  if (launcher !== undefined) return resolveLauncher(p, launcher);
  const current = executableIdentity(p, path);
  if (!current.ok) return current;
  return sameExecutable(recorded.value, current.value) ? recorded : err('UNTRUSTED_FILE');
}

/**
 * Take every claim and every unused model slot away. An enabled identity is disabled and its generation rises, so
 * a worker that still runs finds its commit stale. A disabled identity keeps its generation. The caller holds the
 * writer transaction.
 */
export function revoke(tx: WriteTx, identity: StoreIdentity, nowMs: number): void {
  // A statement with a condition writes no page when it matches no row, so a second call leaves the file as it is.
  tx.run('DELETE FROM claims WHERE id = 1');
  tx.run(`UPDATE slots SET state = 'freed' WHERE state = 'reserved'`);
  if (!identity.enabled) return;
  tx.run('UPDATE identity SET enabled = 0, generation = generation + 1 WHERE id = 1');
  writeOp(tx, nowMs, identity.revision + 1, { op: 'uninstall' });
}

function disable(store: Store, deadline: StoreDeadline, nowMs: number): ShellResult<void> {
  const state = withTx(store, { mode: 'read', deadline }, tx => readIdentity(tx, store));
  if (!state.ok) return state;
  const guard = { generation: state.value.generation, allowDisabled: true };
  return guardedWrite(store, { deadline, guard }, (tx, identity) => {
    revoke(tx, identity, nowMs);
    return ok(undefined);
  });
}

/**
 * Uninstall curation. The identity is disabled and its generation rises, the claim and the unused slots go, the index
 * file of the hook path is removed, and then the guarded devflow restore runs. Items, history and skills stay. A
 * project with no store has nothing to disable. A store that fails its checks refuses and stays as it is. An index
 * file that cannot be removed fails the uninstall, because a hook would still load it. A restore that its guards
 * refuse keeps its undo row and does not fail the uninstall. A worker that still runs is not stopped: its claim is
 * gone and its commit is stale.
 */
export function uninstall(p: ProjectRef, deps: SwitchEnv): ShellResult<void> {
  const disabled = withStore(p, deps, (store, deadline) => disable(store, deadline, deps.now()));
  if (!disabled.ok && disabled.error.code !== 'NOT_FOUND') return disabled;
  const removed = removeIndexFile(p, deps.archive);
  if (!removed.ok || !disabled.ok) return removed;
  const restored = restoreDevflow(p, deps);
  return restored.ok ? ok(undefined) : restored;
}
