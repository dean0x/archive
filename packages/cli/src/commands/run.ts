import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { parseCuratorModel } from '@dean0x/curation';
import { registry } from '../registry.js';
import { runDoctor } from './doctor.js';
import { runForget } from './forget.js';
import { runInit } from './init.js';
import type { InitArgs } from './init.js';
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

const INIT_VALUE_FLAGS: ReadonlySet<string> = new Set(['--curator', '--curator-model', '--add-entry']);

/**
 * The flags of `init`: `--stand-alone` alone, or `--curator`, `--curator-model` and `--add-entry`, each at most one time
 * and in any order. All else is `BAD_INPUT`.
 */
function initArgs(args: readonly string[]): Result<InitArgs> {
  if (args.length === 1 && args[0] === '--stand-alone') return ok({ standAlone: true });
  const values = new Map<string, string>();
  for (let at = 0; at < args.length; at += 2) {
    const flag = args[at] ?? '';
    const value = args[at + 1];
    if (!INIT_VALUE_FLAGS.has(flag) || value === undefined || values.has(flag)) return err('BAD_INPUT');
    values.set(flag, value);
  }
  // `init` refuses a name that this version can not use, before its first write.
  const curator = values.get('--curator');
  const addEntry = values.get('--add-entry');
  const named = { ...(curator === undefined ? {} : { curator }), ...(addEntry === undefined ? {} : { addEntry }) };
  const text = values.get('--curator-model');
  if (text === undefined) return ok(named);
  const model = parseCuratorModel(text);
  return model.ok ? ok({ ...named, model: model.value }) : model;
}

/** Run one lifecycle or maintenance command. An argument that the command does not know is refused before any work. */
export function runLifecycleCommand(
  command: LifecycleCommand, args: readonly string[], context: Omit<CommandContext, 'registry'> & Partial<Pick<CommandContext, 'registry'>>,
): Promise<CommandResult> {
  const full: CommandContext = { ...context, registry: context.registry ?? registry };
  switch (command) {
    case 'init': {
      const parsed = initArgs(args);
      return parsed.ok ? runInit(full, parsed.value) : Promise.resolve(failure(parsed.error.code));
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
