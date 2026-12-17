import type { Writable } from 'node:stream';
import { checkActiveProject, runMcpServer } from '@internal/archive';
import { NAMES } from '@internal/contract';
import { failure, success } from './types.js';
import type { CommandResult } from './types.js';

/** What the server needs from its caller. The bin passes the real process; a test passes its own. */
export interface McpContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly input: AsyncIterable<Uint8Array | string>;
  readonly output: Writable;
}

/**
 * `mcp` serves recall search and show over stdio (contract 11). Claude Code starts it. The project comes only from the
 * environment of the session, never from the working folder or an argument, and it must pass all four checks before
 * the first message is read. A refusal prints its code and the fixed message of the code to stderr. Nothing but
 * protocol messages goes to stdout.
 */
export async function runMcpCommand(args: readonly string[], context: McpContext): Promise<CommandResult> {
  if (args.length > 0) return failure('BAD_INPUT');
  const root = context.env[NAMES.claudeProjectDirEnv];
  if (root === undefined || root === '') return failure('NOT_A_PROJECT');
  const project = checkActiveProject(root);
  if (!project.ok) return failure(project.error.code);
  const served = await runMcpServer(project.value, { input: context.input, output: context.output });
  return served.ok ? success() : failure(served.error.code);
}
