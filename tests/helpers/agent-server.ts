// A project that the server for another agent serves, its table with that agent active, and the messages of a client
// with roots. Each project has its own home folder, so no test reads the machine list of another one.
import { mkdtempSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ProjectRef } from '@internal/contract';
import { AGENT_TABLE } from '../../packages/archive/src/agents/table.js';
import type { AgentTable } from '../../packages/archive/src/agents/table.js';
import { install } from '../../packages/archive/src/install/install.js';
import { listProject } from '../../packages/archive/src/install/machine-file.js';
import { checkActiveProject } from '../../packages/archive/src/project.js';
import { initializedRoot, unwrap } from './archive-project.js';

/** The table with these agents active, and with this way out for each of them. */
export const activeTable = (
  wayOut: AgentTable[number]['wayOut'] = null, keys: readonly string[] = ['codex'],
): AgentTable => AGENT_TABLE.map(row => (keys.includes(row.key) ? { ...row, active: true, wayOut } : row));

export interface ServedProject {
  readonly root: string;
  readonly p: ProjectRef;
  readonly home: string;
}

export const newHome = (): string => realpathSync(mkdtempSync(join(homedir(), 'agent-home-')));

/** An installed project on the machine list of its own home. */
export function servedProject(root: string = initializedRoot(true)): ServedProject {
  const p = unwrap(checkActiveProject(root));
  unwrap(install(p));
  const home = newHome();
  unwrap(listProject(p, home));
  return { root: p.root, p, home };
}

export const rootsClient = (version: string) => ({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: version, capabilities: { roots: { listChanged: true } }, clientInfo: { name: 'test', version: '1' } },
});
export const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };
export const rootsChanged = { jsonrpc: '2.0', method: 'notifications/roots/list_changed' };
export const listTools = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/list' });
export const rootsReply = (n: number, ...folders: readonly string[]) => ({
  jsonrpc: '2.0', id: `roots-${n}`, result: { roots: folders.map(folder => ({ uri: pathToFileURL(folder).href })) },
});
export const rootsRequest = (n: number) => ({ jsonrpc: '2.0', id: `roots-${n}`, method: 'roots/list' });

/** The timers of a server. A test fires them by their length, so no test waits for a real one. */
export function manualTimers() {
  let armed: { ms: number; fire: () => void }[] = [];
  return {
    after(ms: number, fire: () => void): () => void {
      const timer = { ms, fire };
      armed.push(timer);
      return () => { armed = armed.filter(one => one !== timer); };
    },
    armed: (ms: number): number => armed.filter(one => one.ms === ms).length,
    fire(ms: number): void {
      const due = armed.filter(one => one.ms === ms);
      armed = armed.filter(one => one.ms !== ms);
      for (const timer of due) timer.fire();
    },
  };
}
