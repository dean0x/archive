import { checkActiveProject, rerunRedaction } from '@internal/archive';
import { NAMES } from '@internal/contract';
import { counted, failure, success } from './types.js';
import type { CommandResult } from './types.js';

export interface RedactContext {
  readonly cwd: string;
  /** The environment of the process. The run reads the variables for source lookup and consent. */
  readonly env: NodeJS.ProcessEnv;
}

/**
 * `redact --rerun` (contract 7.3): apply the current redaction rules to every stored string. It takes no other argument.
 * It uses the source when permitted and available. Otherwise it redacts only the stored text. The run is safe to repeat.
 */
export async function runRedact(args: readonly string[], context: RedactContext): Promise<CommandResult> {
  if (args.length !== 1 || args[0] !== '--rerun') return failure('BAD_INPUT');
  const project = checkActiveProject(context.cwd);
  if (!project.ok) return failure(project.error.code);
  const done = await rerunRedaction(project.value, context.env);
  if (!done.ok) return failure(done.error.code);
  const counts = `redacted ${counted(done.value.sessions, 'session')}, ${done.value.current} already current`;
  if (done.value.sourceMode === 'stored') return success(counts, 'Stored text only. This can miss a secret cut at the text limit.');
  return context.env[NAMES.consentFileEnv] === undefined ? success(counts) : success(counts, 'Uses source transcripts when available.');
}
