import { hookEntries, isManagedProject, loadLifecycle, preflightInit } from '@internal/archive';
import { NAMES, ok } from '@internal/contract';
import { setCuratorModel } from '@dean0x/curation';
import type { CuratorModel } from '@dean0x/curation';
import { loadRegistrations } from './load.js';
import { failure, success } from './types.js';
import type { CommandContext, CommandResult } from './types.js';

const MCP_FOREIGN = 'An MCP entry with the name of this tool exists and is not ours. It stays as it is. Recall works through the CLI only.';

/**
 * `init` (contract 9.1): preflight, the load of each registered module, then, under the install lock,
 * the data folder, the install step of each module, the record and replacement of the hook entries, and the recall
 * MCP registration (9.6). A second run changes nothing and says so. The registration never fails `init`: with no
 * `claude`, or with a failed `claude` call, recall stays CLI only and `doctor` reports it. An entry with our name that
 * is not ours stays, and `init` says so.
 */
export async function runInit(context: CommandContext, model?: CuratorModel): Promise<CommandResult> {
  const env = context.env ?? process.env;
  const managed = env[NAMES.consentFileEnv] !== undefined;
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
  if (managed) {
    const existing = lifecycle.existingInitProject(plan.value);
    if (!existing.ok) return failure(existing.error.code);
    if (existing.value !== undefined) {
      const waited = await lifecycle.waitForCapture(existing.value, () => context.progress?.('Wait for the archive capture worker to finish.'));
      if (!waited.ok) return waitFailure(waited.error.code);
    }
  }
  context.afterPreflight?.();
  let foreignEntry = false;
  // Both digests are taken under the lock, so that a run by another process cannot move one of them.
  const done = lifecycle.withInstallLock(plan.value.root, () => {
    const before = lifecycle.installFingerprint(plan.value.root);
    if (!before.ok) return before;
    const prepare = () => {
      const ignored = lifecycle.ensureSettingsIgnored(plan.value);
      return ignored.ok ? lifecycle.createProject(plan.value) : ignored;
    };
    const existing = managed ? lifecycle.existingInitProject(plan.value) : ok(undefined);
    if (!existing.ok) return existing;
    const current = existing.value;
    const project = current !== undefined && !isManagedProject(current)
      ? lifecycle.withInitMainLock(current, () => {
        const prepared = prepare();
        if (!prepared.ok) return prepared;
        const signed = lifecycle.writeProjectMode(prepared.value, true);
        return signed.ok ? prepared : signed;
      })
      : prepare();
    if (!project.ok) return project;
    if (managed && current === undefined) {
      const signed = lifecycle.withInitMainLock(project.value, () => lifecycle.writeProjectMode(project.value, true));
      if (!signed.ok) return signed;
    }
    for (const registration of context.registry) {
      const installed = registration.install(project.value);
      if (!installed.ok) return installed;
    }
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
    foreignEntry = registered === 'foreign';
    const after = lifecycle.installFingerprint(plan.value.root);
    return after.ok ? ok(!modelChanged && after.value === before.value) : after;
  });
  if (!done.ok) return managed ? waitFailure(done.error.code) : failure(done.error.code);
  return success(done.value ? 'already initialized' : 'initialized', ...(foreignEntry ? [MCP_FOREIGN] : []));
}
