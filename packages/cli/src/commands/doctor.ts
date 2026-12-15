import { checkActiveProject } from '@internal/archive';
import { ERROR_MESSAGES } from '@internal/contract';
import { failure } from './types.js';
import type { CommandContext, CommandResult } from './types.js';

/**
 * `doctor`: print the report of every registered module as JSON of fixed fields. A project that fails its checks
 * prints the code of the failed check, which is the finding. A module whose doctor fails prints its code.
 */
export async function runDoctor(context: CommandContext): Promise<CommandResult> {
  const project = checkActiveProject(context.cwd);
  if (!project.ok) return failure(project.error.code);
  const stdout: string[] = [];
  const stderr: string[] = [];
  for (const registration of context.registry) {
    const report = await registration.doctor(project.value);
    if (report.ok) stdout.push(`${registration.name}: ${JSON.stringify(report.value, null, 2)}`);
    else stderr.push(`${registration.name}: ${report.error.code}: ${ERROR_MESSAGES[report.error.code]}`);
  }
  return { exitCode: stderr.length === 0 ? 0 : 1, stdout, stderr };
}
