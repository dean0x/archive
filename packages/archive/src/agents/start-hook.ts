import { isAbsolute, relative, sep } from 'node:path';
import { NAMES, err, ok, parseJson } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { wakeReader } from '../capture/spawn.js';
import type { WakeOptions } from '../capture/spawn.js';
import { resolveHookProject } from '../project.js';
import { realFolder, servedProject, stillServed } from './served.js';
import { AGENT_TABLE, isHomePath, sessionPlaces } from './table.js';
import type { AgentRow, AgentTable } from './table.js';

/**
 * `hook SessionStart --agent <key>`: the start hook in another agent. The hook parent loads this module, so it loads no
 * lock, no database, no index and no reader. The text is not from here: the caller reads it.
 */

export interface AgentStartOptions extends Pick<WakeOptions, 'env' | 'entry' | 'spawn'> {
  /** The folder of the process. No other value names the project. */
  readonly cwd: () => string;
  readonly table?: AgentTable;
}

export interface AgentStart {
  readonly p: ProjectRef;
  /** False for a session that has the start text already. */
  readonly loadsText: boolean;
  /** Is the project served still? Asked after the text is read, and before it goes out. */
  readonly served: () => boolean;
  /** Raise the wake flag and start a worker, if none is alive. */
  readonly wake: () => void;
}

/** A session with one of these sources keeps the text that it got before. */
const HAS_TEXT: ReadonlySet<unknown> = new Set(['resume', 'fork']);

/** Claude Code has its own hooks, and they take no key. */
const takesStartHook = (row: AgentRow): boolean => row.active && row.wayOut === 'start-hook' && row.key !== 'claude-code';

type Payload = Readonly<Record<string, unknown>>;

function startPayload(input: Result<string>): Result<Payload> {
  if (!input.ok) return input;
  const json = parseJson(input.value);
  if (!json.ok) return json;
  const { value } = json;
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    (value as Payload)['hook_event_name'] === 'SessionStart' ? ok(value as Payload) : err('BAD_INPUT');
}

function isBelow(folder: string, path: string): boolean {
  const rest = relative(folder, path);
  return rest !== '' && rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}

/**
 * True for a path below a known session place of the agent, up to the first folder that can have any name. The text of
 * the path is compared with the folder as written and with its links resolved. No file is opened: at the start of a
 * session it is not there yet.
 */
function inSessionPlaces(row: AgentRow, env: NodeJS.ProcessEnv, path: string): boolean {
  const places = sessionPlaces(row, env);
  if (!places.ok || places.value === null || !isHomePath(path)) return false;
  return places.value.some(place => {
    const names = place.split(sep);
    const any = names.indexOf('*');
    const folder = names.slice(0, any < 0 ? names.length : any).join(sep);
    const real = realFolder(folder);
    return isBelow(folder, path) || (real !== undefined && isBelow(real, path));
  });
}

/**
 * May the start hook of this agent act here? A refusal is a result, and the caller says nothing about it. Of the payload
 * only the event, the source and, to refuse it, the path of the session are read.
 */
export function openAgentStart(agent: string, input: Result<string>, options: AgentStartOptions): Result<AgentStart> {
  if (typeof agent !== 'string') return err('BAD_INPUT');
  const { env, cwd, entry, spawn, table = AGENT_TABLE } = options;
  if (env[NAMES.consentFileEnv] !== undefined || env[NAMES.internalEnv] !== undefined) return err('NOT_ACTIVE');
  const row = table.find(one => one.key === agent);
  if (row === undefined || !takesStartHook(row)) return err('NOT_ACTIVE');
  const payload = startPayload(input);
  if (!payload.ok) return payload;
  const source = payload.value['transcript_path'];
  if (typeof source === 'string' && !inSessionPlaces(row, env, source)) return err('BAD_INPUT');
  const served = servedProject(row.key, cwd, env, folder => resolveHookProject(folder, undefined, undefined, 'SessionStart'));
  if (served === undefined) return err('NOT_ACTIVE');
  const { p } = served;
  return ok({
    p,
    loadsText: !HAS_TEXT.has(payload.value['source']),
    served: () => stillServed(served, row.key),
    wake: () => wakeReader(p, 'server', { env, entry, table, ...(spawn === undefined ? {} : { spawn }) }),
  });
}
