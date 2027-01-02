import { join, relative } from 'node:path';
import { NAMES, ok } from '@internal/contract';
import type { Doctor, ForgetParticipant, Install, ProjectRef, PurgeParticipant, Result, Uninstall } from '@internal/contract';
import { DEVFLOW_CONFIG_FILE, DEVFLOW_DIR } from '../core/devflow-config.js';
import { toContractResult } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import type { InstallRecord } from '../core/install.js';
import type { CuratorModel } from '../core/model.js';
import { checkStoreUpgrade, closeStore, deadlineIn, openStoreReadOnly } from './db.js';
import { missingRunnerLine, openRunnerLine, unsupportedRunnerLine, writerLine } from '../core/report.js';
import { RUNNERS, runnerOf } from '../core/runners.js';
import type { Runner } from '../core/runners.js';
import { readRunnerState, rowsOf } from './runner-choice.js';
import { doctor as runDoctor } from './doctor.js';
import type { DoctorDeps, DoctorReport } from './doctor.js';
import { askingFoldersOnce, programMissing } from './executable.js';
import { git as realGit } from './git.js';
import type { GitPort } from './git.js';
import {
  findRunner, install as installCuration, uninstall as uninstallCuration, validateExecutable as validateRecord, validateRunner,
} from './install.js';
import type { EnvMap, InstallDeps } from './install.js';
import { createReleaseWait } from './children.js';
import { setCuratorModel } from './model-config.js';
import { archive as realArchive, noStages } from './ports.js';
import type { ArchivePort, StagePort } from './ports.js';
import { DEFAULT_BUSY_MS, createForgetParticipant, failClosedChildren } from './purge.js';
import type { ChildControl } from './purge.js';
import { purgeCuration } from './purge-files.js';
import type { PurgeFilesDeps } from './purge-files.js';
import { createVersionRunner } from './spawn.js';
import type { VersionRunner } from './spawn.js';

export interface LifecycleOptions {
  /** The archive calls. The default is the bound public export. */
  readonly archive?: ArchivePort;
  readonly stages?: StagePort;
  /**
   * Stops the model child of a live claim. The default of the purge participant fails closed: a live worker makes the
   * purge refuse. The default of the forget participant waits, within a fixed bound, for the worker to release its
   * claim after the forget recorded its rows.
   */
  readonly children?: ChildControl;
  readonly git?: GitPort;
  /** The environment: the search path, the checkout folder and the recursion guard are read from it. The default is `process.env`. */
  readonly env?: () => EnvMap;
  /** The working folder of `init`, where the devflow switch of an install starts. The default is `process.cwd`. */
  readonly cwd?: () => string;
  /** Runs `--version` of the trusted executable. The default checks the install record, then starts the file by argv with no shell. */
  readonly version?: VersionRunner;
  /** The table of the programs. The default is `RUNNERS`. */
  readonly runners?: readonly Runner[];
  readonly now?: () => number;
  /** The time budget of one call. All the store steps of the call share it. */
  readonly busyMs?: number;
  readonly clock?: () => number;
  /** The hex text in the name of a temporary file of the devflow switch. */
  readonly nameSuffix?: () => string;
  /** Reports a config that needs a manual restore. Defaults to standard error. */
  readonly warn?: (line: string) => void;
}

/** The lifecycle of curation, typed with the contract. A curation error code is mapped to a contract code here, and only here. */
export interface Lifecycle {
  readonly install: Install;
  readonly checkUpgrade: (p: ProjectRef, env?: EnvMap) => Result<void>;
  readonly notesStoreVersion: (p: ProjectRef) => number | undefined;
  /** The line of `init` while no runner is set, or undefined. It reads the two records only. */
  readonly openRunnerNote: (p: ProjectRef) => string | undefined;
  /** The line of `init` about the runner that is set, or undefined: none is set, or this version has no row for it. */
  readonly writerNote: (p: ProjectRef) => string | undefined;
  /** The line of `init` while the set runner has no program: none on the search path, and the recorded one can not start. */
  readonly missingRunnerNote: (p: ProjectRef, unsupportedOnly?: boolean) => string | undefined;
  readonly setCuratorModel: (p: ProjectRef, model: CuratorModel) => Result<boolean>;
  /** The names that `init --curator` takes in this version. */
  readonly curatorNames: () => readonly string[];
  /** Is the program of this curator there? It writes nothing, so `init` can ask before its first write. */
  readonly findCurator: (p: Pick<ProjectRef, 'root'>, agent: string) => Result<void> & { readonly note?: string };
  /** Set the curator that the user names, with the install of curation. True when a record changed. */
  readonly chooseCurator: (p: ProjectRef, agent: string) => Result<boolean>;
  readonly uninstall: Uninstall;
  readonly doctor: Doctor<DoctorReport>;
  readonly purgeParticipant: PurgeParticipant;
  readonly forgetParticipant: ForgetParticipant;
  /** The trusted-record check that runs before every version probe or launch of `claude`. */
  readonly validateExecutable: (p: ProjectRef) => Result<InstallRecord>;
}

/** A project with no git anchor has no store: curation stays inactive there, so its install is no failure. */
const hasNoAnchor = (done: ShellResult<unknown>): boolean => !done.ok && done.error.code === 'NO_ANCHOR';

