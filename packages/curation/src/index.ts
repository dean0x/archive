import { err, ok } from '@internal/contract';
import type { Doctor, ForgetParticipant, ProjectRef, PurgeParticipant, Result, Uninstall } from '@internal/contract';
import type { CuratorModel } from './core/model.js';
import type { CliContext, CliResult } from './shell/cli.js';
import { hookArchive } from './shell/hook-archive.js';
import { createCurationHandlers, lessonsText } from './shell/hooks.js';
import type { HookEnv } from './shell/hooks.js';
import { createLauncher } from './shell/launch.js';
import type { Lifecycle } from './shell/lifecycle.js';
import type { NotesContext } from './shell/notes.js';
import { outsideFolders, startServedNoteJob } from './shell/served-note-job.js';

export { parseCuratorModel } from './core/model.js';
export type { CuratorModel } from './core/model.js';
export type { ListReport, ShowReport } from './core/report.js';
export type { ListArgs, NoteCommandArgs, ShowArgs } from './shell/commands.js';

// The light entry of the package. The cli loads it on the hook path, so it loads no `node:sqlite`, no store and no
// worker thread. Everything that needs them is a dynamic import, which only a command that needs it runs.

/** Give the caller hook handlers that use its own worker entry. */
export function createHandlers({ entry }: { readonly entry: string | undefined }) {
  return createCurationHandlers({ archive: hookArchive, launch: createLauncher({ entry }), entry, outside: outsideFolders() });
}

/**
 * The lessons of the project for the server of another agent: the checked index text, its data frame first. A project
 * that gives a hook no text gives none here, and so does a file that is missing, refused or damaged.
 */
export function sessionLessons(p: ProjectRef, env: HookEnv): string | undefined {
  const text = lessonsText(p, { archive: hookArchive, env: () => env });
  return text.ok ? text.value : undefined;
}

export interface NoteJobOptions {
  /** The bin that runs. The worker is the same file with an internal command. */
  readonly entry: string | undefined;
  readonly env: HookEnv;
}

/**
 * Start the note job of the project for the server of another agent, as the hooks of Claude Code do at the start and
 * at the end of a session. A start that fails is left to the next one.
 */
export function triggerNoteJob(p: ProjectRef, event: 'SessionStart' | 'SessionEnd', { entry, env }: NoteJobOptions): void {
  startServedNoteJob(p, event, { entry, env });
}

let loaded: Lifecycle | undefined;

/** Node prints this one notice when `node:sqlite` loads. It is no news to the user of a command. */
function isSqliteNotice(warning: unknown, rest: readonly unknown[]): boolean {
  return typeof warning === 'string' && warning.startsWith('SQLite ') && rest[0] === 'ExperimentalWarning';
}

/** Run an import that loads SQLite, with that one notice hidden. Every other warning goes through. */
async function quietImport<T>(load: () => Promise<T>): Promise<T> {
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (!isSqliteNotice(warning, rest)) Reflect.apply(emit, process, [warning, ...rest]);
  }) as typeof process.emitWarning;
  try {
    return await load();
  } finally {
    process.emitWarning = emit;
  }
}

/**
 * Load the lifecycle (the store, the install lock waits, the devflow switch). The contract types `install`,
 * `uninstall`, `purge` and `forget` as synchronous, so a caller awaits this once before it calls them. A failed load
 * is a result, never a throw.
 */
export async function loadCuration(): Promise<Result<void>> {
  if (loaded !== undefined) return ok(undefined);
  try {
    ({ lifecycle: loaded } = await quietImport(() => import('./shell/lifecycle.js')));
    return ok(undefined);
  } catch {
    return err('INTERNAL');
  }
}

/** Run a step of the loaded lifecycle. A call before the load, or after a failed load, is `INTERNAL`. */
const step = <T>(run: (lifecycle: Lifecycle) => Result<T>): Result<T> => (loaded === undefined ? err('INTERNAL') : run(loaded));

export const install: Lifecycle['install'] = (p, env) => step(lifecycle => lifecycle.install(p, env));
export const checkUpgrade: Lifecycle['checkUpgrade'] = (p, env) => step(lifecycle => lifecycle.checkUpgrade(p, env));
export const notesStoreVersion: Lifecycle['notesStoreVersion'] = p => loaded?.notesStoreVersion(p);
/** The line of `init` while no runner is set. A call before the load gives none. */
export const openRunnerNote = (p: ProjectRef): string | undefined => loaded?.openRunnerNote(p);
/** The line of `init` about the runner that is set. A call before the load gives none. */
export const writerNote = (p: ProjectRef): string | undefined => loaded?.writerNote(p);
/** `init` reports a missing or unsupported program. `doctor` asks only for the unsupported case. */
export const missingRunnerNote: Lifecycle['missingRunnerNote'] = (p, unsupportedOnly) => loaded?.missingRunnerNote(p, unsupportedOnly);
export const setCuratorModel = (p: ProjectRef, model: CuratorModel): Result<boolean> =>
  step(lifecycle => lifecycle.setCuratorModel(p, model));
/** The names that `init --curator` takes in this version. A call before the load gives none. */
export const curatorNames = (): readonly string[] => loaded?.curatorNames() ?? [];
/** Check a requested curator before `init` writes. An unsupported install adds a note to the refusal. */
export const findCurator: Lifecycle['findCurator'] = (p, agent) => loaded?.findCurator(p, agent) ?? err('INTERNAL');
/** `init --curator`: set this curator before the install of the modules, which then finds it set. */
export const chooseCurator = (p: ProjectRef, agent: string): Result<boolean> =>
  step(lifecycle => lifecycle.chooseCurator(p, agent));
export const uninstall: Uninstall = p => step(lifecycle => lifecycle.uninstall(p));

export const purge: PurgeParticipant = Object.freeze<PurgeParticipant>({
  purge: p => step(lifecycle => lifecycle.purgeParticipant.purge(p)),
});

export const forget: ForgetParticipant = Object.freeze<ForgetParticipant>({
  prepare: (p, sessionIds) => step(lifecycle => lifecycle.forgetParticipant.prepare(p, sessionIds)),
  complete: (p, token, outcome) => step(lifecycle => lifecycle.forgetParticipant.complete(p, token, outcome)),
  match: (p, regex, deadlineMs) => step(lifecycle => lifecycle.forgetParticipant.match(p, regex, deadlineMs)),
});

/** The doctor probes the store, so its code loads at the first call. */
export const doctor: Doctor = async p => {
  await loadCuration();
  return loaded === undefined ? err('INTERNAL') : loaded.doctor(p);
};

/** `curation <sub> [args]`: `argv` holds the subcommand and its arguments. A failed load throws, and the bin prints `INTERNAL`. */
export async function runCurationCommand(argv: readonly string[], context: CliContext): Promise<CliResult> {
  const { runCommand } = await quietImport(() => import('./shell/cli.js'));
  return runCommand(argv, context);
}

/** Read notes without the lifecycle or the store. */
export async function runNotesCommand(argv: readonly string[], context: NotesContext): Promise<Result<string>> {
  try {
    const { runNotes } = await import('./shell/notes.js');
    // Without `await`, a rejection would pass the catch.
    return await runNotes(argv, context);
  } catch {
    return err('INTERNAL');
  }
}

/** The internal worker command: a detached process with no terminal. It prints nothing. */
export async function runCurationWorker(): Promise<void> {
  const { runWorkerProcess } = await import('./shell/worker.js');
  await runWorkerProcess();
}
