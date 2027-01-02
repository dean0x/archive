import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import type { ShellResult } from '../core/errors.js';
import { INSTALL_RECORD_NAME, parseInstallRecord } from '../core/install.js';
import type { InstallRecord } from '../core/install.js';
import { parseCuratorModel } from '../core/model.js';
import type { RunnerAgent } from '../core/runner-record.js';
import { RUNNERS, runnerOf } from '../core/runners.js';
import type { Runner } from '../core/runners.js';
import { closeStore, createStore, withTx } from './db.js';
import type { Store, StoreDeadline, UpgradeContext, WriteTx } from './db.js';
import { disableDevflow, restoreDevflow } from './devflow-switch.js';
import type { SwitchEnv } from './devflow-switch.js';
import { checkRecorded, locateProgram, programMissing } from './executable.js';
import { GIT_TIMEOUT_MS } from './git.js';
import { refreshIndexFile, removeIndexFile } from './index-file.js';
import { readLegacyLedger } from './legacy-ledger.js';
import { needsIndexRefresh } from './loader.js';
import type { ArchivePort } from './ports.js';
import { withStore } from './purge.js';
import { callDeadline } from './purge-tx.js';
import { applyChange, isApplied, openChange, programChange, readRunnerState } from './runner-choice.js';
import type { RecordChange } from './runner-choice.js';
import { guardedWrite, readIdentity, setRunnerWait, writeOp } from './store.js';
import type { StoreIdentity } from './store.js';

/** The environment that a call reads. The default binding is `process.env`; tests pass their own. */
export type EnvMap = Readonly<Record<string, string | undefined>>;

export interface InstallDeps extends SwitchEnv {
  readonly upgrade?: UpgradeContext;
  readonly archive: Pick<ArchivePort,
    'guardPath' | 'projectFolders' | 'readAnchorSibling' | 'removeAnchorSibling' | 'scanSecrets' | 'writeAnchorSibling'>;
  /** The search path and the consent file variable are read from it. */
  readonly env: () => EnvMap;
  /** The working folder of `init`. The devflow switch runs for the checkout that holds it. */
  readonly cwd: () => string;
  /** The table of the programs. The default is `RUNNERS`. */
  readonly runners?: readonly Runner[] | undefined;
}

/** A runner that a user names. Only this changes a runner that is set. */
export interface RunnerChoice {
  readonly agent: string;
  /** The provider of the model, which Pi needs. */
  readonly provider?: string | undefined;
}

