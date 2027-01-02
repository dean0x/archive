import { checkActiveProject, loadLifecycle, ownedHooks, settingsFile } from '@internal/archive';
import type { HookSpec } from '@internal/archive';
import { NAMES, err, ok } from '@internal/contract';
import type { ErrorCode, ProjectRef, Result } from '@internal/contract';
import { loadRegistrations } from './load.js';
import { failure, success } from './types.js';
import type { CommandContext, CommandResult } from './types.js';

export interface UninstallOptions {
  readonly purge: boolean;
}

const MCP_UNAVAILABLE = `The MCP entry can still be there. To remove it, run in this project: claude mcp remove ${NAMES.mcpServer} -s local`;
const MCP_FOREIGN = 'An MCP entry with the name of this tool exists and is not ours. It stays as it is.';

/** Remove the owned hook entries first, so that no new hook starts a capture. Then undo each module. */
function uninstallModules(p: ProjectRef, context: CommandContext, hooks: readonly HookSpec[]): Result<void> {
  const removed = settingsFile.remove(p, { hooks });
  if (!removed.ok) return removed;
  for (const registration of context.registry) {
    const done = registration.uninstall(p);
    if (!done.ok) return done;
  }
  return ok(undefined);
}

/** Every participant removes its own data. The first failure stops the run, so the data folder stays whole. */
function purgeParticipants(p: ProjectRef, context: CommandContext): Result<void> {
  for (const registration of context.registry) {
    const purged = registration.purge?.purge(p) ?? ok(undefined);
    if (!purged.ok) return purged;
  }
  return ok(undefined);
}

const FOREIGN_HOOK = 'A hook entry looks like ours but is not an exact match. It stays as it is.';

type RecallRemoval = 'foreign' | 'unavailable' | 'removed' | 'absent';

function recallNote(state: RecallRemoval): readonly string[] {
  if (state === 'foreign') return [MCP_FOREIGN];
  if (state === 'unavailable') return [MCP_UNAVAILABLE];
  return [];
}

function uninstallFailure(code: ErrorCode, folders: readonly string[]): CommandResult {
  const failed = failure(code);
  const notes = folders.map(path =>
    `This folder stays: ${JSON.stringify(path)}. If it is yours, move it to another place. Then run archive uninstall --purge again.`);
  return { ...failed, stderr: [...failed.stderr, ...notes] };
}

type InstallLifecycle = Extract<Awaited<ReturnType<typeof loadLifecycle>>, { ok: true }>['value'];
type Cleanup = { readonly refused: true } | {
  readonly refused: false;
  readonly hooks: { readonly removed: boolean; readonly lookAlike: boolean };
  readonly recall: RecallRemoval;
  readonly machine: readonly string[];
  readonly finished: boolean;
};

/** Take the project off the list of this machine. The last one removes our entries in other agents. */
function leave(lifecycle: InstallLifecycle, root: string, context: CommandContext): Result<readonly string[]> {
  return lifecycle.leaveMachine({ root }, {
    env: context.env ?? process.env, source: { node: context.node, entry: context.entry },
  });
}

/** Clean known entries without a project reference only when the selected store is absent. */
function uninstallWithoutStore(context: CommandContext, purge: boolean, code: ErrorCode, lifecycle: InstallLifecycle): CommandResult {
  if (code !== 'NOT_ACTIVE' && code !== 'NOT_A_PROJECT') return failure(code);
  const found = lifecycle.findMissingInstall(context.cwd);
  if (!found.ok || found.value === undefined) return failure(code);
  const { root, storeDir } = found.value;
  const allowed = lifecycle.checkRemovalFolders(found.value);
  if (!allowed.ok) return failure(allowed.error.code);
  const blockedFolders: string[] = [];
  const done = lifecycle.withInstallLock<Cleanup>(root, () => {
    const checked = lifecycle.findMissingInstall(root);
    if (!checked.ok) return checked;
    if (checked.value?.root !== root || checked.value.storeDir !== storeDir) return err('CONCURRENT_CHANGE');
    const safe = lifecycle.checkRemovalFolders(checked.value);
    if (!safe.ok) return safe;
    const source = { node: context.node, entry: context.entry };
    const hooks = lifecycle.cleanUnstoredHooks(root, source);
    if (!hooks.ok) return hooks;
    const recall = lifecycle.removeMcp(root, source, { env: context.env ?? process.env });
    if (!recall.ok) return recall;
    if (!hooks.value.removed && hooks.value.lookAlike && recall.value !== 'removed') return ok({ refused: true });
    const machine = leave(lifecycle, root, context);
    if (!machine.ok) return machine;
    const finished = purge ? lifecycle.finishPurge(root, path => blockedFolders.push(path)) : ok(false);
    if (!finished.ok) return finished;
    return ok({
      refused: false, hooks: hooks.value, recall: recall.value, machine: machine.value, finished: finished.value,
    } as const);
  });
  if (!done.ok) return uninstallFailure(done.error.code, blockedFolders);
  if (done.value.refused) {
    const failed = failure('SETTINGS_UNTRUSTED');
    return { ...failed, stderr: [...failed.stderr, FOREIGN_HOOK] };
  }
  const { hooks, recall, machine, finished } = done.value;
  if (finished && !hooks.removed && recall !== 'removed') return success('purge finished', ...recallNote(recall), ...machine);
  const summary = hooks.removed ? 'No store was found. The hook entries are removed.' : 'No store was found. No owned hook entries were found.';
  return success(summary, ...(hooks.lookAlike ? [FOREIGN_HOOK] : []),
    ...(recall === 'removed' ? ['The MCP entry is removed.'] : recallNote(recall)), ...machine);
}

