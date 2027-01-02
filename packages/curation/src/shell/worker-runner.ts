import { ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import type { InstallRecord } from '../core/install.js';
import type { RunnerAgent } from '../core/runner-record.js';
import { RUNNERS, runnerOf } from '../core/runners.js';
import type { Runner } from '../core/runners.js';
import type { WriteGuard } from './store.js';
import { guardedWrite, setRunnerWait } from './store.js';
import type { Store, StoreDeadline } from './db.js';
import { locateProgram, programMissing } from './executable.js';
import type { FolderArchive } from './executable.js';
import { validateRunner } from './install.js';
import type { EnvMap } from './install.js';
import { applyChange, programChange, readRunnerState } from './runner-choice.js';
import type { ReadArchive, WriteArchive } from './runner-choice.js';
import { createSignInCheck } from './spawn.js';
import type { CuratorDeps } from './spawn.js';

// The runner of a worker run: the choice from the stored names, and the parts that the model call of the fixed runner
// takes. No path here falls back to another program.

/** The parts of a model call that belong to one runner. */
export type BoundRunner = Required<Pick<CuratorDeps, 'runner' | 'trusted'>> & Pick<CuratorDeps, 'provider'>;

/** The parts of the call of the fixed runner, or undefined when no runner is set. */
export function boundRunner(
  p: ProjectRef, archive: ReadArchive & FolderArchive, table: readonly Runner[] = RUNNERS,
): ShellResult<BoundRunner | undefined> {
  const state = readRunnerState(p, archive);
  if (!state.ok) return state;
  if (state.value.kind !== 'fixed') return ok(undefined);
  const { agent, record } = state.value;
  const runner = runnerOf(agent, table);
  // The words of this code cover a runner that this version does not run.
  if (runner === undefined) return curationErr('CURATION_VERSION');
  return ok({
    runner, trusted: checked => validateRunner(checked, agent, { archive }),
    ...(record?.provider === undefined ? {} : { provider: record.provider }),
  });
}

export interface ChoiceDeps {
  readonly archive: ReadArchive & FolderArchive;
  readonly env: () => EnvMap;
  /** The default is the table of the supported programs. */
  readonly runners?: readonly Runner[] | undefined;
}

export interface Chosen {
  readonly agent: RunnerAgent;
  readonly program: InstallRecord;
}

/**
 * The first name, in the stored order, whose program is there and says that it is signed in. A name with no row or
 * with no status command is left out. A program that is not there and one that is signed out give the next name. Any
 * other fault ends the choice, so that an unknown answer never moves the lessons to another company.
 */
export function chooseProgram(p: ProjectRef, names: readonly RunnerAgent[], deps: ChoiceDeps): ShellResult<Chosen | undefined> {
  for (const agent of names) {
    const runner = runnerOf(agent, deps.runners);
    if (runner === undefined || runner.choiceCheck === null) continue;
    const found = locateProgram(p, deps.archive, runner.program, deps.env());
    if (!found.ok) {
      if (programMissing(found.error.code)) continue;
      return found;
    }
    const signedIn = createSignInCheck({
      archive: deps.archive, env: deps.env, runner, status: runner.choiceCheck, trusted: () => found,
    })(p);
    if (signedIn.ok) return ok({ agent, program: found.value });
    if (signedIn.error.code !== 'CURATION_SIGNED_OUT') return signedIn;
  }
  return ok(undefined);
}

export interface ChoiceWrite {
  readonly p: ProjectRef;
  readonly archive: WriteArchive;
  readonly store: Store;
  readonly deadline: StoreDeadline;
  readonly guard: WriteGuard;
  /** The names that the choice was made from. */
  readonly names: readonly RunnerAgent[];
}

/**
 * Fix the chosen runner in the writer transaction of the store. The records are read again inside it: with another
 * open choice, or none, nothing is written and the choice is stale.
 */
export function writeChoice({ p, archive, store, deadline, guard, names }: ChoiceWrite, chosen: Chosen): ShellResult<void> {
  return guardedWrite(store, { deadline, guard, revision: 'keep' }, tx => {
    const state = readRunnerState(p, archive);
    if (!state.ok) return state;
    if (state.value.kind !== 'open' || state.value.names.join() !== names.join()) return curationErr('CURATION_STALE');
    // A kept reason belongs to a runner that was set before.
    setRunnerWait(tx, null);
    return applyChange(p, archive, programChange(chosen.agent, chosen.program));
  });
}
