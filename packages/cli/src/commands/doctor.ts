import { checkActiveProject, loadLifecycle } from '@internal/archive';
import { ERROR_MESSAGES, NAMES } from '@internal/contract';
import type { ErrorCode } from '@internal/contract';
import { failure } from './types.js';
import type { CommandContext, CommandResult } from './types.js';

const PURGE_UNFINISHED = 'A purge did not finish. Run "uninstall --purge" to remove the data that is left.';
const REMOVAL_REFUSED = 'The project folder or the git folder is writable by other users. A purge refuses until you remove that permission.';

/**
 * A project that is not active can still hold the data of a purge that stopped halfway. Name that after the code of
 * the failed check, with fixed text only.
 */
async function reportWithoutProject(context: CommandContext, code: ErrorCode): Promise<CommandResult> {
  const failed = failure(code);
  const loaded = await loadLifecycle();
  if (!loaded.ok) return failed;
  const found = loaded.value.findPurgeLeftover(context.cwd);
  if (!found.ok || (found.value.folders === 0 && !found.value.anchor)) return failed;
  const notes = found.value.removalRefused ? [PURGE_UNFINISHED, REMOVAL_REFUSED] : [PURGE_UNFINISHED];
  return { ...failed, stderr: [...failed.stderr, ...notes] };
}

/**
 * `doctor`: print the report of every registered module as JSON of fixed fields. A project that fails its checks
 * prints the code of the failed check, which is the finding, and a note when a stopped purge left data. A module
 * whose doctor fails prints its code.
 */
export async function runDoctor(context: CommandContext): Promise<CommandResult> {
  const project = checkActiveProject(context.cwd);
  if (!project.ok) return reportWithoutProject(context, project.error.code);
  const stdout: string[] = [];
  const stderr: string[] = [];
  let note: string | undefined;
  for (const registration of context.registry) {
    const report = await registration.doctor(project.value);
    if (!report.ok) {
      stderr.push(`${registration.name}: ${report.error.code}: ${ERROR_MESSAGES[report.error.code]}`);
      continue;
    }
    if (registration.name === NAMES.archiveDir && typeof report.value === 'object' && report.value !== null &&
        'storeNote' in report.value && typeof report.value.storeNote === 'string') {
      const { storeNote, ...fields } = report.value;
      stdout.push(`${registration.name}: ${JSON.stringify(fields, null, 2)}`);
      note = storeNote;
    } else {
      stdout.push(`${registration.name}: ${JSON.stringify(report.value, null, 2)}`);
    }
  }
  if (note !== undefined) stdout.push(note);
  return { exitCode: stderr.length === 0 ? 0 : 1, stdout, stderr };
}