/** Display a project-relative path on one terminal line. */
function configDisplayPath(projectRoot: string, checkout: string): string {
  const path = relative(projectRoot, join(checkout, DEVFLOW_DIR, DEVFLOW_CONFIG_FILE));
  return JSON.stringify(path).slice(1, -1).replace(/[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu,
    char => `\\u{${char.codePointAt(0)?.toString(16)}}`);
}

export function createLifecycle(options: LifecycleOptions = {}): Lifecycle {
  // The cli loads one lifecycle for one command, so its calls share one answer about the project folders.
  const archive = askingFoldersOnce(options.archive ?? realArchive);
  const env = options.env ?? (() => process.env);
  const base = {
    archive, stages: options.stages ?? noStages, now: options.now ?? Date.now, busyMs: options.busyMs ?? DEFAULT_BUSY_MS,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  };
  const warn = options.warn ?? (line => { process.stderr.write(line); });
  const switchEnv = {
    ...base, git: options.git ?? realGit, ...(options.nameSuffix === undefined ? {} : { nameSuffix: options.nameSuffix }),
    onKept: (p: ProjectRef, checkout: string) => {
      warn(`Restore features.curation manually. Path: ${configDisplayPath(p.root, checkout)}\n`);
    },
  };
  const installDeps: InstallDeps = {
    ...switchEnv, env, cwd: options.cwd ?? (() => process.cwd()), runners: options.runners,
  };
  const purgeDeps: PurgeFilesDeps = { ...switchEnv, children: options.children ?? failClosedChildren };
  const doctorDeps: DoctorDeps = {
    ...switchEnv, env, cwd: installDeps.cwd, version: options.version ?? createVersionRunner({ archive, env }),
    runners: options.runners,
  };
  /** The mode of `init`, as the install asks it. */
  const initRunner = (p: ProjectRef) => readRunnerState(p, archive, env()[NAMES.consentFileEnv] !== undefined);
  /** The row and the record of the set runner. `undefined`: none is set, or this version has no row for it. */
  const fixedRunner = (p: ProjectRef) => {
    const state = initRunner(p);
    if (!state.ok || state.value.kind !== 'fixed') return undefined;
    const row = runnerOf(state.value.agent, options.runners);
    return row === undefined ? undefined : { row, record: state.value.record };
  };
  const lifecycle: Lifecycle = {
    install: (p, supplied) => {
      const done = installCuration(p, { ...installDeps, upgrade: { env: supplied ?? env() } });
      return toContractResult(done.ok || hasNoAnchor(done) ? ok(undefined) : done);
    },
    checkUpgrade: (p, supplied) => toContractResult(checkStoreUpgrade(p, {
      archive, deadline: deadlineIn(base.busyMs, base.clock), env: supplied ?? env(),
    })),
    notesStoreVersion: p => {
      const opened = openStoreReadOnly(p, { archive, deadline: deadlineIn(base.busyMs, base.clock) });
      if (!opened.ok) return undefined;
      return closeStore(opened.value).ok ? opened.value.version : undefined;
    },

    openRunnerNote: p => {
      const state = initRunner(p);
      return state.ok && state.value.kind === 'open' ? openRunnerLine(rowsOf(state.value.names, options.runners)) : undefined;
    },
    writerNote: p => {
      const fixed = fixedRunner(p);
      return fixed === undefined ? undefined : writerLine(fixed.row, fixed.record?.provider ?? null);
    },
    missingRunnerNote: (p, unsupportedOnly = false) => {
      const state = initRunner(p);
      if (!state.ok) return undefined;
      if (state.value.kind === 'open') {
        let note: string | undefined;
        for (const { agent } of rowsOf(state.value.names, options.runners)) {
          const found = findRunner(p, installDeps, agent);
          if (found.ok || !programMissing(found.error.code)) return undefined;
          if (found.error.code === 'CURATION_LAUNCHER') note = unsupportedRunnerLine(found.error.message);
        }
        return note;
      }
      const fixed = fixedRunner(p);
      // A recorded program that can still start does not need a note.
      if (fixed === undefined || validateRunner(p, fixed.row.agent, installDeps).ok) return undefined;
      const found = findRunner(p, installDeps, fixed.row.agent);
      if (found.ok) return undefined;
      if (found.error.code === 'CURATION_LAUNCHER') return unsupportedRunnerLine(found.error.message);
      return !unsupportedOnly && found.error.code === 'NOT_FOUND' ? missingRunnerLine(fixed.row) : undefined;
    },
    setCuratorModel: (p, model) => toContractResult(setCuratorModel(p, model, base)),
    curatorNames: () => (options.runners ?? RUNNERS).map(row => row.agent),
    findCurator: (p, agent) => {
      const found = findRunner(p, installDeps, agent);
      const result = toContractResult(found.ok ? ok(undefined) : found);
      return !found.ok && found.error.code === 'CURATION_LAUNCHER' ? { ...result, note: found.error.message } : result;
    },
    chooseCurator: (p, agent) => {
      const done = installCuration(p, installDeps, { agent });
      return toContractResult(done.ok ? ok(done.value.record === 'written') : done);
    },
    uninstall: p => toContractResult(uninstallCuration(p, switchEnv)),
    doctor: p => runDoctor(p, doctorDeps),
    purgeParticipant: Object.freeze<PurgeParticipant>({ purge: p => toContractResult(purgeCuration(p, purgeDeps)) }),
    forgetParticipant: createForgetParticipant({
      archive, children: options.children ?? createReleaseWait(), stages: base.stages, now: base.now, busyMs: base.busyMs,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
    }),
    validateExecutable: p => validateRecord(p, { archive }),
  };
  return Object.freeze(lifecycle);
}

/** The lifecycle that the package binds: the real archive, the real child control of a forget, no stage files. */
export const lifecycle: Lifecycle = createLifecycle();
