import { checkActiveProject, loadLifecycle, ownedHooks, settingsFile } from '@internal/archive';
import type { HookSpec } from '@internal/archive';
import { ok } from '@internal/contract';
import type { ErrorCode, ProjectRef, Result } from '@internal/contract';
import { failure, success } from './types.js';
import type { CommandContext, CommandResult } from './types.js';

export interface UninstallOptions {
  readonly purge: boolean;
}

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

/**
 * A purge that stopped after the data folder moved leaves no active project. Take the install lock and remove what it
 * left. The modules were undone before that point, so only the data and the anchor remain. When nothing is left, the
 * run gives the code of the failed project check.
 */
async function finishStoppedPurge(context: CommandContext, code: ErrorCode): Promise<CommandResult> {
  const loaded = await loadLifecycle();
  if (!loaded.ok) return failure(loaded.error.code);
  const lifecycle = loaded.value;
  const found = lifecycle.findPurgeLeftover(context.cwd);
  if (!found.ok || (found.value.folders === 0 && !found.value.anchor)) return failure(code);
  const { root } = found.value;
  const done = lifecycle.withInstallLock(root, () => lifecycle.finishPurge(root));
  if (!done.ok) return failure(done.error.code);
  return done.value ? success('purge finished') : failure(code);
}

/**
 * `uninstall` (contract 9.1, 7.5): restore the old settings and remove the entries of the modules, under the install
 * lock. It removes the hook commands that `init` recorded and the ones that this process would write. It stops with an
 * error, and changes nothing, when it cannot tell which hook entries it owns. With `--purge` it first checks that the
 * purge accepts the project folder and the git folder, and changes nothing when it refuses. Then it holds `maint.db`
 * and the main lock, asks every purge participant to remove its data while `project.json` still exists, and only then
 * undoes the modules and removes the data folder. A participant that fails stops the run with its code, and nothing
 * in the data folder or the settings has changed. With `--purge` and no active project, it finishes a purge that
 * stopped after the data folder moved.
 */
export async function runUninstall(context: CommandContext, options: UninstallOptions): Promise<CommandResult> {
  const project = checkActiveProject(context.cwd);
  if (!project.ok) return options.purge ? finishStoppedPurge(context, project.error.code) : failure(project.error.code);
  const p = project.value;
  const loaded = await loadLifecycle();
  if (!loaded.ok) return failure(loaded.error.code);
  const lifecycle = loaded.value;
  const done = lifecycle.withInstallLock(p.root, () => {
    // Find the owned entries before any change, so that a refusal leaves the data and the settings as they were.
    const hooks = ownedHooks(p, { node: context.node, entry: context.entry });
    if (!hooks.ok) return hooks;
    if (!options.purge) return uninstallModules(p, context, hooks.value);
    // A folder that the purge refuses must stop the run now, before any lock file, participant or hook changes.
    const allowed = lifecycle.checkPurgeAllowed(p);
    if (!allowed.ok) return allowed;
    return lifecycle.withPurgeLocks(p, () => {
      const purged = purgeParticipants(p, context);
      if (!purged.ok) return purged;
      const modules = uninstallModules(p, context, hooks.value);
      return modules.ok ? lifecycle.purgeData(p) : modules;
    });
  });
  if (!done.ok) return failure(done.error.code);
  return success(options.purge ? 'uninstalled and purged' : 'uninstalled');
}
