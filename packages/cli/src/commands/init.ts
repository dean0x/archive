import { hookEntries, isManagedProject, loadLifecycle, preflightInit } from '@internal/archive';
import { NAMES, err, ok, parseConsentPath } from '@internal/contract';
import { openRunnerNote, setCuratorModel, writerNote } from '@dean0x/curation';
import type { CuratorModel } from '@dean0x/curation';
import { foundLines, hasMcpEntry, olderLines, problemLines } from './join-lines.js';
import type { Joined } from './join-lines.js';
import { loadRegistrations } from './load.js';
import { failure, success } from './types.js';
import type { CommandContext, CommandResult } from './types.js';

const MCP_FOREIGN = 'An MCP entry with the name of this tool exists and is not ours. It stays as it is. Recall works through the CLI only.';
/** `cliOnly`: no other agent has our entry either. */
const mcpUnavailable = (cliOnly: boolean): string => [
  'The MCP entry is not confirmed: the claude command is not on PATH, or it failed.',
  ...(cliOnly ? ['Recall works through the CLI only.'] : []),
  'Check that claude runs, then run the same command again.',
].join(' ');
const STAND_ALONE_SCOPE = 'the archive stores all sessions of this project, also earlier ones that Claude Code still keeps, and also those from a time when storage was off.';
const managedInitRefusal = (): CommandResult => ({ exitCode: 1, stdout: [], stderr: [
  `This archive is managed. To use it alone, run archive init --stand-alone. From then on ${STAND_ALONE_SCOPE}`,
] });

/** The flags of `init`, parsed. */
export interface InitArgs {
  readonly model?: CuratorModel;
  readonly standAlone?: boolean;
}

/**
 * `init` (contract 9.1): preflight, the load of each registered module, then, under the install lock,
 * the data folder, the install step of each module, the record and replacement of the hook entries, and the recall
 * MCP registration (9.6). A second run changes nothing and says so. While no program is set to write the lessons of
 * a Git project, `init` says which one they will use. The registration never fails `init`: with no `claude`, or with
 * a failed `claude` call, recall stays CLI only and `doctor` reports it. `init` also says so when `claude` gave no
 * answer. An entry with our name that is not ours stays, and `init` says so.
 *
 * With another active agent, the last step under the lock lets the other agents of the machine join the project (see
 * `joinAgents`). No fault there fails `init`; a line names it.
 */
