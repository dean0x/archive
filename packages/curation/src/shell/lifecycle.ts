import { ok } from '@internal/contract';
import type { Doctor, Install, ProjectRef, PurgeParticipant, Result, Uninstall } from '@internal/contract';
import { toContractResult } from '../core/errors.js';
import type { InstallRecord } from '../core/install.js';
import { doctor as runDoctor } from './doctor.js';
import type { DoctorDeps, DoctorReport } from './doctor.js';
import { git as realGit } from './git.js';
import type { GitPort } from './git.js';
import { install as installCuration, uninstall as uninstallCuration, validateExecutable as validateRecord } from './install.js';
import type { EnvMap, InstallDeps } from './install.js';
import { archive as realArchive, noStages } from './ports.js';
import type { ArchivePort, StagePort } from './ports.js';
import { DEFAULT_BUSY_MS, failClosedChildren } from './purge.js';
import type { ChildControl } from './purge.js';
import { purgeCuration } from './purge-files.js';
import type { PurgeFilesDeps } from './purge-files.js';
import { createVersionRunner } from './spawn.js';
import type { VersionRunner } from './spawn.js';

export interface LifecycleOptions {
  /** The archive calls. The default is the bound public export. */
  readonly archive?: ArchivePort;
  readonly stages?: StagePort;
  /** The default fails closed: a live worker makes the purge refuse. */
  readonly children?: ChildControl;
  readonly git?: GitPort;
  /** The environment: the search path, the checkout folder and the recursion guard are read from it. The default is `process.env`. */
  readonly env?: () => EnvMap;
  /** The working folder of `init`, where the devflow switch of an install starts. The default is `process.cwd`. */
  readonly cwd?: () => string;
  /** Runs `--version` of the trusted executable. The default checks the install record, then starts the file by argv with no shell. */
  readonly version?: VersionRunner;
  readonly now?: () => number;
  /** The time budget of one call. All the store steps of the call share it. */
  readonly busyMs?: number;
  readonly clock?: () => number;
  /** The hex text in the name of a temporary file of the devflow switch. */
  readonly nameSuffix?: () => string;
}

/** The lifecycle of curation, typed with the contract. A curation error code is mapped to a contract code here, and only here. */
export interface Lifecycle {
  readonly install: Install;
  readonly uninstall: Uninstall;
  readonly doctor: Doctor<DoctorReport>;
  readonly purgeParticipant: PurgeParticipant;
  /** The trusted-record check that runs before every version probe or launch of `claude`. */
  readonly validateExecutable: (p: ProjectRef) => Result<InstallRecord>;
}

export function createLifecycle(options: LifecycleOptions = {}): Lifecycle {
  const archive = options.archive ?? realArchive;
  const env = options.env ?? (() => process.env);
  const base = {
    archive, stages: options.stages ?? noStages, now: options.now ?? Date.now, busyMs: options.busyMs ?? DEFAULT_BUSY_MS,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  };
  const switchEnv = {
    ...base, git: options.git ?? realGit, ...(options.nameSuffix === undefined ? {} : { nameSuffix: options.nameSuffix }),
  };
  const installDeps: InstallDeps = { ...switchEnv, env, cwd: options.cwd ?? (() => process.cwd()) };
  const purgeDeps: PurgeFilesDeps = { ...switchEnv, children: options.children ?? failClosedChildren };
  const doctorDeps: DoctorDeps = { ...switchEnv, env, version: options.version ?? createVersionRunner({ archive, env }) };
  const lifecycle: Lifecycle = {
    install: p => {
      const done = installCuration(p, installDeps);
      return toContractResult(done.ok ? ok(undefined) : done);
    },
    uninstall: p => toContractResult(uninstallCuration(p, switchEnv)),
    doctor: p => runDoctor(p, doctorDeps),
    purgeParticipant: Object.freeze<PurgeParticipant>({ purge: p => toContractResult(purgeCuration(p, purgeDeps)) }),
    validateExecutable: p => validateRecord(p, { archive }),
  };
  return Object.freeze(lifecycle);
}

const bound = createLifecycle();

/** The lifecycle that the package exports: the real archive, no child control yet, no stage files. */
export const install: Install = bound.install;
export const uninstall: Uninstall = bound.uninstall;
export const doctor: Doctor<DoctorReport> = bound.doctor;
export const purgeParticipant: PurgeParticipant = bound.purgeParticipant;
export const validateExecutable = bound.validateExecutable;
