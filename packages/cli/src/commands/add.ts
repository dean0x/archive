import type { Readable } from 'node:stream';
import { addSession, checkActiveProject, letInSession } from '@internal/archive';
import type { AddReport, LetInReport } from '@internal/archive';
import { ADD_MAX_INPUT_BYTES, CLI_COMMAND_NAME, ERROR_MESSAGES, err, ok } from '@internal/contract';
import type { ErrorCode, Result } from '@internal/contract';
import { helpFor } from '../usage.js';
import { failure, success } from './types.js';
import type { CommandResult } from './types.js';

export interface AddContext {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** The entry that node runs (`process.argv[1]`). The worker is the same file. */
  readonly entry: string | undefined;
  readonly input: Readable & { readonly isTTY?: boolean };
}

/**
 * All of the input, or its first `max` bytes and one more, which the form refuses. An exporter can be slow, so there
 * is no time limit: the read ends at the end of the input or at an error.
 */
export function readInput(input: Readable, max: number): Promise<Result<Buffer>> {
  return new Promise(resolve => {
    if (input.destroyed || input.readableEncoding !== null) return resolve(err('IO_ERROR'));
    const chunks: Buffer[] = [];
    let size = 0;

    function finish(result: Result<Buffer>): void {
      input.off('data', onData).off('end', onEnd).off('close', onError);
      input.destroy();
      resolve(result);
    }

    function onError(): void {
      finish(err('IO_ERROR'));
    }

    function onEnd(): void {
      finish(ok(Buffer.concat(chunks)));
    }

    function onData(chunk: unknown): void {
      if (!Buffer.isBuffer(chunk)) return onError();
      chunks.push(chunk);
      size += chunk.length;
      if (size > max) finish(ok(Buffer.concat(chunks, max + 1)));
    }

    // Keep this listener on the one-use stream so a late I/O error cannot escape.
    input.on('error', onError).once('close', onError).once('end', onEnd).on('data', onData);
  });
}

/** The code and its fixed message, then the lines that say more. No line holds a value of the input. */
function refusal(code: ErrorCode, ...more: readonly (string | null)[]): CommandResult {
  const lines = more.filter(line => line !== null);
  return { exitCode: 1, stdout: [], stderr: [`${code}: ${ERROR_MESSAGES[code]}`, ...lines] };
}

const cutLines = (cut: number | null): readonly string[] =>
  (cut === null ? [] : [`line ${cut} is cut and was left out`]);

export function reportLines(report: AddReport): CommandResult {
  switch (report.outcome) {
    case 'stored': return {
      exitCode: 0, stdout: [`added ${report.added} events, ${report.known} were there already`],
      stderr: cutLines(report.cut),
    };
    case 'held': return {
      exitCode: 1, stdout: [],
      stderr: [
        ...cutLines(report.cut),
        `held: the session is like a forgotten one. To store it, run: ${CLI_COMMAND_NAME} add --held ${report.sessionId}`,
      ],
    };
    case 'refused': return refusal(
      report.code, report.detail,
      report.partial ? 'A part of the session is stored. Send the same full session again.' : null,
    );
    default: {
      const unreachable: never = report;
      return unreachable;
    }
  }
}

function letInLines(report: LetInReport): CommandResult {
  if (report.outcome === 'refused') return refusal(report.code, report.detail);
  // A send has no file that the worker can read, so only a new send stores it.
  const next = report.way === 'add' ? 'Send it again to store it.' : 'The archive worker reads it.';
  const failed = report.started ? [] : ['The worker did not start. The next worker sees the session.'];
  return { ...success(`the session is let in. ${next}`), stderr: failed };
}

/** `add` stores one session from stdin, and `add --held <session id>` lets a held one in. */
export async function runAdd(args: readonly string[], context: AddContext): Promise<CommandResult> {
  const held = args.length === 2 && args[0] === '--held';
  if (!held && args.length !== 0) return failure('BAD_INPUT');
  if (!held && context.input.isTTY === true) {
    return { exitCode: 1, stdout: [], stderr: helpFor(['add', '--help']) ?? [] };
  }
  const project = checkActiveProject(context.cwd);
  if (!project.ok) return failure(project.error.code);
  const { env, entry } = context;
  if (held) {
    if (entry === undefined) return failure('INTERNAL');
    const done = await letInSession(project.value, args[1] as string, { env, entry });
    return done.ok ? letInLines(done.value) : failure(done.error.code);
  }
  const read = await readInput(context.input, ADD_MAX_INPUT_BYTES);
  if (!read.ok) return failure(read.error.code);
  const done = await addSession(project.value, read.value, { env });
  return done.ok ? reportLines(done.value) : failure(done.error.code);
}