/**
 * `uninstall` (contract 9.1, 7.5): load each registered module, then restore saved settings and remove the entries of
 * the modules, under the install lock. It removes the hook commands that `init` recorded and the ones that this
 * process would write. It stops with an error, and changes nothing, when it cannot tell which hook entries it owns.
 * With `--purge` it first checks that the
 * purge accepts the project folder and the git folder, and changes nothing when it refuses. Then it holds `maint.db`
 * and the main lock, prints the full path of the store, asks every purge participant to remove its data while `project.json` still exists, and only then
 * undoes the modules and removes the data folder. A participant that fails stops the run with its code, and nothing
 * in the data folder or the settings has changed. With a missing store, it removes only entries it can identify.
 * With `--purge` it also finishes a purge that stopped after the data folder moved.
 *
 * A plain `uninstall` takes the main lock one time at its end, so that no worker stores a row of another agent after
 * it returned. A lock that stays busy gives `LOCK_BUSY`, and a new run finishes the work.
 *
 * The recall MCP entry (contract 9.6) is the last step before the data folder goes. Claude Code keys the local scope by
 * the main checkout, so one entry serves the repo and all its worktrees, and so does the project: `uninstall` from any
 * checkout removes the entry once, and only when its entry file and arguments match.
 * An entry with our name and another command stays, and the run says so. A failed removal of our own entry gives
 * `IO_ERROR` before the data folder goes, so a new run finishes the work.
 *
 * Each run also takes the project off the list of this machine, and a purge does it one more time directly before the
 * data goes. The last listed project removes our entries in other agents, names each one that was changed and each
 * backup that stays, and also stops before the data goes if a write fails. An unsafe machine file gives one note.
 */
export async function runUninstall(context: CommandContext, options: UninstallOptions): Promise<CommandResult> {
  const project = checkActiveProject(context.cwd);
  const loaded = await loadLifecycle();
  if (!loaded.ok) return failure(project.ok ? loaded.error.code : project.error.code);
  const lifecycle = loaded.value;
  if (!project.ok) return uninstallWithoutStore(context, options.purge, project.error.code, lifecycle);
  const p = project.value;
  const modules = await loadRegistrations(context.registry);
  if (!modules.ok) return failure(modules.error.code);
  for (const registration of context.registry) {
    const allowed = registration.checkUpgrade?.(p, context.env);
    if (allowed?.ok === false) return failure(allowed.error.code);
  }

  let recallNotes: readonly string[] = [];
  let machineNotes: readonly string[] = [];
  const blockedFolders: string[] = [];
  const removeRecall = (): Result<void> => {
    const removed = lifecycle.removeMcp(p.root, { node: context.node, entry: context.entry }, { env: context.env ?? process.env });
    if (!removed.ok) return removed;
    recallNotes = recallNote(removed.value);
    return ok(undefined);
  };
  const leaveList = (): Result<void> => {
    const left = leave(lifecycle, p.root, context);
    if (!left.ok) return left;
    // A purge asks two times, and a note that both calls give shows one time.
    machineNotes = [...new Set([...machineNotes, ...left.value])];
    return ok(undefined);
  };
  const done = lifecycle.withInstallLock(p.root, () => {
    // Find the owned entries before any change, so that a refusal leaves the data and the settings as they were.
    const hooks = ownedHooks(p, { node: context.node, entry: context.entry });
    if (!hooks.ok) return hooks;
    if (!options.purge) {
      const modules = uninstallModules(p, context, hooks.value);
      if (!modules.ok) return modules;
      const recall = removeRecall();
      if (!recall.ok) return recall;
      const left = leaveList();
      // A worker can be in a write that asked for the install record before it went. A new run waits again.
      return left.ok ? lifecycle.waitForWrites(p) : left;
    }
    // A folder that the purge refuses must stop the run now, before any lock file, participant or hook changes.
    const allowed = lifecycle.checkPurgeAllowed(p);
    if (!allowed.ok) return allowed;
    return lifecycle.withPurgeLocks(p, () => {
      // The active store can be the older one in the project folder. Name the exact folder before any data goes.
      context.progress?.(`Remove the store ${p.storeDir}`);
      // Before any data goes, so that a failed write leaves the project whole for a new run.
      const left = leaveList();
      if (!left.ok) return left;
      const purged = purgeParticipants(p, context);
      if (!purged.ok) return purged;
      const modules = uninstallModules(p, context, hooks.value);
      if (!modules.ok) return modules;
      const recall = removeRecall();
      if (!recall.ok) return recall;
      // A worker that still saw the install record can have listed the project again. It does not wait for this run.
      const again = leaveList();
      return again.ok ? lifecycle.purgeData(p, { blockedFolder: path => blockedFolders.push(path) }) : again;
    });
  });
  if (!done.ok) return uninstallFailure(done.error.code, blockedFolders);
  const notes = [...recallNotes, ...machineNotes];
  if (!options.purge) return success('uninstalled', ...notes);
  const summary = lifecycle.unusedLegacyStoreNote(p) === undefined ? 'uninstalled and purged'
    : `Uninstalled and removed the active store. The older store in ${NAMES.dataDir}/ stays on disk.`;
  return success(summary, ...notes);
}
