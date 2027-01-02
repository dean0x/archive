import { isAbsolute, join, normalize, sep } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { Result, SOURCE_KEYS } from '@internal/contract';
import { system } from '../system.js';

/**
 * The fixed facts of each agent: data and small pure functions. The hook parent loads this module through the start
 * of the worker, so it imports only the contract and `node:path`.
 */

export interface AgentVariable {
  readonly name: string;
  /** The session paths below what the variable names, `''` for itself. */
  readonly below: readonly string[];
}

export interface AgentRow {
  readonly key: (typeof SOURCE_KEYS)[number];
  readonly product: string;
  /** The variables that move the sessions of the agent. The first one that is set wins. */
  readonly variables: readonly AgentVariable[];
  /**
   * The session paths below HOME with no variable, `*` for one name. `null`: the sessions are in the project. For a
   * reader with places of a project, these paths say where it finds them.
   */
  readonly place: readonly string[] | null;
  /** An empty variable counts as not set. Without this, an empty variable is a bad value. */
  readonly emptyIsUnset?: true;
  /** The trust class: 1 has a proven mark of the person, 2 has none, 3 is a source in the project. */
  readonly class: 1 | 2 | 3;
  /** How lessons reach the agent. `null`: not decided yet. */
  readonly wayOut: 'start-hook' | 'instructions' | 'first-search' | 'none' | null;
  /** `file`: our entry is a file of our own. */
  readonly mcp: 'command' | 'insert' | 'file' | 'none' | null;
  /** Our hook in the agent. `present`: the hooks that `init` installs in Claude Code. */
  readonly hook: 'present' | 'insert' | 'file' | 'none' | null;
  /** The agent stops its servers without a warning. */
  readonly endsHard?: true;
  /** Only an active agent is read and set up. */
  readonly active: boolean;
  /** The version of the agent that passed the checks. Absent: none did yet. */
  readonly proof?: string;
  /** Why the agent has no search of the archive, as the end of a line of `doctor`. */
  readonly noSearch?: string;
}

export type AgentTable = readonly AgentRow[];

const at = (name: string, ...below: string[]): AgentVariable => ({ name, below });
const QWEN = ['projects/*/chats', 'projects/*/chats/archive'] as const;

