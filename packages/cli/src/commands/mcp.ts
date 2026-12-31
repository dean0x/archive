import type { Writable } from 'node:stream';
import { checkActiveProject, runAgentMcpServer, runMcpServer } from '@internal/archive';
import type { AgentServerOptions, AgentTable } from '@internal/archive';
import { sessionLessons, triggerNoteJob } from '@dean0x/curation';
import { NAMES } from '@internal/contract';
import { failure, success } from './types.js';
import type { CommandResult } from './types.js';

/** What the server needs from its caller. The bin passes the real process; a test passes its own. */
export interface McpContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly input: AsyncIterable<Uint8Array | string>;
  readonly output: Writable;
  /** The folder of the process. Only the server for another agent reads it. */
  readonly cwd?: () => string;
  /** The agents of the server for another agent. A test passes its own table. */
  readonly table?: AgentTable;
  readonly after?: AgentServerOptions['after'];
  /** The bin that runs. The server for another agent starts its workers from it. */
  readonly entry?: string | undefined;
  /** How a worker of the archive starts. A test passes its own, so that no process starts. */
  readonly spawn?: AgentServerOptions['spawn'];
  /** The note job of the server for another agent. A test passes its own, so that no process starts. */
  readonly noteJob?: typeof triggerNoteJob;
  /** Ends the input. The server for another agent calls it at a stop signal. */
  readonly stop?: () => void;
}

const AGENT_OPTION = '--agent';
/** An agent can stop its servers with a signal and never close their input. Codex does so at its end. */
const STOP_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

/**
 * `mcp` serves recall search and show over stdio (contract 11). Claude Code starts it. The project comes only from the
 * environment of the session, never from the working folder or an argument, and it must pass all four checks before
 * the first message is read. A refusal prints its code and the fixed message of the code to stderr. Nothing but
 * protocol messages goes to stdout.
 *
 * `mcp --agent <key>` is the server for another agent. Its project comes only from the folder of the process. It never
 * refuses a project: where it may not serve, it is quiet.
 */
export async function runMcpCommand(args: readonly string[], context: McpContext): Promise<CommandResult> {
  const [option, agent] = args;
  if (args.length === 2 && option === AGENT_OPTION && agent !== undefined) return serveAgent(agent, context);
  if (args.length > 0) return failure('BAD_INPUT');
  const root = context.env[NAMES.claudeProjectDirEnv];
  if (root === undefined || root === '') return failure('NOT_A_PROJECT');
  const project = checkActiveProject(root);
  if (!project.ok) return failure(project.error.code);
  const served = await runMcpServer(project.value, { input: context.input, output: context.output });
  return served.ok ? success() : failure(served.error.code);
}

/** The server joins the two packages: the archive serves, and curation gives the lessons and the note job. */
async function serveAgent(agent: string, context: McpContext): Promise<CommandResult> {
  const { input, output, table, after, entry, spawn, stop, noteJob = triggerNoteJob } = context;
  // The project comes from the folder of the process only, so no other folder name goes on.
  const { [NAMES.claudeProjectDirEnv]: _ignored, ...env } = context.env;
  // The first signal ends the input, so the server still wakes the reader for the last turn. The same signal again
  // stops the process.
  if (stop !== undefined) for (const signal of STOP_SIGNALS) process.once(signal, stop);
  const served = await runAgentMcpServer(agent, { input, output }, {
    env,
    cwd: context.cwd ?? (() => process.cwd()),
    lessons: p => sessionLessons(p, env),
    noteJob: (p, event) => noteJob(p, event, { entry, env }),
    ...(entry === undefined ? {} : { entry }),
    ...(spawn === undefined ? {} : { spawn }),
    ...(table === undefined ? {} : { table }),
    ...(after === undefined ? {} : { after }),
  });
  if (stop !== undefined) for (const signal of STOP_SIGNALS) process.off(signal, stop);
  return served.ok ? success() : failure(served.error.code);
}
