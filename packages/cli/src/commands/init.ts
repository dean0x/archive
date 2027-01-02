import { isAbsolute } from 'node:path';
import { hookEntries, isManagedProject, loadLifecycle, preflightInit } from '@internal/archive';
import { NAMES, err, ok, parseConsentPath } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import {
  chooseCurator, curatorNames, findCurator, missingRunnerNote, notesStoreVersion, openRunnerNote, setCuratorModel, writerNote,
} from '@dean0x/curation';
import type { CuratorModel } from '@dean0x/curation';
import { foundLines, hasMcpEntry, olderLines, problemLines } from './join-lines.js';
import type { Joined } from './join-lines.js';
import { loadRegistrations } from './load.js';
import { failure, success } from './types.js';
import type { CommandContext, CommandResult } from './types.js';

/** `cliOnly`: no other agent has our entry either. */
const cliOnlyLine = (cliOnly: boolean): readonly string[] => (cliOnly ? ['Recall works through the CLI only.'] : []);
const mcpForeign = (cliOnly: boolean): string =>
  ['An MCP entry with the name of this tool exists and is not ours. It stays as it is.', ...cliOnlyLine(cliOnly)].join(' ');
const mcpUnavailable = (cliOnly: boolean): string => [
  'The MCP entry is not confirmed: the claude command is not on PATH, or it failed.',
  ...cliOnlyLine(cliOnly),
  'Check that claude runs, then run the same command again.',
].join(' ');
const STAND_ALONE_SCOPE = 'the archive stores all sessions of this project, also earlier ones that your agents still keep, and also those from a time when storage was off.';
const managedInitRefusal = (): CommandResult => ({ exitCode: 1, stdout: [], stderr: [
  `This archive is managed. To use it alone, run archive init --stand-alone. From then on ${STAND_ALONE_SCOPE}`,
] });

/** The flags of `init`, parsed. */
export interface InitArgs {
  readonly curator?: string;
  readonly model?: CuratorModel;
  readonly standAlone?: boolean;
  /** The agent that gets its entry also when its settings file is at risk. */
  readonly addEntry?: string;
}

const refused = (line: string): CommandResult => ({ exitCode: 1, stdout: [], stderr: [line] });

/**
 * Why the curator that the user names can not be set, or `undefined`. It runs before the first write, so a refusal
 * changes nothing. No line repeats the argument.
 */
function curatorRefusal(p: Parameters<typeof findCurator>[0], agent: string, managed: boolean): CommandResult | undefined {
  const names = curatorNames();
  if (!names.includes(agent)) {
    return refused(`BAD_INPUT: This version can use only these programs for the lessons: ${names.join(', ')}.`);
  }
  if (managed && agent !== 'claude-code') return failure('BAD_INPUT');
  const found = findCurator(p, agent);
  if (found.ok) return undefined;
  return found.error.code === 'NOT_FOUND'
    ? refused('NOT_FOUND: The program of this curator is not on the search path.') : failure(found.error.code);
}