const ROWS: AgentTable = Object.freeze<AgentRow[]>([
  {
    key: 'claude-code', product: 'Claude Code', variables: [at('CLAUDE_CONFIG_DIR', 'projects')],
    place: ['.claude/projects'], emptyIsUnset: true, class: 1, wayOut: 'start-hook', mcp: 'command', hook: 'present',
    active: true,
  },
  {
    key: 'codex', product: 'Codex', variables: [at(NAMES.codexHomeEnv, 'sessions', 'archived_sessions')],
    place: ['.codex/sessions', '.codex/archived_sessions'], class: 2, wayOut: 'first-search', mcp: 'command', hook: 'none',
    active: true, proof: '0.180.0',
  },
  {
    key: 'opencode', product: 'OpenCode',
    variables: [at('OPENCODE_DB', ''), at('XDG_DATA_HOME', 'opencode/opencode.db')],
    place: ['.local/share/opencode/opencode.db'], emptyIsUnset: true, class: 2, wayOut: 'instructions', mcp: 'insert',
    hook: 'none', active: true, proof: '2.7.0',
  },
  {
    key: 'goose', product: 'Goose',
    variables: [at('GOOSE_PATH_ROOT', 'data/sessions/sessions.db'), at('XDG_DATA_HOME', 'goose/sessions/sessions.db')],
    place: ['.local/share/goose/sessions/sessions.db'], emptyIsUnset: true, class: 2, wayOut: 'instructions', mcp: 'file',
    hook: 'none', active: true, proof: '1.64.0',
  },
  {
    key: 'pi', product: 'Pi',
    variables: [at('PI_CODING_AGENT_SESSION_DIR', ''), at('PI_CODING_AGENT_DIR', 'sessions')],
    place: ['.pi/agent/sessions'], class: 2, wayOut: 'first-search', mcp: 'insert', hook: 'none', active: true,
    proof: '1.12.0',
  },
  {
    key: 'kimi-code', product: 'Kimi Code', variables: [at('KIMI_CODE_HOME', 'sessions')],
    place: ['.kimi-code/sessions'], class: 2, wayOut: 'first-search', mcp: 'insert', hook: 'none', active: true,
    proof: '2.11.0',
  },
  {
    key: 'qwen-code', product: 'Qwen Code', variables: [at('QWEN_RUNTIME_DIR', ...QWEN), at('QWEN_HOME', ...QWEN)],
    place: QWEN.map(path => `.qwen/${path}`), class: 2, wayOut: 'start-hook', mcp: 'insert', hook: 'insert',
    active: true, proof: '0.35.0',
  },
  {
    // `GEMINI_CLI_HOME` stands for the home folder, so the folder of Gemini CLI is `.gemini` below it.
    key: 'gemini-cli', product: 'Gemini CLI', variables: [at('GEMINI_CLI_HOME', '.gemini/tmp/*/chats')],
    place: ['.gemini/tmp/*/chats'], emptyIsUnset: true, class: 2, wayOut: 'start-hook', mcp: 'insert', hook: 'insert',
    active: true, proof: '0.74.1',
  },
  {
    // The project list of Crush. Each project has its own database, which the reader finds by this list.
    key: 'crush', product: 'Crush',
    variables: [at('CRUSH_GLOBAL_DATA', 'projects.json'), at('XDG_DATA_HOME', 'crush/projects.json')],
    place: ['.local/share/crush/projects.json'], emptyIsUnset: true, class: 3, wayOut: 'instructions', mcp: 'insert',
    hook: 'none', endsHard: true, active: true, proof: '1.2.1',
  },
  {
    key: 'cline', product: 'Cline',
    variables: [at('CLINE_SESSION_DATA_DIR', ''), at('CLINE_DATA_DIR', 'sessions'), at('CLINE_DIR', 'data/sessions')],
    place: ['.cline/data/sessions'], emptyIsUnset: true, class: 2, wayOut: 'first-search', mcp: 'none', hook: 'none',
    active: true, proof: '3.0.77', noSearch: 'it starts one server for all projects',
  },
  {
    key: 'aider', product: 'Aider', variables: [],
    place: null, class: 3, wayOut: 'none', mcp: 'none', hook: 'none', active: true, proof: '0.86.2',
  },
  {
    key: 'copilot-cli', product: 'Copilot CLI', variables: [at('COPILOT_HOME', 'session-state/*/events.jsonl')],
    place: ['.copilot/session-state/*/events.jsonl'], class: 2, wayOut: 'start-hook', mcp: 'command', hook: 'file',
    active: false,
  },
]);

/** Windows reads only Claude Code. */
export const AGENT_TABLE: AgentTable = system.hasAccessList
  ? Object.freeze(ROWS.map(row => Object.freeze({ ...row, active: row.key === 'claude-code' }))) : ROWS;

/**
 * Is an agent other than Claude Code active? With none, this machine has no work for other agents: no list, no entry and
 * no decision that `init` or a worker writes for them.
 */
export const hasOtherAgent = (table: AgentTable): boolean => table.some(row => row.active && row.key !== 'claude-code');

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** A value that can name a folder or file of an agent: an absolute path in normal form, with no control character. */
export function isHomePath(value: string): boolean {
  return isAbsolute(value) && normalize(value) === value && !CONTROL.test(value);
}

/**
 * A place with `*` stands for each folder name at that point. `folder` is the part before the first one, and `below`
 * holds the names from there on. A place with no `*` is its own `folder`.
 */
export function splitPlace(place: string): { readonly folder: string; readonly below: readonly string[] } {
  const names = place.split(sep);
  const any = names.indexOf('*');
  return any < 0 ? { folder: place, below: [] } : { folder: names.slice(0, any).join(sep), below: names.slice(any) };
}

/** The names of the variables that move the sessions of the active agents. */
export function activeVariables(table: AgentTable = AGENT_TABLE): readonly string[] {
  return table.filter(row => row.active).flatMap(row => row.variables.map(variable => variable.name));
}

/**
 * The session paths of an agent in this environment. A variable that is set moves them: a bad value gives `BAD_INPUT`
 * and never the default place. `null` when the table has no path for this case.
 */
export function sessionPlaces(row: AgentRow, env: NodeJS.ProcessEnv): Result<readonly string[] | null> {
  for (const { name, below } of row.variables) {
    const value = env[name];
    if (value === undefined || (value === '' && row.emptyIsUnset)) continue;
    if (!isHomePath(value)) return err('BAD_INPUT');
    return ok(below.map(path => join(value, path)));
  }
  if (row.place === null) return ok(null);
  const home = env['HOME'];
  return home !== undefined && isHomePath(home) ? ok(row.place.map(path => join(home, path))) : err('BAD_INPUT');
}
