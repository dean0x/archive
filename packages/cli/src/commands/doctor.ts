import { missingRunnerNote, openRunnerNote } from '@dean0x/curation';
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

/** A stand-alone project with no curator yet. A managed project is refused `init`, so it gets no line. */
function choiceIsOpen(report: unknown): boolean {
  const found = report as { readonly runner?: { readonly state?: unknown; readonly managed?: unknown } } | null | undefined;
  return found?.runner?.state === 'open' && found.runner.managed !== true;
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
  const reports: { name: string; value: unknown }[] = [];
  let curationSetup: string | undefined;
  const notes: string[] = [];
  for (const registration of context.registry) {
    const report = await registration.doctor(project.value);
    if (!report.ok) {
      stderr.push(`${registration.name}: ${report.error.code}: ${ERROR_MESSAGES[report.error.code]}`);
      continue;
    }
    const { name } = registration;
    const { value } = report;
    if (name === NAMES.curationDir && typeof value === 'object' && value !== null &&
        'setup' in value && typeof value.setup === 'string') {
      const { setup, ...fields } = value;
      curationSetup = setup;
      reports.push({ name, value: fields });
    } else {
      reports.push({ name, value });
    }
  }
  for (const { name, value } of reports) {
    if (name !== NAMES.archiveDir || typeof value !== 'object' || value === null) {
      stdout.push(`${name}: ${JSON.stringify(value, null, 2)}`);
      continue;
    }
    const { storeNote, storeWriteNote, sharedNumberNote, waitingNote, otherAgentsNotes, hookNote, ...fields } =
      value as Record<string, unknown>;
    const others = Array.isArray(otherAgentsNotes) ? otherAgentsNotes as unknown[] : [];
    notes.push(...[storeNote, storeWriteNote, sharedNumberNote, waitingNote, ...others, hookNote]
      .filter(note => typeof note === 'string'));
    const summary = fields.setup === 'ok' && curationSetup !== undefined ? { ...fields, setup: curationSetup } : fields;
    stdout.push(`${name}: ${JSON.stringify(summary, null, 2)}`);
  }
  const unsupported = reports.some(({ name }) => name === NAMES.curationDir) ? missingRunnerNote(project.value, true) : undefined;
  const lessons = reports.some(({ name, value }) => name === NAMES.curationDir && choiceIsOpen(value));
  const runnerNote = unsupported ?? (lessons ? openRunnerNote(project.value) : undefined);
  stdout.push(...notes, ...(runnerNote === undefined ? [] : [runnerNote]));
  return { exitCode: stderr.length === 0 ? 0 : 1, stdout, stderr };
}
