import { ERROR_MESSAGES, NAMES, escapeTerminalJson } from '@internal/contract';
import type { Doctor, ErrorCode, ProjectRef } from '@internal/contract';
import { CURATION_ERROR_CODES, toContractResult } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { formatList, formatMutation, formatPromote, formatPurge, formatShow, formatStatus, terminalLine } from '../core/report.js';
import { curatorNotice } from './call-history.js';
import { commands } from './commands.js';
import type { CommandDescriptor, CommandOptions } from './commands.js';
import type { DoctorReport } from './doctor.js';
import { logCurationError } from './errlog.js';
import { lifecycle } from './lifecycle.js';
import { archive as realArchive } from './ports.js';
import type { ArchivePort } from './ports.js';
import { unsupportedRecordMessage } from './project-record.js';

// The `curation <sub>` commands of the command line. The cli prints contract error codes only: a curation code is
// mapped here, at the boundary, and the curation errors log keeps the curation code.

export const CURATION_SUBCOMMANDS = Object.freeze([
  'status', 'list', 'show', 'pin', 'unpin', 'retire', 'accept', 'restore', 'purge', 'promote', 'doctor',
] as const);
export type CurationSubcommand = (typeof CURATION_SUBCOMMANDS)[number];

export interface CliContext {
  /** The folder that the command runs in. The project is the active project that holds it. */
  readonly cwd: string;
}

/** The lines to print and the exit code. The shape of the result of a lifecycle command of the cli. */
export interface CliResult {
  readonly exitCode: 0 | 1;
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
}

/** The seams of a test. The real bin passes none. */
export interface CliDeps {
  readonly archive?: Pick<ArchivePort, 'checkActiveProject' | 'guardPath' | 'scanSecrets'>;
  readonly command?: CommandOptions;
  readonly doctor?: Doctor<DoctorReport>;
}

interface Printed {
  readonly text: string;
  readonly exitCode: 0 | 1;
}

const printed = (text: string, exitCode: 0 | 1 = 0): Printed => ({ text, exitCode });

function failure(code: ErrorCode): CliResult {
  return { exitCode: 1, stdout: [], stderr: [`${code}: ${ERROR_MESSAGES[code]}`] };
}

const isCurationCode = (code: string): boolean => (CURATION_ERROR_CODES as readonly string[]).includes(code);

/** A failed command prints the contract code, and the log keeps the curation code that the contract code stands for. */
function refuse(p: ProjectRef | undefined, failed: Extract<ShellResult<never>, { readonly ok: false }>, deps: CliDeps): CliResult {
  const { error } = failed;
  if ('matches' in error && error.matches !== undefined) {
    return { exitCode: 1, stdout: [], stderr: [error.message, ...error.matches.map(({ id, line }) => `${id}  ${terminalLine(line)}`)] };
  }
  const crossed = toContractResult(failed);
  if (p !== undefined && isCurationCode(failed.error.code)) {
    logCurationError(p, { code: failed.error.code }, { archive: deps.archive ?? realArchive });
  }
  return failure(crossed.ok ? 'INTERNAL' : crossed.error.code);
}

function execute<Args, Report>(
  descriptor: CommandDescriptor<Args, Report>, rest: readonly string[], p: ProjectRef, options: CommandOptions | undefined,
  print: (report: Report, args: Args) => Printed,
): ShellResult<Printed> {
  const args = descriptor.parse(rest);
  if (!args.ok) return args;
  const report = descriptor.run(p, args.value, options);
  return report.ok ? { ok: true, value: print(report.value, args.value) } : report;
}

async function dispatch(sub: CurationSubcommand, rest: readonly string[], p: ProjectRef, deps: CliDeps): Promise<ShellResult<Printed>> {
  const options = deps.command;
  switch (sub) {
    case 'status': return execute(commands.status, rest, p, options, report => {
      const notice = report.installed ? curatorNotice(p, deps.archive ?? realArchive) : undefined;
      return printed([formatStatus(report), notice].filter(Boolean).join('\n'));
    });
    case 'list': return execute(commands.list, rest, p, options, (report, args) =>
      printed(args.json ? escapeTerminalJson(JSON.stringify(report, null, 2)) : formatList(report)));
    case 'show': return execute(commands.show, rest, p, options, (report, args) =>
      printed(args.json ? escapeTerminalJson(JSON.stringify(report, null, 2)) : formatShow(report)));
    case 'purge': return execute(commands.purge, rest, p, options, report => printed(formatPurge(report)));
    case 'pin': return execute(commands.pin, rest, p, options, report => printed(formatMutation(report)));
    case 'unpin': return execute(commands.unpin, rest, p, options, report => printed(formatMutation(report)));
    case 'retire': return execute(commands.retire, rest, p, options, report => printed(formatMutation(report)));
    case 'accept': return execute(commands.accept, rest, p, options, report => printed(formatMutation(report)));
    case 'restore': return execute(commands.restore, rest, p, options, report => printed(formatMutation(report)));
    // A promotion that ends in a conflict changed nothing. The report says why, and the exit code says that it failed.
    case 'promote':
      return execute(commands.promote, rest, p, options, report => printed(formatPromote(report), report.kind === 'conflict' ? 1 : 0));
    case 'doctor': {
      if (rest.length > 0) return { ok: false, error: { code: 'BAD_INPUT', message: ERROR_MESSAGES.BAD_INPUT } };
      const report = await (deps.doctor ?? lifecycle.doctor)(p);
      return report.ok ? { ok: true, value: printed(`${NAMES.curationDir}: ${JSON.stringify(report.value, null, 2)}`) } : report;
    }
    default: {
      const unreachable: never = sub;
      return unreachable;
    }
  }
}

/**
 * Run one `curation <sub>` command. `argv` holds the subcommand and its arguments. The subcommand and every argument
 * are checked before any store opens, and an argument is never echoed in an error. The project is the active project
 * of the working folder, as for the lifecycle commands. A failure prints one contract code with its fixed message.
 */
export async function runCommand(argv: readonly string[], context: CliContext, deps: CliDeps = {}): Promise<CliResult> {
  const sub = CURATION_SUBCOMMANDS.find(name => name === argv[0]);
  if (sub === undefined) return failure('BAD_INPUT');
  const project = (deps.archive ?? realArchive).checkActiveProject(context.cwd);
  if (!project.ok) {
    const { error } = project;
    if (error.code === 'UNSUPPORTED_PROJECT_RECORD') {
      return { exitCode: 1, stdout: [], stderr: [`${error.code}: ${unsupportedRecordMessage(error.schema)}`] };
    }
    return failure(error.code);
  }
  const done = await dispatch(sub, argv.slice(1), project.value, deps);
  if (!done.ok) return refuse(project.value, done, deps);
  return { exitCode: done.value.exitCode, stdout: [done.value.text], stderr: [] };
}
