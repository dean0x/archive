import { NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { readCache } from '../agents/cache-read.js';
import { sideOf } from '../agents/copies.js';
import { AGENT_READERS, LIST_LIMITS } from '../agents/readers.js';
import type { AgentReader } from '../agents/readers.js';
import { sessionPlaces } from '../agents/table.js';
import type { AgentRow, AgentTable } from '../agents/table.js';
import { wakeReader } from '../capture/spawn.js';
import type { SpawnFunction, StartReason } from '../capture/spawn.js';
import { statPath } from '../fsx.js';
import { scanAllHeaders } from '../store/headers.js';
import type { Timer } from './rpc.js';

/**
 * What the server for another agent starts: the wake flag and the capture worker, so that new sessions of the agent
 * are read, and the note job of the project. Nothing here fails a read: a flag or a start that fails is left to the
 * next one. A process with the recursion guard starts nothing.
 */

/** The server looks at the sources of its agent in this interval. */
const LOOK_MS = 180_000;
/** One look compares at most this many of the newest source files. */
const LOOK_FILES = 1_000;
/**
 * The looks in a row with no change of the sources that still wake for a new session that is not stored yet. A resumed
 * session keeps its old start time, so an idle server would wake with no end.
 */
const QUIET_WAKES = 5;

export type NoteEvent = 'SessionStart' | 'SessionEnd';

export interface WorkOptions {
  readonly env: NodeJS.ProcessEnv;
  /** The bin that the worker runs. With none, only the flag is raised. */
  readonly entry?: string;
  readonly readers?: readonly AgentReader[];
  readonly spawn?: SpawnFunction;
  /** The start of the note job of the project. The caller gives it: this package does not know the job. */
  readonly noteJob?: (p: ProjectRef, event: NoteEvent) => void;
  readonly now?: () => number;
}

export interface WorkContext {
  readonly p: ProjectRef;
  readonly row: AgentRow;
  readonly table: AgentTable;
  /** Asked again at each start of the server, so a project that stops being served gets none. */
  readonly served: () => boolean;
  readonly after: Timer;
}

export interface AgentWork {
  /** One time, when the server knows that it serves. */
  start(): void;
  /** Before a tool call: a wake with the fewest rights, and never the note job. */
  toolCall(): void;
  /** At the end of the input. It waits for no worker. */
  end(): void;
}

export function createAgentWork(context: WorkContext, options: WorkOptions): AgentWork {
  const { p, row, table, served, after } = context;
  const serverReason = row.endsHard ? 'watch' : 'server';
  const internal = options.env[NAMES.internalEnv] !== undefined;
  const began = (options.now ?? Date.now)();
  let started = false;
  let ended = false;
  let stopLook: (() => void) | undefined;
  let seen = '';
  let quietLooks = 0;
  let knowsNewSession = false;

  function wake(reason: StartReason): void {
    wakeReader(p, reason, {
      env: options.env, entry: options.entry, table, ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
    });
  }

  /** The root, and the work folders that a scan kept. A look asks Git nothing. */
  function knownFolders(): readonly string[] {
    const cache = readCache(p);
    return [...new Set([p.root, ...(cache.ok ? cache.value.folders : [])])];
  }

  /** Size and time of the newest source files of the agent. No content is read. */
  function sources(): string {
    const reader = (options.readers ?? AGENT_READERS).find(one => one.agent === row.key);
    const places = sessionPlaces(row, options.env);
    if (reader === undefined || !places.ok) return '';
    const given = places.value ?? (reader.projectPlaces === undefined ? undefined : []);
    if (given === undefined) return '';
    // A database is not opened here. A write that is only in its log changes the log, not the main file.
    if (reader.watched !== undefined) {
      return reader.watched(given, reader.projectPlaces === undefined ? [] : knownFolders()).map(path => {
        const stat = statPath(path);
        return stat.ok && stat.value !== undefined ? `${path}\0${stat.value.size}\0${stat.value.mtimeNs}` : '';
      }).join('\0');
    }
    const listed = reader.list(given, LIST_LIMITS);
    if (!listed.ok) return '';
    return listed.value.sessions.flatMap(session => session.files)
      .toSorted((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, LOOK_FILES)
      .map(file => `${file.path}\0${file.size}\0${file.mtimeMs}`)
      .join('\0');
  }

  /** True when the store holds a session of the agent that began after the server. */
  function newSessionKnown(): boolean {
    if (knowsNewSession) return true;
    const headers = scanAllHeaders(p);
    knowsNewSession = headers.ok &&
      headers.value.some(header => Date.parse(header.started_at) > began && sideOf(p, header)?.agent === row.key);
    return knowsNewSession;
  }

  function look(): void {
    if (served()) {
      const now = sources();
      const changed = now !== seen;
      seen = now;
      quietLooks = changed ? 0 : Math.min(quietLooks + 1, QUIET_WAKES + 1);
      // An agent can make its session file after the start of the server, where no look has seen it yet. The looks
      // go on, so a file that comes later is a change.
      if (changed || (quietLooks <= QUIET_WAKES && !newSessionKnown())) wake(serverReason);
    }
    stopLook = after(LOOK_MS, look);
  }

  function note(event: NoteEvent): void {
    try {
      options.noteJob?.(p, event);
    } catch {
      // A note job that does not start is left to the next start.
    }
  }

  return {
    start() {
      if (internal || started || ended || !served()) return;
      started = true;
      seen = sources();
      wake(serverReason);
      note('SessionStart');
      stopLook = after(LOOK_MS, look);
    },
    toolCall() {
      if (!internal) wake('tool');
    },
    end() {
      if (ended) return;
      ended = true;
      stopLook?.();
      if (internal || !served()) return;
      wake(serverReason);
      note('SessionEnd');
    },
  };
}
