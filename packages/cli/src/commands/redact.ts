import { checkActiveProject, rerunRedaction } from '@internal/archive';
import type { RerunReport } from '@internal/archive';
import { NAMES } from '@internal/contract';
import { counted, failure } from './types.js';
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
  // The user can delete such a session: the run could not tell if a result of it has to go.
  const cut = (done.value.cut ?? []).map(({ sessionId, calls }) =>
    `session ${sessionId}: cut tool calls that could not be judged: ${calls}. Their results stay.`);
  if (done.value.sourceMode === 'stored') {
    return report(done.value, counts, 'Stored text only. This can miss a secret cut at the text limit.', ...cut);
  }
  const uses = context.env[NAMES.consentFileEnv] === undefined ? [] : ['Uses source transcripts when available.'];
  return report(done.value, counts, ...uses, ...cut);
}

/** The lines of a run. A run that had to leave a session as it is exits with 1. */
function report(done: RerunReport, ...lines: readonly string[]): CommandResult {
  const unreadable = (done.unreadable ?? []).map(sessionId =>
    `session ${sessionId}: not redacted. Its .src.json file cannot be read. Repair the file, then run the command again.`);
  return { exitCode: unreadable.length === 0 ? 0 : 1, stdout: [...lines, ...unreadable], stderr: [] };
}
