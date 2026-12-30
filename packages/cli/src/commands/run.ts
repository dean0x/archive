import { parseCuratorModel } from '@dean0x/curation';
import { registry } from '../registry.js';
import { runDoctor } from './doctor.js';
import { runForget } from './forget.js';
import { runInit } from './init.js';
import { runRedact } from './redact.js';
import { runReindex } from './reindex.js';
import { failure } from './types.js';
import type { CommandContext, CommandResult } from './types.js';
import { runUninstall } from './uninstall.js';

export const LIFECYCLE_COMMANDS = Object.freeze(['init', 'uninstall', 'doctor', 'forget', 'redact', 'reindex'] as const);
export type LifecycleCommand = (typeof LIFECYCLE_COMMANDS)[number];

export function isLifecycleCommand(value: string | undefined): value is LifecycleCommand {
  return LIFECYCLE_COMMANDS.some(name => name === value);
}

/** Run one lifecycle or maintenance command. An argument that the command does not know is refused before any work. */
export function runLifecycleCommand(
  command: LifecycleCommand, args: readonly string[], context: Omit<CommandContext, 'registry'> & Partial<Pick<CommandContext, 'registry'>>,
): Promise<CommandResult> {
  const full: CommandContext = { ...context, registry: context.registry ?? registry };
  switch (command) {
    case 'init': {
      if (args.length === 0) return runInit(full);
      if (args.length === 1 && args[0] === '--stand-alone') return runInit(full, { standAlone: true });
      if (args.length !== 2 || args[0] !== '--curator-model') return Promise.resolve(failure('BAD_INPUT'));
      const model = parseCuratorModel(args[1]);
      return model.ok ? runInit(full, { model: model.value }) : Promise.resolve(failure(model.error.code));
    }
    case 'doctor': return Promise.resolve(args.length === 0 ? runDoctor(full) : failure('BAD_INPUT'));
    case 'uninstall': {
      if (args.length > 1 || (args.length === 1 && args[0] !== '--purge')) return Promise.resolve(failure('BAD_INPUT'));
      return runUninstall(full, { purge: args.length === 1 });
    }
    case 'forget': return runForget(args, full);
    case 'redact': return runRedact(args, { cwd: full.cwd, env: full.env ?? {} });
    case 'reindex': return runReindex(args, full);
    default: {
      const unreachable: never = command;
      void unreachable;
      return Promise.resolve(failure('BAD_INPUT'));
    }
  }
}
