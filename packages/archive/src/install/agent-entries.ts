import { realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { NAMES, err, ok, parseJson } from '@internal/contract';
import type { ErrorCode, MachineEntry, ProjectRef, Result } from '@internal/contract';
import { readDecision } from '../agents/decision.js';
import { homeOf, realFolder } from '../agents/served.js';
import { AGENT_TABLE, isHomePath } from '../agents/table.js';
import type { AgentRow, AgentTable } from '../agents/table.js';
import { statPath } from '../fsx.js';
import { workFoldersOf } from '../git.js';
import { isManagedOnDisk } from '../project.js';
import {
  AGENT_HOOK_TIMEOUT_MS, agentHookCommand, hookParts, insideRoot, shellQuote, storedAgentHookParts,
} from './hook-command.js';
import type { HookCommandParts, HookCommandSource } from './hook-command.js';
import { isInstalled } from './install.js';
import {
  hasLivingProject, holdingMachineFile, isListed, readMachineFile, removeEntry, setEntry, unlistProject,
} from './machine-file.js';
import { NOT_FOUND, runProgram } from './mcp-register.js';
import type { ProgramRun } from './mcp-register.js';
import {
  insertElement, insertIntoFile, insertMember, readGuarded, removeBackup, removeElement, removeFromFile, removeMember,
  replaceElement, replaceInFile, replaceMember, unnamedBackup,
} from './text-insert.js';
import type { FileChangeOptions, Insertion } from './text-insert.js';

/**
 * Our entries in the settings of other agents on this machine: the MCP entry and, for some agents, a start hook. The
 * machine file keeps what we wrote, so that only our own text is ever replaced or removed. An entry that a person
 * made or changed stays. No text of a settings file goes into a result, a note or a log. A hook process never loads
 * this module.
 */

type Kind = MachineEntry['kind'];

interface Way {
  /** The variable that moves the folder of the settings. */
  readonly variable?: string;
  /** A variable that moves it to a place that is not proven. With it set, there is no entry. */
  readonly unproven?: string;
  /** A variable that stands for HOME: the folder of the settings is below the folder that it names. */
  readonly homeVariable?: string;
  /** The folder below HOME without a variable. */
  readonly folder: string;
  readonly file: string;
  /**
   * `true`: the entry is a member of `mcpServers` in a JSON file, and only our insert adds it. `false`: only the
   * program reads and writes it.
   */
  readonly json: boolean;
  /** The variables that the agent does not give to our server. Our entry carries each one that is set. */
  readonly carried?: readonly string[];
  /** The program of the agent, and the words that add our server. Only for a file that we do not write. */
  readonly command?: {
    readonly program: string;
    readonly add: (node: string, args: readonly string[], env: Variables) => readonly string[];
  };
  readonly startHook?: true;
}

/** The variables of an entry, and their values. */
type Variables = Readonly<Record<string, string>>;

/** What an entry of ours holds: the two paths of our command, and the variables that it carries. */
interface Ours extends HookCommandParts {
  readonly env: Variables;
}

const server = NAMES.mcpServer;
/**
 * The ways into each agent. An agent with no row here gets nothing. A test reads the rows, so that the setup of the tests
 * blocks each program and variable that they name.
 */
export const WAYS: Readonly<Partial<Record<AgentRow['key'], Way>>> = Object.freeze<Partial<Record<AgentRow['key'], Way>>>({
  codex: {
    variable: NAMES.codexHomeEnv, carried: [NAMES.codexHomeEnv], folder: '.codex', file: 'config.toml', json: false,
    command: {
      program: 'codex',
      add: (node, args, env) => [
        'mcp', 'add', server, ...Object.entries(env).flatMap(([name, value]) => ['--env', `${name}=${value}`]), '--',
        node, ...args,
      ],
    },
  },
  pi: { variable: 'PI_CODING_AGENT_DIR', folder: '.pi/agent', file: 'mcp.json', json: true },
  'kimi-code': { variable: 'KIMI_CODE_HOME', folder: '.kimi-code', file: 'mcp.json', json: true },
  'qwen-code': { variable: 'QWEN_HOME', folder: '.qwen', file: 'settings.json', json: true, startHook: true },
  'gemini-cli': { homeVariable: 'GEMINI_CLI_HOME', folder: '.gemini', file: 'settings.json', json: true, startHook: true },
});

const MCP_PATH = ['mcpServers'];
const HOOK_PATH = ['hooks', 'SessionStart'];
const QUIET_MS = 10 * 60 * 1000;
const UNSAFE_NOTE = 'The machine file is not safe to use, so no entry of another agent is changed.';

export interface EntryOptions {
  /** The environment that finds the programs and holds HOME and the variables of the agents. */
  readonly env: NodeJS.ProcessEnv;
  /** The node binary and the cli entry that our entries name. */
  readonly source: HookCommandSource;
  readonly table?: AgentTable;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  /** Called before each start of a program. */
  readonly onProgram?: () => void;
  /** A test seam, injected only. It runs between the parse of a settings file and the last checks of its change. */
  readonly afterParse?: () => void;
}

export interface SetupOptions extends EntryOptions {
  /** Asked one time, before the first agent that has no row. `false`: agents with no row wait. */
  readonly mayAdd?: () => boolean;
  /** Add and repair also in a settings file that changed just now. */
  readonly noWait?: boolean;
  /** Add our entry again where its row is and the place is empty, so that `init` brings back what the person took out. */
  readonly putBack?: boolean;
}

/**
 * What a set up did for one place. `recent`: the settings file changed just now. `no-way`: the person has to add it.
 * `later`: nothing is written now.
 */
export type EntryState =
  | 'added' | 'adopted' | 'repaired' | 'kept' | 'no-folder' | 'no-place' | 'not-ours' | 'taken-out' | 'recent' | 'later'
  | 'no-way' | 'failed';

export interface EntryOutcome {
  readonly agent: AgentRow['key'];
  readonly kind: Kind;
  readonly state: EntryState;
  /** The code of a `failed` state. */
  readonly code?: ErrorCode;
}

/** What is at the place of an entry. */
type Present =
  | { readonly state: 'none' | 'unreadable' | 'no-program' }
  | { readonly state: 'entry'; readonly value: unknown };

const NONE: Present = { state: 'none' };
const UNREADABLE: Present = { state: 'unreadable' };

type Fields = Readonly<Record<string, unknown>>;

const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const isEmpty = (value: unknown): boolean => value === null || (Array.isArray(value) && value.length === 0) ||
  (isFields(value) && Object.keys(value).length === 0);

const argsOf = (entry: string, agent: string): readonly string[] => [entry, 'mcp', '--agent', agent];

/** The exact text of our value, for an insert and for the machine file. */
function ourText(kind: Kind, ours: Ours, agent: string): string {
  if (kind === 'hook') {
    const hook = { type: 'command', command: agentHookCommand(ours, agent), timeout: AGENT_HOOK_TIMEOUT_MS };
    return JSON.stringify({ hooks: [hook] });
  }
  const env = isEmpty(ours.env) ? {} : { env: ours.env };
  return JSON.stringify({ command: ours.node, args: argsOf(ours.entry, agent), ...env });
}

/** The variables that a new entry carries: each one of the way that is set to a home path. */
const variablesOf = (way: Way, env: NodeJS.ProcessEnv): Variables => Object.fromEntries((way.carried ?? []).flatMap(name => {
  const value = env[name];
  return value !== undefined && isHomePath(value) ? [[name, value]] : [];
}));

/**
 * An entry is ours if it has exactly our command and arguments, exactly our variables, and each other field says
 * nothing.
 */
function countsAsOurs(value: unknown, ours: Ours, agent: string): boolean {
  if (!isFields(value)) return false;
  const { command, args, env, ...rest } = value;
  return command === ours.node && isDeepStrictEqual(args, argsOf(ours.entry, agent)) &&
    isDeepStrictEqual(env === undefined || isEmpty(env) ? {} : env, ours.env) && Object.entries(rest)
      .every(([name, field]) => isEmpty(field) || (name === 'type' && field === 'stdio') || (name === 'enabled' && field === true));
}

/** The variables of an entry that a row holds, or `undefined` when it names one that we do not write. */
function writtenVariables(way: Way, env: unknown): Variables | undefined {
  if (env === undefined || isEmpty(env)) return {};
  const known = isFields(env) && Object.entries(env).every(([name, value]) =>
    way.carried?.includes(name) === true && typeof value === 'string' && isHomePath(value));
  return known ? env as Variables : undefined;
}

/** What the text of a row holds: the node and entry paths, and the variables. */
function partsOf(way: Way, row: MachineEntry): Ours | undefined {
  const json = parseJson(row.text);
  if (!json.ok || !isFields(json.value)) return undefined;
  if (row.kind === 'mcp') {
    const { command, args, env } = json.value;
    const entry = Array.isArray(args) ? args[0] as unknown : undefined;
    const variables = writtenVariables(way, env);
    return typeof command === 'string' && typeof entry === 'string' && variables !== undefined
      ? { node: command, entry, env: variables } : undefined;
  }
  const { hooks } = json.value;
  const first = Array.isArray(hooks) ? hooks[0] as unknown : undefined;
  const command = isFields(first) ? first['command'] : undefined;
  const parts = typeof command === 'string' ? storedAgentHookParts(command, row.agent) : undefined;
  return parts === undefined ? undefined : { ...parts, env: {} };
}

/** The way to add our value to a file, for an insert and to know a backup of one. */
const additionOf = (kind: Kind, value: string) => (bytes: Buffer): Result<Insertion> =>
  kind === 'mcp' ? insertMember(bytes, MCP_PATH, server, value) : insertElement(bytes, HOOK_PATH, value);

/** A start hook of ours for this agent, in any form, is in the file. */
const mentionsHook = (bytes: Buffer, agent: string): boolean => bytes.includes(`hook SessionStart --agent ${agent}`);

/** What a JSON file holds: the member `archive`, or the element that is equal to `value`. */
function presentIn(bytes: Buffer, kind: Kind, value: string): Present {
  const probe = additionOf(kind, kind === 'mcp' ? '{}' : value)(bytes);
  if (!probe.ok) return UNREADABLE;
  if (probe.value.state === 'inserted') return NONE;
  if (probe.value.state !== 'exists') return UNREADABLE;
  // The probe saw each object of the path one time, with the member or an equal element at its end.
  const root = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
  if (kind === 'mcp') return { state: 'entry', value: (root['mcpServers'] as Fields)[server] };
  const wanted: unknown = JSON.parse(value);
  const list = (root['hooks'] as Fields)['SessionStart'] as readonly unknown[];
  return { state: 'entry', value: list.find(element => isDeepStrictEqual(element, wanted)) };
}

function presentAt(path: string, kind: Kind, value: string): Present {
  const read = readGuarded(path);
  if (!read.ok) return UNREADABLE;
  if (read.value.state === 'absent') return NONE;
  return read.value.state === 'read' ? presentIn(read.value.bytes, kind, value) : UNREADABLE;
}

/**
 * The entry that `codex mcp get --json` shows. The command is in `transport`. A field outside it that says something
 * stays in the value, so that it counts against an entry as a field inside does.
 */
function flatEntry(value: unknown): unknown {
  if (!isFields(value) || !isFields(value['transport'])) return value;
  const { name: _name, transport, ...rest } = value;
  return { ...transport as Fields, ...Object.fromEntries(Object.entries(rest).filter(([, field]) => !isEmpty(field))) };
}

const follow = (path: string) => statPath(path, target => statSync(target, { bigint: true }));

/** Only a path that is surely not there is gone. */
function isGonePath(path: string): boolean {
  const found = follow(path);
  return found.ok && found.value === undefined;
}

const isGone = (parts: HookCommandParts): boolean => isGonePath(parts.node) || isGonePath(parts.entry);

/** The folder of the settings of an agent, or `null` when its place is not proven or a variable has a bad value. */
function folderOf(way: Way, env: NodeJS.ProcessEnv, home: string): string | null {
  if (way.unproven !== undefined && env[way.unproven] !== undefined) return null;
  // The program takes an empty value as no value.
  const moved = way.homeVariable === undefined ? undefined : env[way.homeVariable];
  if (moved !== undefined && moved !== '') return isHomePath(moved) ? join(moved, way.folder) : null;
  const value = way.variable === undefined ? undefined : env[way.variable];
  if (value === undefined) return join(home, way.folder);
  return isHomePath(value) ? value : null;
}

interface Call {
  readonly root: string;
  readonly home: string;
  readonly options: EntryOptions;
  /**
   * The folders that are inside the project: the root and each linked worktree, as real paths. `undefined`: Git does
   * not say, so no program starts and no entry is made. Git is asked at the first use, one time.
   */
  readonly folders: () => readonly string[] | undefined;
}

const realOf = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** The work folders of the project as real paths, or undefined when they are not known. */
function workFolders(root: string): readonly string[] | undefined {
  const folders = workFoldersOf(root);
  return folders.ok ? folders.value.map(realOf) : undefined;
}

const callOf = (root: string, home: string, options: EntryOptions): Call =>
  ({ root, home, options, folders: once(() => workFolders(root)) });

/** Is a path that our entries would name inside the project? */
const namesProject = (parts: HookCommandParts, folders: readonly string[]): boolean =>
  [parts.node, parts.entry].some(path => folders.some(folder => insideRoot(folder, realOf(path))));

/** Start the program of an agent. `folder` names the settings folder for its variable. */
function start(call: Call, way: Way, args: readonly string[], folder?: string): ProgramRun {
  const { command, variable } = way;
  if (command === undefined) return { kind: 'none', missing: true };
  const outsideOf = call.folders();
  if (outsideOf === undefined) return { kind: 'none', missing: false };
  const { env, timeoutMs, onProgram } = call.options;
  onProgram?.();
  return runProgram({ name: command.program, outsideOf, folder: call.home }, args, {
    env: folder === undefined || variable === undefined ? env : { ...env, [variable]: folder },
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

function askProgram(call: Call, way: Way, folder?: string): Present {
  const run = start(call, way, ['mcp', 'get', server, '--json'], folder);
  if (run.kind === 'none') return run.missing ? { state: 'no-program' } : UNREADABLE;
  if (run.status !== 0) return NOT_FOUND.test(run.output) ? NONE : UNREADABLE;
  const json = parseJson(run.stdout);
  return json.ok ? { state: 'entry', value: flatEntry(json.value) } : UNREADABLE;
}

const succeeded = (run: ProgramRun): boolean => run.kind === 'ran' && run.status === 0;

/** Is the folder there that gets our entry of this agent? */
export function hasEntryFolder(agent: AgentRow['key'], env: NodeJS.ProcessEnv, home: string): boolean {
  const way = WAYS[agent];
  const folder = way === undefined ? null : folderOf(way, env, home);
  return folder !== null && realFolder(folder) !== undefined;
}

/** The active agents that have a way in. */
const activeAgents = (table: AgentTable): readonly (readonly [AgentRow, Way])[] => table.flatMap(row => {
  const way = WAYS[row.key];
  return row.active && way !== undefined ? [[row, way] as const] : [];
});

const kindsOf = (way: Way): readonly Kind[] => way.startHook ? ['mcp', 'hook'] : ['mcp'];

interface Run extends Call {
  readonly options: SetupOptions;
  readonly parts: HookCommandParts;
  /** Did the settings file not change just now? It is asked one time for each file, before our first change. */
  readonly quiet: (file: string) => boolean;
  readonly mayAdd: () => boolean;
  /** Asked directly before each write into the settings of an agent: the project can still have entries there. */
  readonly mayWrite: (agent: string) => boolean;
  /** Write a row of the machine file. */
  readonly setRow: (entry: MachineEntry) => Result<unknown>;
}

/** One place of one agent. */
interface Slot {
  readonly agent: AgentRow['key'];
  readonly way: Way;
  readonly kind: Kind;
}

type Step = Pick<EntryOutcome, 'state' | 'code'>;

const state = (value: EntryState): Step => ({ state: value });
const failed = (code: ErrorCode): Step => ({ state: 'failed', code });

function keep(run: Run, entry: MachineEntry, done: EntryState): Step {
  const saved = run.setRow(entry);
  return saved.ok ? state(done) : failed(saved.error.code);
}

/** `step` with the machine file held: the look at a settings file, its change and the row are one step. */
function holding(run: Run, step: (held: Run) => Step): Step {
  const done = holdingMachineFile(run.home, setRow => step({ ...run, setRow }));
  return done.ok ? done.value : failed(done.error.code);
}

/** The options of a change of a settings file of this agent. */
const fileChange = (run: Run, agent: string): FileChangeOptions => ({
  mayWrite: () => run.mayWrite(agent),
  ...(run.options.afterParse === undefined ? {} : { afterParse: run.options.afterParse }),
});

/** Replace the value of a row in a JSON file. A value that is ours already only needs its new text in the row. */
function repairInFile(run: Run, { agent, kind }: Slot, row: MachineEntry, ours: Ours): Step {
  const text = ourText(kind, ours, agent);
  const replaced = replaceInFile(row.file, bytes => kind === 'mcp'
    ? replaceMember(bytes, MCP_PATH, server, row.text, text) : replaceElement(bytes, HOOK_PATH, row.text, text),
  fileChange(run, agent));
  if (!replaced.ok) return failed(replaced.error.code);
  const outcome = replaced.value.state;
  if (outcome === 'replaced') return keep(run, { ...row, text }, 'repaired');
  if (outcome === 'refused') return state('later');
  if (outcome === 'changed') return failed('CONCURRENT_CHANGE');
  if (outcome === 'absent') return state('taken-out');
  if (outcome !== 'other' && outcome !== 'missing') return state('no-way');
  // A run that stopped after the file and before the row left our new value there.
  const present = presentAt(row.file, kind, text);
  if (present.state === 'entry' && (kind === 'hook' || countsAsOurs(present.value, ours, agent))) {
    return keep(run, { ...row, text: JSON.stringify(present.value) }, 'repaired');
  }
  if (outcome === 'other') return state('not-ours');
  const read = readGuarded(row.file);
  const changed = kind === 'hook' && read.ok && read.value.state === 'read' && mentionsHook(read.value.bytes, agent);
  return state(changed ? 'not-ours' : 'taken-out');
}

/** Add our server with the program of the agent, and read it again. */
function addByProgram(
  run: Run, { agent, way }: Slot, ours: Ours, folder: string | undefined, read: () => Present,
): Result<unknown> | 'no-program' | 'refused' {
  if (!run.mayWrite(agent)) return 'refused';
  const added = start(run, way, way.command?.add(ours.node, argsOf(ours.entry, agent), ours.env) ?? [], folder);
  if (added.kind === 'none' && added.missing) return 'no-program';
  if (!succeeded(added)) return err('IO_ERROR');
  const after = read();
  return after.state === 'entry' && countsAsOurs(after.value, ours, agent) ? ok(after.value) : err('IO_ERROR');
}

/** Codex: only its program reads and writes the entry. Its `add` replaces one of the same name, so look first. */
function repairByProgram(run: Run, slot: Slot, row: MachineEntry, old: Ours, ours: Ours): Step {
  if (statPath(row.file).ok && isGonePath(row.file)) return state('taken-out');
  const folder = dirname(row.file);
  const found = askProgram(run, slot.way, folder);
  if (found.state === 'none') return state('taken-out');
  if (found.state === 'no-program') return state('no-way');
  if (found.state !== 'entry') return failed('IO_ERROR');
  const text = ourText('mcp', ours, slot.agent);
  if (countsAsOurs(found.value, ours, slot.agent)) return keep(run, { ...row, text }, 'repaired');
  if (!countsAsOurs(found.value, old, slot.agent)) return state('not-ours');
  const added = addByProgram(run, slot, ours, folder, () => askProgram(run, slot.way, folder));
  if (added === 'no-program') return state('no-way');
  if (added === 'refused') return state('later');
  return added.ok ? keep(run, { ...row, text }, 'repaired') : failed(added.error.code);
}

/** Why our paths can not go into an entry now, or `undefined` when they can: they stay outside the project. */
function noPaths(run: Run): Step | undefined {
  const folders = run.folders();
  if (folders === undefined) return failed('GIT_FAILED');
  return namesProject(run.parts, folders) ? state('no-way') : undefined;
}

/** A row whose paths are there costs nothing. A path that is there is never replaced, also of another version. */
function repair(run: Run, slot: Slot, row: MachineEntry): Step {
  const old = partsOf(slot.way, row);
  if (old === undefined || !isGone(old)) return state('kept');
  if (!run.quiet(row.file)) return state('recent');
  // The variables stay: a run that repairs, such as a worker of our server, need not have them.
  const ours = { ...run.parts, env: old.env };
  return noPaths(run) ?? (slot.way.json ? repairInFile(run, slot, row, ours) : repairByProgram(run, slot, row, old, ours));
}

/** `backup`: the name that the old row of this place holds, when it is made again. */
function makeByProgram(run: Run, slot: Slot, file: string, backup: string | null): Step {
  const { agent, way } = slot;
  const found = askProgram(run, way);
  if (found.state === 'no-program') return state('no-way');
  if (found.state === 'unreadable') return failed('IO_ERROR');
  const ours = { ...run.parts, env: variablesOf(way, run.options.env) };
  const entry: MachineEntry = { agent, kind: 'mcp', way: 'command', file, text: ourText('mcp', ours, agent), backup };
  if (found.state === 'entry') {
    return countsAsOurs(found.value, ours, agent) ? keep(run, entry, 'adopted') : state('not-ours');
  }
  const added = addByProgram(run, slot, ours, undefined, () => askProgram(run, way));
  if (added === 'no-program') return state('no-way');
  if (added === 'refused') return state('later');
  return added.ok ? keep(run, entry, 'added') : failed(added.error.code);
}

/**
 * An insert into the JSON file of an agent, or the row of an entry that is there already. `path` is the file below the
 * folder as it was named, so that a folder that is a link gets no insert. `old` is the backup name of the old row of
 * this place.
 */
function makeInFile(
  run: Run, slot: Slot, path: string, file: string, rows: readonly MachineEntry[], old: string | null,
): Step {
  const { agent, way, kind } = slot;
  const ours = { ...run.parts, env: variablesOf(way, run.options.env) };
  const value = ourText(kind, ours, agent);
  const addition = additionOf(kind, value);
  const now = run.options.now === undefined ? {} : { now: run.options.now };
  const named = rows.find(row => row.file === file && row.backup !== null)?.backup ?? null;
  const present = presentAt(path, kind, value);
  if (present.state === 'entry') {
    if (kind === 'mcp' && !countsAsOurs(present.value, ours, agent)) return state('not-ours');
    const own = named === null ? unnamedBackup(path, addition, now) : ok(null);
    if (!own.ok) return failed(own.error.code);
    const text = JSON.stringify(present.value);
    return keep(run, { agent, kind, way: 'insert', file, text, backup: own.value }, 'adopted');
  }
  if (present.state !== 'none') return state('no-way');

  const done = insertIntoFile(path, addition, { backup: named, create: true, ...now, ...fileChange(run, agent) });
  if (!done.ok) return failed(done.error.code);
  if (done.value.state === 'inserted') {
    const { text, backup } = done.value;
    return keep(run, { agent, kind, way: 'insert', file, text, backup: backup ?? old }, 'added');
  }
  if (done.value.state === 'refused') return state('later');
  return done.value.state === 'changed' || done.value.state === 'exists' ? failed('CONCURRENT_CHANGE') : state('no-way');
}

/**
 * A place with no row, or with a row whose entry is gone: add our entry there, or keep the row of an entry that is what
 * we would write.
 */
function make(run: Run, slot: Slot, rows: readonly MachineEntry[], old: string | null): Step {
  const folder = folderOf(slot.way, run.options.env, run.home);
  if (folder === null) return state('no-place');
  const real = realFolder(folder);
  if (real === undefined) return state('no-folder');
  const file = join(real, slot.way.file);
  if (!run.quiet(file)) return state('recent');
  if (!run.mayAdd()) return state('later');
  return noPaths(run) ?? (slot.way.json
    ? makeInFile(run, slot, join(folder, slot.way.file), file, rows, old) : makeByProgram(run, slot, file, old));
}

/** Does the row name the settings file that the agent has now? */
function atPresentPlace(run: Run, way: Way, row: MachineEntry): boolean {
  const folder = folderOf(way, run.options.env, run.home);
  const real = folder === null ? undefined : realFolder(folder);
  return real !== undefined && join(real, way.file) === row.file;
}

/**
 * A row for `init`: as `repair` leaves it, and then a look at its place. Only a place with nothing in it gets our entry
 * again. A row of a settings folder that the agent no longer has stays as it is.
 */
function restore(run: Run, slot: Slot, row: MachineEntry, rows: readonly MachineEntry[]): Step {
  const step = repair(run, slot, row);
  if ((step.state !== 'kept' && step.state !== 'taken-out') || !atPresentPlace(run, slot.way, row)) return step;
  const found = lookAtRow(run, slot.way, row);
  if (found === 'same') return step;
  if (found === 'out') return make(run, slot, rows, row.backup);
  return state(found === 'changed' ? 'not-ours' : 'no-way');
}

/** The rows of the machine file for a project that may get entries, or `null` when it gets none. */
function rowsFor(p: ProjectRef, home: string): Result<{ readonly off: readonly string[]; readonly listed: boolean } | null> {
  const managed = isManagedOnDisk(p);
  if (!managed.ok) return managed;
  if (managed.value || !isInstalled(p)) return ok(null);
  const decision = readDecision(p);
  if (decision.state !== 'valid') return ok(null);
  const machine = readMachineFile(home);
  if (!machine.ok) return machine;
  if (machine.value.state === 'unsafe') return err('UNTRUSTED_FILE');
  const listed = machine.value.state === 'valid' && isListed(machine.value.file, p);
  return ok({ off: decision.decision.off, listed });
}

const entriesAt = (home: string): readonly MachineEntry[] => {
  const machine = readMachineFile(home);
  return machine.ok && machine.value.state === 'valid' ? machine.value.file.entries : [];
};

/** The answer of `ask`, asked at the first use and one time, also when it is `undefined`. */
function once<T>(ask: () => T): () => T {
  let asked: { readonly answer: T } | undefined;
  return () => (asked ??= { answer: ask() }).answer;
}

/** The steps that leave a row in the machine file for an entry. */
export const MADE: ReadonlySet<EntryState> = new Set(['added', 'adopted', 'repaired']);

const isStillListed = (p: ProjectRef, home: string): boolean => {
  const machine = readMachineFile(home);
  return isInstalled(p) && machine.ok && machine.value.state === 'valid' && isListed(machine.value.file, p);
};

/**
 * A project can be uninstalled, or leave the list, while its entry is made. Then it leaves the machine, so that the
 * entry and its row go if no other living project is left.
 */
function settled(p: ProjectRef, run: Run, step: Step): Step {
  if (!MADE.has(step.state) || isStillListed(p, run.home)) return step;
  const left = leaveWith(p, run);
  return left.ok ? step : failed(left.error.code);
}

/**
 * Add and repair our entries for a listed, stand-alone project. A place with no row gets an entry only if no entry of
 * the name is there. A row is repaired only if a path of it is gone and the value is still the one that we wrote. A
 * row whose entry the person took out stays, so that it is not added again. With no active agent that has a way, this
 * reads nothing and writes nothing.
 */
export function setUpEntries(p: ProjectRef, options: SetupOptions): Result<readonly EntryOutcome[]> {
  const agents = activeAgents(options.table ?? AGENT_TABLE);
  const home = homeOf(options.env);
  if (agents.length === 0 || home === undefined) return ok([]);
  const allowed = rowsFor(p, home);
  if (!allowed.ok) return allowed;
  if (allowed.value === null || !allowed.value.listed) return ok([]);
  const parts = hookParts(p.root, options.source);
  // A bin in the project or in an npx cache can not be named in an entry, so there is none, as for Claude Code.
  if (!parts.ok) return ok([]);

  const times = new Map<string, boolean>();
  const now = options.now ?? Date.now;
  const quiet = (file: string): boolean => {
    let answer = times.get(file);
    if (answer === undefined) {
      const found = follow(file);
      answer = options.noWait === true ||
        (found.ok && (found.value === undefined || now() - Number(found.value.mtimeMs) > QUIET_MS));
      times.set(file, answer);
    }
    return answer;
  };
  const mayWrite = (agent: string): boolean => {
    const now = rowsFor(p, home);
    return now.ok && now.value !== null && now.value.listed && !now.value.off.includes(agent);
  };
  const run: Run = {
    ...callOf(p.root, home, options), options, parts: parts.value, quiet, mayAdd: once(options.mayAdd ?? (() => true)),
    mayWrite, setRow: entry => setEntry(entry, home),
  };
  const { off } = allowed.value;
  return ok(agents.filter(([agent]) => !off.includes(agent.key)).flatMap(([agent, way]) => kindsOf(way).map(kind => {
    const slot = { agent: agent.key, way, kind };
    const look = (held: Run): Step => {
      const rows = entriesAt(home);
      const row = rows.find(entry => entry.agent === agent.key && entry.kind === kind);
      if (row === undefined) return make(held, slot, rows, null);
      return options.putBack === true ? restore(held, slot, row, rows) : repair(held, slot, row);
    };
    // Two projects can set up one JSON file at the same time. No lock is held while a program of an agent runs.
    const step = way.json ? holding(run, look) : look(run);
    return { agent: agent.key, kind, ...settled(p, run, step) };
  })));
}

const NAMED: Readonly<Record<Kind, string>> = { mcp: 'MCP entry', hook: 'start hook' };

const productOf = (agent: string): string => AGENT_TABLE.find(row => row.key === agent)?.product ?? agent;

/** `listed`: a project is on the list again, so nothing more is removed. */
type Removed = 'removed' | 'gone' | 'changed' | 'stays' | 'listed';

function stillLast(home: string): boolean {
  const machine = readMachineFile(home);
  if (!machine.ok || machine.value.state === 'unsafe') return false;
  return machine.value.state !== 'valid' || !hasLivingProject(machine.value.file);
}

function removeByProgram(call: Call, way: Way, row: MachineEntry): Result<Removed> {
  const folder = dirname(row.file);
  const found = askProgram(call, way, folder);
  if (found.state === 'none') return ok('gone');
  if (found.state !== 'entry') return ok('stays');
  const old = partsOf(way, row);
  if (old === undefined || !countsAsOurs(found.value, old, row.agent)) return ok('changed');
  if (!stillLast(call.home)) return ok('listed');
  if (!succeeded(start(call, way, ['mcp', 'remove', server], folder))) return err('IO_ERROR');
  return askProgram(call, way, folder).state === 'none' ? ok('removed') : err('IO_ERROR');
}

/** Remove the entry of one row if it is still what we wrote. */
function removeRow(call: Call, row: MachineEntry): Result<Removed> {
  const way = WAYS[row.agent as AgentRow['key']];
  if (way === undefined || row.way === 'file' || (row.kind === 'hook' && way.startHook !== true)) return ok('stays');
  const found = statPath(row.file);
  if (found.ok && found.value === undefined) return ok('gone');
  if (!way.json) return removeByProgram(call, way, row);
  if (!stillLast(call.home)) return ok('listed');
  const done = removeFromFile(row.file, bytes => row.kind === 'mcp'
    ? removeMember(bytes, MCP_PATH, server, row.text) : removeElement(bytes, HOOK_PATH, row.text));
  if (!done.ok) return done.error.code === 'BAD_INPUT' ? ok('stays') : done;
  switch (done.value.state) {
    case 'removed': return ok('removed');
    case 'absent': return ok('gone');
    case 'other': return ok('changed');
    case 'changed': return err('CONCURRENT_CHANGE');
    case 'missing': {
      const read = readGuarded(row.file);
      const changed = row.kind === 'hook' && read.ok && read.value.state === 'read' && mentionsHook(read.value.bytes, row.agent);
      return ok(changed ? 'changed' : 'gone');
    }
    default: return ok('stays');
  }
}

/** The entries of one file, then its backup, then its rows. A step that fails leaves the rows for a new run. */
function removeFileEntries(
  call: Call, file: string, rows: readonly MachineEntry[], notes: string[],
): Result<'done' | 'listed'> {
  const finished: MachineEntry[] = [];
  for (const row of rows) {
    const removed = removeRow(call, row);
    if (!removed.ok) return removed;
    if (removed.value === 'listed') return ok('listed');
    const what = `The ${NAMED[row.kind]} of ${productOf(row.agent)} in ${file}`;
    if (removed.value === 'changed') notes.push(`${what} was changed, so it stays.`);
    if (removed.value === 'stays') notes.push(`${what} can not be removed now, so it stays.`);
    else finished.push(row);
  }
  const backup = rows.find(row => row.backup !== null)?.backup;
  if (typeof backup === 'string') {
    const kept = removeBackup(file, bytes => rows.some(row => row.kind === 'mcp'
      ? presentIn(bytes, 'mcp', row.text).state !== 'none' : mentionsHook(bytes, row.agent)));
    if (!kept.ok) return kept;
    if (kept.value === 'kept') notes.push(`A backup stays: ${backup}`);
  }
  for (const row of finished) {
    const dropped = removeEntry(row, call.home);
    if (!dropped.ok) return dropped;
  }
  return ok('done');
}

/**
 * Take the project off the list of this machine. If no living project is left, remove each entry that is still what we
 * wrote, then its backup and its row. The result names each entry that was changed or can not be removed now, and each
 * backup that stays. A busy lock or a failed write is an error, and a new call finishes the work. With no machine file
 * it does nothing and makes no folder.
 */
export function leaveMachine(p: Pick<ProjectRef, 'root'>, options: EntryOptions): Result<readonly string[]> {
  const home = homeOf(options.env);
  return home === undefined ? ok([]) : leaveWith(p, callOf(p.root, home, options));
}

/** `leaveMachine` for a run that may know the folders of the project already. */
function leaveWith(p: Pick<ProjectRef, 'root'>, call: Call): Result<readonly string[]> {
  const { home } = call;
  const left = unlistProject(p, home);
  if (!left.ok) return left.error.code === 'UNTRUSTED_FILE' ? ok([UNSAFE_NOTE]) : left;
  if (left.value.left > 0) return ok([]);
  const rows = entriesAt(home);
  const notes: string[] = [];
  for (const file of new Set(rows.map(row => row.file))) {
    const done = removeFileEntries(call, file, rows.filter(row => row.file === file), notes);
    if (!done.ok) return done;
    if (done.value === 'listed') break;
  }
  return ok(notes);
}

/** What is at the place of a row now. `same`: what we wrote. */
function lookAtRow(call: Call, way: Way, row: MachineEntry): 'same' | 'changed' | 'out' | 'unknown' {
  const old = partsOf(way, row);
  if (old === undefined) return 'unknown';
  const present = way.json ? presentAt(row.file, row.kind, row.text)
    : isGonePath(row.file) ? NONE : askProgram(call, way, dirname(row.file));
  if (present.state === 'entry') {
    if (row.kind === 'hook') return 'same';
    const same = way.json ? isDeepStrictEqual(present.value, JSON.parse(row.text)) : countsAsOurs(present.value, old, row.agent);
    return same ? 'same' : 'changed';
  }
  if (present.state !== 'none') return 'unknown';
  if (row.kind !== 'hook') return 'out';
  const read = readGuarded(row.file);
  return read.ok && read.value.state === 'read' && mentionsHook(read.value.bytes, row.agent) ? 'changed' : 'out';
}

/** What `doctor` finds at the place of one entry, in one fixed word. */
export type EntryWord = 'ours' | 'changed' | 'taken-out' | 'not-ours' | 'program-gone' | 'none' | 'unknown';

/** The word of a place, and the line about it when the person has to know. */
interface Finding {
  readonly word: EntryWord;
  readonly note?: string;
}

const found = (word: EntryWord, note?: string): Finding => (note === undefined ? { word } : { word, note });

const notOurs = (product: string): Finding =>
  found('not-ours', `${product} has an MCP entry named archive that is not ours. It stays as it is.`);

function rowFinding(call: Call, way: Way, row: MachineEntry, product: string): Finding {
  const look = lookAtRow(call, way, row);
  if (look === 'changed') {
    return found('changed', row.kind === 'mcp' ? notOurs(product).note
      : `${product} has a start hook of this tool that was changed. It stays as it is.`);
  }
  if (look === 'out') {
    return found('taken-out', `The ${NAMED[row.kind]} of ${product} was taken out. To add it again, run: archive init`);
  }
  const old = partsOf(way, row);
  if (old !== undefined && isGone(old)) {
    return found('program-gone',
      `The ${NAMED[row.kind]} of ${product} names a program that is gone. The next capture repairs it.`);
  }
  return found(look === 'same' ? 'ours' : 'unknown');
}

/** The exact command or JSON lines with which the person can add an entry that this tool can not add. */
function addLines(way: Way, kind: Kind, ours: Ours, agent: string, file: string): string {
  if (!way.json) {
    const env = Object.fromEntries(Object.entries(ours.env).map(([name, value]) => [name, shellQuote(value)]));
    const words = way.command?.add(shellQuote(ours.node), [shellQuote(ours.entry), 'mcp', '--agent', agent], env) ?? [];
    return `run: ${[way.command?.program, ...words].join(' ')}`;
  }
  const value = ourText(kind, ours, agent);
  return kind === 'mcp' ? `add this to ${file}: {"mcpServers":{"${server}":${value}}}`
    : `add this to hooks.SessionStart in ${file}: ${value}`;
}

/** The parts of our command for the lines of `doctor`. */
interface OwnParts {
  /** To know an entry of ours. */
  readonly known: HookCommandParts | undefined;
  /** For a line that tells a person to add an entry: only paths that are proven to be outside the project. */
  readonly named: () => HookCommandParts | undefined;
}

/** A place with no row: an entry of the name that is or is not ours, or a place that only the person can fill. */
function freeFinding(call: Call, slot: Slot, path: string, parts: OwnParts, product: string): Finding {
  const { agent, way, kind } = slot;
  const env = variablesOf(way, call.options.env);
  const known = parts.known === undefined ? undefined : { ...parts.known, env };
  const value = known === undefined ? '{}' : ourText(kind, known, agent);
  const present = way.json ? presentAt(path, kind, value) : askProgram(call, way);
  if (present.state === 'entry') {
    if (kind === 'hook') return found(known === undefined ? 'unknown' : 'ours');
    return known !== undefined && countsAsOurs(present.value, known, agent) ? found('ours') : notOurs(product);
  }
  const word = present.state === 'none' ? 'none' : 'unknown';
  // With no answer of the program, its `add` could replace an entry that is there, so no command is named.
  if (present.state === 'none' || (!way.json && present.state === 'unreadable')) return found(word);
  const named = parts.named();
  return found(word, named === undefined ? undefined : `${product} has no ${kind === 'mcp' ? 'entry' : 'start hook'} ` +
    `of this tool. To add it, ${addLines(way, kind, { ...named, env }, agent, path)}`);
}

/** The words and the notes for one active agent. */
interface AgentFindings {
  readonly words: Readonly<Partial<Record<Kind, EntryWord>>>;
  readonly notes: readonly string[];
}

const eachKind = (way: Way, word: EntryWord): AgentFindings['words'] =>
  Object.fromEntries(kindsOf(way).map(kind => [kind, word]));

function agentFindings(
  call: Call, agent: AgentRow, way: Way, rows: readonly MachineEntry[], parts: OwnParts,
): AgentFindings {
  const { product, key } = agent;
  const folder = folderOf(way, call.options.env, call.home);
  if (folder === null) {
    const named = parts.named();
    return {
      words: eachKind(way, 'unknown'),
      notes: named === undefined ? [] : [
        `${product} has no known settings place, so it gets no entry. To add it, ` +
        addLines(way, 'mcp', { ...named, env: variablesOf(way, call.options.env) }, key, `its ${way.file}`),
      ],
    };
  }
  const real = realFolder(folder);
  if (real === undefined) return { words: eachKind(way, 'none'), notes: [] };
  const findings = kindsOf(way).map(kind => {
    const row = rows.find(entry => entry.agent === key && entry.kind === kind);
    return [kind, row === undefined ? freeFinding(call, { agent: key, way, kind }, join(folder, way.file), parts, product)
      : rowFinding(call, way, row, product)] as const;
  });
  const notes = findings.flatMap(([, finding]) => (finding.note === undefined ? [] : [finding.note]));
  const backup = `${join(real, way.file)}.archive-backup`;
  const left = way.json && !isGonePath(backup) && !rows.some(row => row.backup === backup);
  return {
    words: Object.fromEntries(findings.map(([kind, finding]) => [kind, finding.word])),
    notes: left ? [...notes, 'A backup that no entry names stays, and it can stop a new entry. ' +
      `If you do not need it, move it away: ${backup}`] : notes,
  };
}

/**
 * The lines of `doctor` about the agents that are off in the project, one for each agent of the table, active or not.
 * A managed project and an absent or damaged decision file give none. The off list does not stop Claude Code, and its
 * line says so.
 */
export function offNotes(p: ProjectRef, table: AgentTable = AGENT_TABLE): readonly string[] {
  const decision = readDecision(p);
  if (decision.state !== 'valid') return [];
  const { off } = decision.decision;
  const others = table.filter(row => row.key !== 'claude-code' && off.includes(row.key)).map(row =>
    `${row.product} is off in this project: the archive stores no sessions of it, makes no entry in it, ` +
    'and gives it nothing, also no search.');
  return off.includes('claude-code') ? [...others,
    'The entry claude-code in the off list of agents.json does not stop Claude Code. To stop it, run: archive uninstall',
  ] : others;
}

export interface EntryReport {
  /** One line for each finding that the person has to know. */
  readonly notes: readonly string[];
  /** For each active agent that is not off, the word of each of its entries. */
  readonly words: Readonly<Record<string, AgentFindings['words']>>;
}

/**
 * What `doctor` says about our entries in other agents, for active agents. It changes nothing, and it starts the
 * program of an agent one time for each entry. A managed project has nothing, and no line names a path of a project.
 */
export function entryReport(p: ProjectRef, options: EntryOptions): EntryReport {
  const agents = activeAgents(options.table ?? AGENT_TABLE);
  const home = homeOf(options.env);
  const nothing: EntryReport = { notes: [], words: {} };
  if (agents.length === 0 || home === undefined) return nothing;
  const managed = isManagedOnDisk(p);
  if (!managed.ok || managed.value) return nothing;
  const unknown = (notes: readonly string[]): EntryReport =>
    ({ notes, words: Object.fromEntries(agents.map(([agent, way]) => [agent.key, eachKind(way, 'unknown')])) });
  const machine = readMachineFile(home);
  if (!machine.ok) return unknown([]);
  if (machine.value.state === 'unsafe') return unknown([UNSAFE_NOTE]);
  const rows = machine.value.state === 'valid' ? machine.value.file.entries : [];
  const decision = readDecision(p);
  const off = decision.state === 'valid' ? decision.decision.off : [];
  const made = hookParts(p.root, options.source);
  const known = made.ok ? made.value : undefined;
  const call = callOf(p.root, home, options);
  const named = (): HookCommandParts | undefined => {
    const folders = known === undefined ? undefined : call.folders();
    return known !== undefined && folders !== undefined && !namesProject(known, folders) ? known : undefined;
  };
  const parts: OwnParts = { known, named };
  const findings = agents.filter(([agent]) => !off.includes(agent.key))
    .map(([agent, way]) => [agent.key, agentFindings(call, agent, way, rows, parts)] as const);
  return {
    notes: findings.flatMap(([, one]) => one.notes),
    words: Object.fromEntries(findings.map(([key, one]) => [key, one.words])),
  };
}

export const entryNotes = (p: ProjectRef, options: EntryOptions): readonly string[] => entryReport(p, options).notes;