function installModules(p: ProjectRef, registry: CommandContext['registry'], env: NodeJS.ProcessEnv): Result<void> {
  for (const registration of registry) {
    const installed = registration.install(p, env);
    if (!installed.ok) return installed;
  }
  return ok(undefined);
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
  const { curator, model, standAlone = false, addEntry } = args;
  const env = context.env ?? process.env;
  const managed = env[NAMES.consentFileEnv] !== undefined;
  const path = parseConsentPath(env[NAMES.consentFileEnv]);
  const consentFile = path.ok && isAbsolute(path.value) ? path.value : undefined;
  if (standAlone && managed) return failure('BAD_INPUT');
  if (standAlone && context.terminal !== true) {
    return { exitCode: 1, stdout: [], stderr: ['BAD_INPUT: Run archive init --stand-alone in a terminal.'] };
  }
  const plan = preflightInit(context.cwd, { node: context.node, deferSettingsIgnore: true });
  if (!plan.ok) return failure(plan.error.code);
  if ((managed || model !== undefined || curator !== undefined) && plan.value.commonDir === null) return failure('NO_ANCHOR');
  // The hook command must resolve before any write, so that a refusal leaves the tree as it was.
  const hooks = hookEntries(plan.value.root, { node: context.node, entry: context.entry });
  if (!hooks.ok) return failure(hooks.error.code);
  const modules = await loadRegistrations(context.registry);
  if (!modules.ok) return failure(modules.error.code);
  const notSettable = curator === undefined ? undefined : curatorRefusal(plan.value, curator, managed);
  if (notSettable !== undefined) return notSettable;
  const loaded = await loadLifecycle();
  if (!loaded.ok) return failure(loaded.error.code);
  const lifecycle = loaded.value;
  const added = addEntry === undefined ? undefined : lifecycle.addableEntry(addEntry, env, context.agents);
  if (addEntry !== undefined && (managed || added === undefined)) return failure('BAD_INPUT');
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
  let mcpState: 'foreign' | 'unavailable' | undefined;
  let joined: Joined | undefined;
  let runnerNote: string | undefined;
  let missingNote: string | undefined;
  let managedRefusal = false;
  let modeChanged = false;
  const keptFolders: string[] = [];
  // Both digests are taken under the lock, so that a run by another process cannot move one of them.
  const done = lifecycle.withInstallLock(plan.value.root, () => {
    const before = lifecycle.installFingerprint(plan.value.root);
    if (!before.ok) return before;
    const prepare = () => {
      const ignored = lifecycle.ensureSettingsIgnored(plan.value);
      return ignored.ok ? lifecycle.createProject(plan.value, {
        managed, consentFile, keptFolder: path => keptFolders.push(path),
      }) : ignored;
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
    let p = project.value;
    const switching = standAlone && current !== undefined && isManagedProject(current);
    if (switching) {
      // Complete the archive setup and change the mode before curation can upgrade the store.
      const archived = installModules(p, context.registry.filter(entry => entry.name !== NAMES.curationDir), env);
      if (!archived.ok) return archived;
      const merged = lifecycle.installHooks(p, hooks.value);
      if (!merged.ok) return merged;
      const switched = lifecycle.withInitMainLock(p, () => lifecycle.writeProjectMode(p, false));
      if (!switched.ok) return switched;
      const standalone = lifecycle.existingInitProject(plan.value);
      if (!standalone.ok) return standalone;
      if (standalone.value === undefined || isManagedProject(standalone.value)) return err('CONCURRENT_CHANGE');
      p = standalone.value;
      modeChanged = true;
    }
    const oldNotesVersion = notesStoreVersion(p);
    let curatorChanged = false;
    if (curator !== undefined) {
      // The install of curation finds a fixed curator.
      const chosen = chooseCurator(p, curator);
      if (!chosen.ok) return chosen;
      curatorChanged = chosen.value;
    }
    const registrations = switching ? context.registry.filter(entry => entry.name === NAMES.curationDir) : context.registry;
    const installed = installModules(p, registrations, env);
    if (!installed.ok) return installed;
    const notesUpgraded = oldNotesVersion === 1 && notesStoreVersion(p) === 2;
    runnerNote = openRunnerNote(p);
    missingNote = missingRunnerNote(p);
    let modelChanged = false;
    if (model !== undefined) {
      const configured = setCuratorModel(p, model);
      if (!configured.ok) return configured;
      modelChanged = configured.value;
    }
    if (!switching) {
      const merged = lifecycle.installHooks(p, hooks.value);
      if (!merged.ok) return merged;
    }
    // The registration is outside the project folder, so the fingerprint does not hold it.
    const registered = lifecycle.registerMcp(p.root, { node: context.node, entry: context.entry }, { env });
    if (registered === 'foreign' || registered === 'unavailable') mcpState = registered;
    // The last step: a project goes to other agents only when all else of it is there.
    joined = lifecycle.joinAgents(p, {
      env, source: { node: context.node, entry: context.entry },
      ...(context.agents === undefined ? {} : { table: context.agents }),
      ...(addEntry === undefined ? {} : { addEntry }),
    });
    // The line names the company that gets excerpts: once other agents add their sessions, and for a named curator.
    if (runnerNote === undefined && (joined !== undefined || curator !== undefined)) runnerNote = writerNote(p);
    const after = lifecycle.installFingerprint(plan.value.root);
    if (!after.ok) return after;
    const unchanged = !curatorChanged && !modelChanged && joined?.changed !== true && after.value === before.value;
    return ok({ unchanged, notesUpgraded, storeNote: lifecycle.unusedLegacyStoreNote(p) });
  });
  if (managedRefusal) return managedInitRefusal();
  if (!done.ok) return managed || standAlone ? waitFailure(done.error.code) : failure(done.error.code);
  const { unchanged, notesUpgraded, storeNote } = done.value;
  const note = mcpState === 'foreign' ? mcpForeign : mcpUnavailable;
  const mcpNote = mcpState === undefined ? undefined : note(joined === undefined || !hasMcpEntry(joined));
  return success(unchanged ? 'already initialized' : 'initialized',
    ...(notesUpgraded ? ['The notes store now uses format 2. Version 0.3 cannot read it.'] : []),
    ...(storeNote === undefined ? [] : [storeNote]),
    ...keptFolders.map(path => `This folder stays: ${JSON.stringify(path)}.`),
    ...(modeChanged ? [`From now on ${STAND_ALONE_SCOPE}`] : []),
    ...(joined === undefined ? [] : foundLines(joined)),
    ...(runnerNote === undefined ? [] : [runnerNote]),
    ...(missingNote === undefined ? [] : [missingNote]),
    ...(joined === undefined ? [] : olderLines(joined)),
    ...(mcpNote === undefined ? [] : [mcpNote]),
    ...(added?.here === false ? [`${added.product} is not on this machine, so it gets no entry.`] : []),
    ...(joined === undefined ? [] : problemLines(joined)));
}
