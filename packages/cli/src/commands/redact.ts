import { checkActiveProject, rerunRedaction } from '@internal/archive';
import { counted, failure, success } from './types.js';
import type { CommandResult } from './types.js';

export interface RedactContext {
  readonly cwd: string;
  /** The environment of the process. The run reads only the variables that name the Claude Code folder. */
  readonly env: NodeJS.ProcessEnv;
}

/**
 * `redact --rerun` (contract 7.3): apply the current redaction rules to every stored string. It takes no other argument.
 * It re-reads the source of a session when the source still exists, else it redacts the stored text again. The run is
 * safe to repeat. The output holds counts only, never text.
 */
export async function runRedact(args: readonly string[], context: RedactContext): Promise<CommandResult> {
  if (args.length !== 1 || args[0] !== '--rerun') return failure('BAD_INPUT');
  const project = checkActiveProject(context.cwd);
  if (!project.ok) return failure(project.error.code);
  const done = await rerunRedaction(project.value, context.env);
  if (!done.ok) return failure(done.error.code);
  return success(`redacted ${counted(done.value.sessions, 'session')}, ${done.value.current} already current`);
}