export interface RecordDeps {
  readonly archive: Pick<ArchivePort, 'projectFolders' | 'readAnchorSibling'>;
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

/** Check what the store needs. A writer checks the identity again if SQLite must recover the store first. */
function planStore(p: ProjectRef, deps: InstallDeps): ShellResult<StoreStep> {
  const read = (store: Store, deadline: StoreDeadline) => withTx(store, { mode: 'read', deadline }, tx => readIdentity(tx, store));
  const inspected = withStore(p, deps, read, 'read');
  const identity = !inspected.ok && inspected.error.code === 'CURATION_STORE_JOURNAL'
    ? withStore(p, deps, read) : inspected;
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

/** A provider belongs to Pi only, and Pi has no use without one. */
function providerFits(agent: RunnerAgent, provider: string | undefined): boolean {
  return agent === 'pi' ? parseCuratorModel(provider).ok : provider === undefined;
}

/**
 * The program of the runner with this name, on the search path. It needs only the root of the project and writes
 * nothing. A name with no row is `BAD_INPUT`.
 */
export function findRunner(
  p: Pick<ProjectRef, 'root'>, deps: Pick<InstallDeps, 'archive' | 'env' | 'runners'>, agent: string,
): ShellResult<InstallRecord> {
  const row = runnerOf(agent, deps.runners);
  return row === undefined ? err('BAD_INPUT') : locateProgram(p, deps.archive, row.program, deps.env());
}

function planChoice(p: ProjectRef, deps: InstallDeps, choice: RunnerChoice, managed: boolean): ShellResult<RecordChange> {
  const row = runnerOf(choice.agent, deps.runners);
  if (row === undefined || !providerFits(row.agent, choice.provider) || (managed && row.agent !== 'claude-code')) {
    return err('BAD_INPUT');
  }
  const found = findRunner(p, deps, row.agent);
  return found.ok ? ok(programChange(row.agent, found.value, choice.provider)) : found;
}

/** A fixed runner stays. Its program is found again, and a program that is gone keeps its record. */
function planFixed(p: ProjectRef, deps: InstallDeps, agent: RunnerAgent, provider: string | undefined): ShellResult<RecordChange | undefined> {
  const row = runnerOf(agent, deps.runners);
  if (row === undefined) return ok(undefined);
  const found = locateProgram(p, deps.archive, row.program, deps.env());
  if (!found.ok) return programMissing(found.error.code) ? ok(undefined) : found;
  return ok(programChange(agent, found.value, provider));
}

/**
 * With no runner: the first program that can be chosen by itself and is there, in table order. When none is there, the
 * names of these programs, from which the worker chooses later.
 */
function planFirst(p: ProjectRef, deps: InstallDeps, managed: boolean): ShellResult<RecordChange | undefined> {
  const choosable = (deps.runners ?? RUNNERS).filter(row => row.choiceCheck !== null && (!managed || row.agent === 'claude-code'));
  for (const { agent, program } of choosable) {
    const found = locateProgram(p, deps.archive, program, deps.env());
    if (found.ok) return ok(programChange(agent, found.value));
    if (!programMissing(found.error.code)) return found;
  }
  return ok(choosable.length === 0 ? undefined : openChange(choosable.map(row => row.agent)));
}

/** What the records must hold after the install, or `undefined`: they stay as they are. It writes nothing. */
function planRecords(p: ProjectRef, deps: InstallDeps, choice: RunnerChoice | undefined): ShellResult<RecordChange | undefined> {
  // A managed `init` has the consent file variable, as the command checks it. The mode of the project reference is not
  // asked: `init --stand-alone` runs while the project is still managed.
  const managed = deps.env()[NAMES.consentFileEnv] !== undefined;
  if (choice !== undefined) return planChoice(p, deps, choice, managed);
  const state = readRunnerState(p, deps.archive, managed);
  if (!state.ok) return state;
  return state.value.kind === 'fixed'
    ? planFixed(p, deps, state.value.agent, state.value.record?.provider)
    : planFirst(p, deps, managed);
}

/**
 * Make the planned change of the records. They change only inside a writer transaction of the store, and the plan is
 * made again inside it, so that a worker can not cross it. With no change the store gets no write.
 */
function changeRecords(
  p: ProjectRef, deps: InstallDeps, choice: RunnerChoice | undefined, planned: RecordChange | undefined,
): ShellResult<InstallOutcome['record']> {
  if (planned === undefined || isApplied(p, deps.archive, planned)) return ok('unchanged');
  return withStore(p, deps, (store, deadline) => {
    const state = withTx(store, { mode: 'read', deadline }, tx => readIdentity(tx, store));
    if (!state.ok) return state;
    const guard = { generation: state.value.generation };
    return guardedWrite<InstallOutcome['record']>(store, { deadline, guard, revision: 'keep' }, tx => {
      const again = planRecords(p, deps, choice);
      if (!again.ok) return again;
      if (again.value === undefined || isApplied(p, deps.archive, again.value)) return ok('unchanged');
      const before = readRunnerState(p, deps.archive);
      // A kept reason belongs to the runner that was set, so it goes with another one.
      if (!before.ok || before.value.kind !== 'fixed' || before.value.agent !== again.value.agent) setRunnerWait(tx, null);
      const changed = applyChange(p, deps.archive, again.value);
      return changed.ok ? ok('written') : changed;
    });
  });
}

/**
 * Install curation for a project. Every check runs before the first change: the git anchor (a non-git folder
 * refuses with `NO_ANCHOR` and gets no store), the program of the runner on the search path, and the state of the
 * store. SQLite can recover an interrupted write before the store check. If the store check fails, the install stops.
 * Then the store is created, reactivated with a higher generation, or kept. The record of the runner is written
 * after the store and only when its bytes
 * differ, so a later call finishes an install that stopped before the record. No credential file is read and no
 * program starts.
 *
 * With no `choice`, a runner that is set stays. With none set, the first program that is there becomes the runner,
 * and with no program there the install still succeeds, so that notes can wait. A program that is there but fails its
 * checks refuses the install.
 *
 * When the install is complete, check the old ledger before the devflow switch. A ledger error leaves the config
 * as it was. Doctor reports the error. A switch that refuses or fails does not fail the install.
 */
export function install(p: ProjectRef, deps: InstallDeps, choice?: RunnerChoice): ShellResult<InstallOutcome> {
  const readable = readRecord(p, deps);
  if (!readable.ok) return readable;
  const planned = planRecords(p, deps, choice);
  if (!planned.ok) return planned;
  const step = planStore(p, deps);
  if (!step.ok) return step;
  const store = applyStore(p, step.value, deps);
  if (!store.ok) return store;
  const record = changeRecords(p, deps, choice, planned.value);
  if (!record.ok) return record;
  if (needsIndexRefresh(p, deps.archive)) {
    const refreshed = withStore(p, deps, (opened, deadline) => refreshIndexFile(opened, deps, deadline));
    if (!refreshed.ok) return refreshed;
  }
  const cwd = deps.cwd();
  if (readLegacyLedger(p, cwd, { git: deps.git, timeoutMs: GIT_TIMEOUT_MS }).ok) disableDevflow(p, cwd, deps);
  return ok({ store: store.value, record: record.value });
}

/** Check the install record of Claude Code and its program before every version probe or launch. */
export function validateExecutable(p: ProjectRef, deps: RecordDeps): Result<InstallRecord> {
  const bytes = readRecord(p, deps);
  if (!bytes.ok) return bytes;
  if (bytes.value === undefined) return err('NOT_FOUND');
  const recorded = parseInstallRecord(bytes.value);
  return recorded.ok ? checkRecorded(p, deps.archive, recorded.value) : recorded;
}

/** `validateExecutable` for the fixed runner `agent`, whose record is the second one unless it is Claude Code. */
export function validateRunner(p: ProjectRef, agent: RunnerAgent, deps: RecordDeps): Result<InstallRecord> {
  if (agent === 'claude-code') return validateExecutable(p, deps);
  const state = readRunnerState(p, deps.archive);
  if (!state.ok) return state;
  if (state.value.kind !== 'fixed' || state.value.agent !== agent || state.value.record === undefined) return err('NOT_FOUND');
  return checkRecorded(p, deps.archive, state.value.record);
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