export async function runInit(context: CommandContext, args: InitArgs = {}): Promise<CommandResult> {
  const { model, standAlone = false } = args;
  const env = context.env ?? process.env;
  const managed = env[NAMES.consentFileEnv] !== undefined;
  const path = parseConsentPath(env[NAMES.consentFileEnv]);
  const consentFile = path.ok ? path.value : undefined;
  if (standAlone && managed) return failure('BAD_INPUT');
  if (standAlone && context.terminal !== true) {
    return { exitCode: 1, stdout: [], stderr: ['BAD_INPUT: Run archive init --stand-alone in a terminal.'] };
  }
  const plan = preflightInit(context.cwd, { node: context.node, deferSettingsIgnore: true });
  if (!plan.ok) return failure(plan.error.code);
  if ((managed || model !== undefined) && plan.value.commonDir === null) return failure('NO_ANCHOR');
  // The hook command must resolve before any write, so that a refusal leaves the tree as it was.
  const hooks = hookEntries(plan.value.root, { node: context.node, entry: context.entry });
  if (!hooks.ok) return failure(hooks.error.code);
  const modules = await loadRegistrations(context.registry);
  if (!modules.ok) return failure(modules.error.code);
  const loaded = await loadLifecycle();
  if (!loaded.ok) return failure(loaded.error.code);
  const lifecycle = loaded.value;
  const waitFailure = (code: Parameters<typeof failure>[0]): CommandResult => code === 'LOCK_BUSY'
    ? { exitCode: 1, stdout: [], stderr: ['LOCK_BUSY: The archive is busy. Run init again in a moment.'] }
    : failure(code);
  const initial = lifecycle.existingInitProject(plan.value);
  if (!initial.ok) return failure(initial.error.code);
  if (initial.value !== undefined) {
    if (!managed && !standAlone && isManagedProject(initial.value)) return managedInitRefusal();
    if (managed) {
      const waited = await lifecycle.waitForCapture(initial.value, () => context.progress?.('Wait for the archive capture worker to finish.'));
      if (!waited.ok) return waitFailure(waited.error.code);
    }
  }
  context.afterPreflight?.();
  let mcpNote: string | undefined;
  let mcpUnconfirmed = false;
  let joined: Joined | undefined;
  let runnerNote: string | undefined;
  let managedRefusal = false;
  let modeChanged = false;
  // Both digests are taken under the lock, so that a run by another process cannot move one of them.
  const done = lifecycle.withInstallLock(plan.value.root, () => {
    const before = lifecycle.installFingerprint(plan.value.root);
    if (!before.ok) return before;
    const prepare = () => {
      const ignored = lifecycle.ensureSettingsIgnored(plan.value);
      return ignored.ok ? lifecycle.createProject(plan.value, { managed, consentFile }) : ignored;
    };
    const existing = lifecycle.existingInitProject(plan.value);
    if (!existing.ok) return err('CONCURRENT_CHANGE');
    const current = existing.value;
    if (!managed && !standAlone && current !== undefined && isManagedProject(current)) {
      managedRefusal = true;
      return err('NOT_ACTIVE');
    }
    if (managed && current !== undefined && isManagedProject(current)) {
      const flushed = lifecycle.flushProjectMode(current);
      if (!flushed.ok) return flushed;
    }
    const project = managed && current !== undefined
      ? lifecycle.withInitMainLock(current, () => {
        const prepared = prepare();
        if (!prepared.ok) return prepared;
        const signed = lifecycle.writeProjectMode(prepared.value, true, consentFile);
        return signed.ok ? prepared : signed;
      })
      : prepare();
    if (!project.ok) return project;
    // A store that another program made after the check above can lack the sign.
    if (managed && current === undefined && !isManagedProject(project.value)) return err('CONCURRENT_CHANGE');
    for (const registration of context.registry) {
      const installed = registration.install(project.value);
      if (!installed.ok) return installed;
    }
    runnerNote = openRunnerNote(project.value);
    let modelChanged = false;
    if (model !== undefined) {
      const configured = setCuratorModel(project.value, model);
      if (!configured.ok) return configured;
      modelChanged = configured.value;
    }
    const merged = lifecycle.installHooks(project.value, hooks.value);
    if (!merged.ok) return merged;
    // The registration is outside the project folder, so the fingerprint does not hold it.
    const registered = lifecycle.registerMcp(
      project.value.root, { node: context.node, entry: context.entry }, { env },
    );
    if (registered === 'foreign') mcpNote = MCP_FOREIGN;
    mcpUnconfirmed = registered === 'unavailable';
    if (standAlone && current !== undefined && isManagedProject(current)) {
      const switched = lifecycle.withInitMainLock(project.value, () => lifecycle.writeProjectMode(project.value, false));
      if (!switched.ok) return switched;
      modeChanged = true;
    }
    // A reference keeps the mode that it was made with, so a change of the mode needs a new one.
    const switchedTo = modeChanged ? lifecycle.existingInitProject(plan.value) : undefined;
    // The last step: a project goes to other agents only when all else of it is there.
    joined = lifecycle.joinAgents((switchedTo?.ok ? switchedTo.value : undefined) ?? project.value, {
      env, source: { node: context.node, entry: context.entry },
      ...(context.agents === undefined ? {} : { table: context.agents }),
    });
    // The curation line names the company that gets excerpts, once other agents add their sessions.
    if (runnerNote === undefined && joined !== undefined) runnerNote = writerNote(project.value);
    const after = lifecycle.installFingerprint(plan.value.root);
    if (!after.ok) return after;
    const unchanged = !modelChanged && joined?.changed !== true && after.value === before.value;
    return ok({ unchanged, storeNote: lifecycle.unusedLegacyStoreNote(project.value) });
  });
  if (managedRefusal) return managedInitRefusal();
  if (!done.ok) return managed || standAlone ? waitFailure(done.error.code) : failure(done.error.code);
  const { unchanged, storeNote } = done.value;
  if (mcpUnconfirmed) mcpNote = mcpUnavailable(joined === undefined || !hasMcpEntry(joined));
  return success(unchanged ? 'already initialized' : 'initialized',
    ...(storeNote === undefined ? [] : [storeNote]),
    ...(modeChanged ? [`From now on ${STAND_ALONE_SCOPE}`] : []),
    ...(joined === undefined ? [] : foundLines(joined)),
    ...(runnerNote === undefined ? [] : [runnerNote]),
    ...(joined === undefined ? [] : olderLines(joined)),
    ...(mcpNote === undefined ? [] : [mcpNote]),
    ...(joined === undefined ? [] : problemLines(joined)));
}
