import { hookEntries, loadLifecycle, preflightInit, recordHooks, settingsFile } from '@internal/archive';
import { ok } from '@internal/contract';
import { loadRegistrations } from './load.js';
import { failure, success } from './types.js';
import type { CommandContext, CommandResult } from './types.js';

const MCP_FOREIGN = 'An MCP entry with the name of this tool exists and is not ours. It stays as it is. Recall works through the CLI only.';

/**
 * `init` (contract 9.1): the read-only preflight, the load of each registered module, then, under the install lock,
 * the data folder, the install step of each module, the record of the hook commands, the hook entries, and the recall
 * MCP registration (9.6). A second run changes nothing and says so. The registration never fails `init`: with no
 * `claude`, or with a failed `claude` call, recall stays CLI only and `doctor` reports it. An entry with our name that
 * is not ours stays, and `init` says so.
 */
export async function runInit(context: CommandContext): Promise<CommandResult> {
  const plan = preflightInit(context.cwd, { node: context.node });
  if (!plan.ok) return failure(plan.error.code);
  // The hook command must resolve before any write, so that a refusal leaves the tree as it was.
  const hooks = hookEntries(plan.value.root, { node: context.node, entry: context.entry });
  if (!hooks.ok) return failure(hooks.error.code);
  const modules = await loadRegistrations(context.registry);
  if (!modules.ok) return failure(modules.error.code);
  const loaded = await loadLifecycle();
  if (!loaded.ok) return failure(loaded.error.code);
  const lifecycle = loaded.value;
  context.afterPreflight?.();
  let foreignEntry = false;
  // Both digests are taken under the lock, so that a run by another process cannot move one of them.
  const done = lifecycle.withInstallLock(plan.value.root, () => {
    const before = lifecycle.installFingerprint(plan.value.root);
    if (!before.ok) return before;
    const project = lifecycle.createProject(plan.value);
    if (!project.ok) return project;
    for (const registration of context.registry) {
      const installed = registration.install(project.value);
      if (!installed.ok) return installed;
    }
    const recorded = recordHooks(project.value, hooks.value);
    if (!recorded.ok) return recorded;
    const merged = settingsFile.merge(project.value, { hooks: hooks.value });
    if (!merged.ok) return merged;
    // The registration is outside the project folder, so the fingerprint does not hold it.
    const registered = lifecycle.registerMcp(
      project.value.root, { node: context.node, entry: context.entry }, { env: context.env ?? process.env },
    );
    foreignEntry = registered === 'foreign';
    const after = lifecycle.installFingerprint(plan.value.root);
    return after.ok ? ok(after.value === before.value) : after;
  });
  if (!done.ok) return failure(done.error.code);
  return success(done.value ? 'already initialized' : 'initialized', ...(foreignEntry ? [MCP_FOREIGN] : []));
}
