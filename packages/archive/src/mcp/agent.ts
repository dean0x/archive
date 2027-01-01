import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { servedProject, stillServed } from '../agents/served.js';
import type { Served } from '../agents/served.js';
import { AGENT_TABLE } from '../agents/table.js';
import type { AgentTable } from '../agents/table.js';
import { checkActiveProject } from '../project.js';
import { SEARCH_TOOL, TOOLS, agentInstructions } from './instructions.js';
import { createRootsGate } from './roots.js';
import type { Dispatch, McpOffer, McpSession, Message, Timer } from './rpc.js';
import type { RecallTools } from './server.js';
import { createAgentWork } from './work.js';
import type { WorkOptions } from './work.js';

/**
 * The server for another agent: `mcp --agent <key>`. Its project is the one of the process folder, found one time at
 * the start. In every case that it may not serve, it is quiet: it completes the handshake with no tools and no text.
 */

export interface AgentServerOptions extends WorkOptions {
  /** The folder of the process. No other value names the project. */
  readonly cwd: () => string;
  readonly table?: AgentTable;
  /** The lessons of the project, their data frame first. The caller reads them: this package does not. */
  readonly lessons?: (p: ProjectRef) => string | undefined;
  /** The timers of the server. A test gives its own. */
  readonly after?: Timer;
}

const realTimer: Timer = (ms, fire) => {
  const timer = setTimeout(fire, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

/** True for a `file:` address of a folder that the project checks resolve to the project of the server. */
function sameProject(uri: string, p: ProjectRef): boolean {
  try {
    const folder = fileURLToPath(new URL(uri));
    if (!statSync(folder).isDirectory()) return false;
    const found = checkActiveProject(folder);
    return found.ok && found.value.projectId === p.projectId && found.value.root === p.root && found.value.storeDir === p.storeDir;
  } catch {
    return false;
  }
}

/** A key that the table does not know is `BAD_INPUT`. */
export function openAgentSession(
  agent: string, options: AgentServerOptions, toolsOf: (p: ProjectRef) => RecallTools, dispatcher: (offer: McpOffer) => Dispatch,
): Result<McpSession> {
  const table = options.table ?? AGENT_TABLE;
  const row = table.find(one => one.key === agent);
  if (row === undefined) return err('BAD_INPUT');
  // An agent with no entry of ours can start one server for more than one project, so it gets no text of any.
  const mayServe = row.active && row.mcp !== 'none';
  const served = mayServe ? servedProject(row.key, options.cwd, options.env, checkActiveProject) : undefined;
  let quiet = served === undefined;

  /** True until the first search that succeeds has taken the lessons. `initialize` decides it one time. */
  let owedToSearch: boolean | undefined;

  function lessonsOf(p: ProjectRef): string | undefined {
    try {
      return options.lessons?.(p);
    } catch {
      // Lessons that can not be read are no lessons, never a failed call.
      return undefined;
    }
  }

  const after = options.after ?? realTimer;
  const work = served === undefined ? undefined : createAgentWork(
    { p: served.p, row, table, served: () => !quiet && stillServed(served, agent), after }, options,
  );
  /** True from the step where the server knows that it serves: the handshake, or the answer about the roots. */
  let startDue = false;

  async function call(to: Served, name: string, args: Message): Promise<Result<string>> {
    if (!stillServed(to, agent)) return err('NOT_ACTIVE');
    work?.toolCall();
    const tools = toolsOf(to.p);
    const found = await (name === SEARCH_TOOL ? tools.search(args) : tools.show(args));
    // The project can stop being served while the tool works. Then nothing of it goes out.
    if (!stillServed(to, agent)) return err('NOT_ACTIVE');
    if (name !== SEARCH_TOOL || !found.ok || owedToSearch !== true) return found;
    owedToSearch = false;
    const lessons = lessonsOf(to.p);
    return lessons === undefined ? found : ok(`${lessons}\n\n${found.value}`);
  }

  const offer: McpOffer = {
    hello(client) {
      if (quiet || served === undefined) return { capabilities: {} };
      const roots = Object.hasOwn(client, 'roots');
      if (roots) gate.declare();
      else startDue = true;
      // A client with roots gets no lesson before they are known.
      const way = roots && row.wayOut === 'instructions' ? 'first-search' : row.wayOut;
      owedToSearch ??= way === 'first-search' || way === null;
      const lessons = way === 'instructions' && stillServed(served, agent) ? lessonsOf(served.p) : undefined;
      return { capabilities: { tools: {} }, instructions: agentInstructions(lessons) };
    },
    tools: () => (quiet ? [] : TOOLS),
    call: (name, args) => (quiet || served === undefined ? undefined : call(served, name, args)),
  };

  const gate = createRootsGate({
    dispatch: dispatcher(offer),
    agrees: uri => served !== undefined && sameProject(uri, served.p),
    refuse: () => { quiet = true; },
    settled: () => { startDue = true; },
    after,
  });

  return ok({
    receive: message => gate.receive(message),
    wait: () => gate.wait(),
    expired: () => gate.expired(),
    written: () => {
      if (startDue) work?.start();
    },
    async close() {
      const replies = await gate.close();
      work?.end();
      return replies;
    },
  });
}
