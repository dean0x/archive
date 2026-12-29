import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { readDecision } from '../agents/decision.js';
import { AGENT_TABLE } from '../agents/table.js';
import type { AgentRow, AgentTable } from '../agents/table.js';
import { homeOf } from '../install/agent-entries.js';
import { isListed, readMachineFile } from '../install/machine-file.js';
import { checkActiveProject, checkInstallRoot, isManagedOnDisk, recheckProject } from '../project.js';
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

interface Served {
  readonly p: ProjectRef;
  readonly home: string;
}

const realTimer: Timer = (ms, fire) => {
  const timer = setTimeout(fire, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

/** Active, not managed, on the machine list with the same id, root and store, and the agent is not off. */
function stillServed({ p, home }: Served, agent: string): boolean {
  if (!recheckProject(p).ok) return false;
  const managed = isManagedOnDisk(p);
  if (!managed.ok || managed.value) return false;
  const machine = readMachineFile(home);
  if (!machine.ok || machine.value.state !== 'valid' || !isListed(machine.value.file, p)) return false;
  const decision = readDecision(p);
  return decision.state === 'absent' || (decision.state === 'valid' && !decision.decision.off.includes(agent));
}

/** The project of a folder that passes the four checks, and is not the home folder or the root folder. */
function projectOf(folder: string, home: string): ProjectRef | undefined {
  const project = checkInstallRoot(folder).ok ? checkActiveProject(folder) : undefined;
  if (project === undefined || !project.ok) return undefined;
  const { root } = project.value;
  return root !== home && checkInstallRoot(root).ok ? project.value : undefined;
}

function servedProject(row: AgentRow, options: AgentServerOptions): Served | undefined {
  if (!row.active) return undefined;
  const home = homeOf(options.env);
  if (home === undefined) return undefined;
  try {
    const p = projectOf(options.cwd(), home);
    const served = p === undefined ? undefined : { p, home };
    return served !== undefined && stillServed(served, row.key) ? served : undefined;
  } catch {
    // A folder of the process that is gone names no project.
    return undefined;
  }
}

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
  const served = servedProject(row, options);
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
    if (name !== SEARCH_TOOL) return tools.show(args);
    const found = await tools.search(args);
    if (!found.ok || owedToSearch !== true) return found;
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
      const lessons = way === 'instructions' ? lessonsOf(served.p) : undefined;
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
