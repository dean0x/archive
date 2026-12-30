import { realpathSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ProjectRef, Result } from '@internal/contract';
import { isInstalled } from '../install/install.js';
import { readMachineFile, isListed } from '../install/machine-read.js';
import { checkInstallRoot, isManagedOnDisk, recheckProject } from '../project.js';
import { readDecision } from './decision-read.js';
import { isHomePath } from './table.js';

/**
 * May a project be served to another agent? The server for another agent and its start hook ask here. A hook parent
 * loads this module, so it loads no lock, no database and no reader.
 */

export interface Served {
  readonly p: ProjectRef;
  readonly home: string;
}

/** The real path of a folder, or `undefined` if there is no such folder. */
export function realFolder(path: string): string | undefined {
  try {
    const real = realpathSync(path);
    return statSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * HOME of the environment, or `undefined` if it is missing, no folder or the root folder: then there is no work on
 * this machine.
 */
export function homeOf(env: NodeJS.ProcessEnv): string | undefined {
  const home = env['HOME'];
  const real = home !== undefined && isHomePath(home) ? realFolder(home) : undefined;
  return real === undefined || real === dirname(real) ? undefined : real;
}

/** Active, installed, not managed, on the machine list with the same id, root and store, and the agent is not off. */
export function stillServed({ p, home }: Served, agent: string): boolean {
  if (!recheckProject(p).ok || !isInstalled(p)) return false;
  const managed = isManagedOnDisk(p);
  if (!managed.ok || managed.value) return false;
  const machine = readMachineFile(home);
  if (!machine.ok || machine.value.state !== 'valid' || !isListed(machine.value.file, p)) return false;
  const decision = readDecision(p);
  return decision.state === 'absent' || (decision.state === 'valid' && !decision.decision.off.includes(agent));
}

/**
 * The project of the folder of a process, if this agent is served in it: neither the folder nor the project root is the
 * home folder or the root folder. `find` checks the folder. The caller chooses it: a hook uses the fast checks.
 */
export function servedProject(
  agent: string, cwd: () => string, env: NodeJS.ProcessEnv, find: (folder: string) => Result<ProjectRef>,
): Served | undefined {
  const home = homeOf(env);
  if (home === undefined) return undefined;
  try {
    const folder = cwd();
    const project = checkInstallRoot(folder).ok ? find(folder) : undefined;
    if (project === undefined || !project.ok) return undefined;
    const p = project.value;
    if (p.root === home || !checkInstallRoot(p.root).ok) return undefined;
    const served = { p, home };
    return stillServed(served, agent) ? served : undefined;
  } catch {
    // A folder of the process that is gone names no project.
    return undefined;
  }
}
