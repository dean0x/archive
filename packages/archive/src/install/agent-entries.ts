import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { NAMES, err, ok, parseJson } from '@internal/contract';
import type { ErrorCode, MachineEntry, ProjectRef, Result } from '@internal/contract';
import { readDecision } from '../agents/decision.js';
import { agentFound } from '../agents/found.js';
import { homeOf, realFolder } from '../agents/served.js';
import { GOOSE_PLUGIN, SETTINGS_PATHS } from '../agents/settings-places.js';
import type { SettingsPaths } from '../agents/settings-places.js';
import { AGENT_TABLE, isHomePath } from '../agents/table.js';
import type { AgentRow, AgentTable } from '../agents/table.js';
import { statPath } from '../fsx.js';
import { workFoldersOf } from '../git.js';
import { isManagedOnDisk } from '../project.js';
import { checkGooseSettings } from './goose-settings.js';
import type { SettingsCheck, SettingsRisk } from './goose-settings.js';
import {
  AGENT_HOOK_TIMEOUT_MS, agentHookCommand, hookParts, insideRoot, shellQuote, storedAgentHookParts,
} from './hook-command.js';
import type { HookCommandParts, HookCommandSource } from './hook-command.js';
import { scriptAddsServer } from './crush-script.js';
import { isInstalled } from './install.js';
import {
  hasLivingProject, holdingMachineFile, isListed, readMachineFile, removeEntry, setEntry, unlistProject,
} from './machine-file.js';
import { NOT_FOUND, runProgram } from './mcp-register.js';
import type { ProgramRun } from './mcp-register.js';
import { lookOwn, makeOwn, ownPath, removeOwn } from './own-file.js';
import type { OwnPlace } from './own-file.js';
import {
  insertElement, insertIntoFile, insertMember, readGuarded, readValue, removeBackup, removeElement, removeFromFile,
  removeMember, replaceElement, replaceInFile, replaceMember, unnamedBackup,
} from './text-insert.js';
import type { FileChangeOptions, Insertion, Syntax } from './text-insert.js';

/**
 * Our entries in the settings of other agents on this machine: the MCP entry and, for some agents, a start hook. The
 * machine file keeps what we wrote, so that only our own text is ever replaced or removed. An entry that a person
 * made or changed stays. No text of a settings file goes into a result, a note or a log. A hook process never loads
 * this module.
 */

type Kind = MachineEntry['kind'];

/** How the settings of an agent write our server. */
interface Form {
  /** The names from the top of the file to the object that holds our member. */
  readonly path: readonly string[];
  /** Our value, with its names in their order. */
  readonly value: (node: string, args: readonly string[], env: Variables) => object;
  /** The parts of a value in this form, or `undefined` when it is not in this form. `rest` holds each other field. */
  readonly parts: (value: Fields) =>
    { readonly node: unknown; readonly args: unknown; readonly env: unknown; readonly rest: Fields } | undefined;
  /** A field of `rest` with this value says nothing against our entry. */
  readonly silent: Fields;
}

const MCP_SERVERS: Form = {
  path: ['mcpServers'],
  value: (node, args, env) => ({ command: node, args, ...(isEmpty(env) ? {} : { env }) }),
  parts: ({ command, args, env, ...rest }) => ({ node: command, args, env, rest }),
  silent: { type: 'stdio', enabled: true },
};

/** The form of OpenCode 1.x, which each later line reads too. */
const OPENCODE: Form = {
  path: ['mcp'],
  value: (node, args, env) =>
    ({ type: 'local', command: [node, ...args], ...(isEmpty(env) ? {} : { environment: env }), enabled: true }),
  parts: ({ type, command, environment, ...rest }) => {
    if (type !== 'local' || !Array.isArray(command)) return undefined;
    const [node, ...args] = command as readonly unknown[];
    return { node, args, env: environment, rest };
  },
  silent: { enabled: true },
};

/** The form of Crush, which takes no server with no `type`. */
const CRUSH: Form = {
  path: ['mcp'],
  value: (node, args) => ({ type: 'stdio', command: node, args }),
  parts: ({ type, command, args, env, ...rest }) =>
    type === 'stdio' ? { node: command, args, env, rest } : undefined,
  silent: { disabled: false },
};

interface Way extends SettingsPaths {
  /** The folder below HOME without a variable. */
  readonly folder: string;
  readonly file: string;
  /** A second name of the file. It gets the entry only when it is there and `file` is not. */
  readonly otherFile?: string;
  /** More files of the folder that the agent merges with these, so that each can hold a server of our name. */
  readonly alsoMerged?: readonly string[];
  /** More places in those files where the agent has servers. We never write there. */
  readonly alsoAt?: readonly (readonly string[])[];
  /**
   * `insert`: the entry is a member in a JSON file of the person, and only our insert adds it. `file`: a JSON file of
   * our own, and `folder` names the folders on its way, the last one ours alone. `command`: only the program of the
   * agent reads and writes it.
   */
  readonly store: MachineEntry['way'];
  readonly form: Form;
  /** How the agent reads its file, when that is not plain JSON. */
  readonly syntax?: Syntax;
  /**
   * The agent replaces such a text in its settings, so a path that holds it gets no entry. `named` says in a line what
   * the text is.
   */
  readonly replaces?: { readonly text: RegExp; readonly named: string };
  /**
   * A settings file of the person that the program of the agent writes new when it finds our folder. No new entry is
   * made when `check` says that this write can cost the person something. `file` names the file in a line.
   */
  readonly rewrites?: {
    readonly file: string;
    readonly check: (env: NodeJS.ProcessEnv, home: string) => SettingsCheck;
  };
  /**
   * A script in the folder that the agent runs after `file`, and that can add a server too. It wins over `file`. We
   * only read its bytes. `adds`: a line of it adds a server of this name.
   */
  readonly script?: { readonly file: string; readonly adds: (bytes: Buffer, name: string) => boolean };
  /** The agent can write its file new with the names of each object in another order. */
  readonly sortsNames?: true;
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
    ...SETTINGS_PATHS.codex, carried: [NAMES.codexHomeEnv], folder: '.codex', file: 'config.toml', store: 'command',
    form: MCP_SERVERS,
    command: {
      program: 'codex',
      add: (node, args, env) => [
        'mcp', 'add', server, ...Object.entries(env).flatMap(([name, value]) => ['--env', `${name}=${value}`]), '--',
        node, ...args,
      ],
    },
  },
  opencode: {
    ...SETTINGS_PATHS.opencode,
    folder: '.config/opencode', file: 'opencode.json', otherFile: 'opencode.jsonc', alsoMerged: ['config.json'],
    alsoAt: [['mcp', 'servers']], store: 'insert', form: OPENCODE, syntax: 'jsonc',
    replaces: { text: /\{(?:env|file):/u, named: '{env: or {file:' },
  },
  goose: {
    ...SETTINGS_PATHS.goose, folder: GOOSE_PLUGIN, file: '.mcp.json',
    store: 'file', form: MCP_SERVERS, rewrites: { file: 'config.yaml', check: checkGooseSettings },
  },
  pi: { ...SETTINGS_PATHS.pi, folder: '.pi/agent', file: 'mcp.json', store: 'insert', form: MCP_SERVERS },
  'kimi-code': { ...SETTINGS_PATHS['kimi-code'], folder: '.kimi-code', file: 'mcp.json', store: 'insert', form: MCP_SERVERS },
  'qwen-code': {
    ...SETTINGS_PATHS['qwen-code'], folder: '.qwen', file: 'settings.json',
    store: 'insert', form: MCP_SERVERS, startHook: true,
  },
  'gemini-cli': {
    ...SETTINGS_PATHS['gemini-cli'], folder: '.gemini', file: 'settings.json',
    store: 'insert', form: MCP_SERVERS, startHook: true,
  },
  crush: {
    ...SETTINGS_PATHS.crush,
    folder: '.config/crush', file: 'crush.json', script: { file: 'crushrc', adds: scriptAddsServer },
    // Crush reads `command` and `args` as a shell does.
    store: 'insert', form: CRUSH, replaces: { text: /[\\$`]/u, named: 'a \\, a $ or a backtick' }, sortsNames: true,
  },
});

const HOOK_PATH = ['hooks', 'SessionStart'];
const QUIET_MS = 10 * 60 * 1000;
const UNSAFE_NOTE = 'The machine file is not safe to use, so no entry of another agent is changed.';

export interface EntryOptions {
  /** The environment that finds the programs and holds HOME and the variables of the agents. */
  readonly env: NodeJS.ProcessEnv;
  /** The worker's environment without variables for settings reads only. */
  readonly programEnv?: NodeJS.ProcessEnv;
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
  /**
   * The run is of `init`. It adds our entry again where its row is and the place is empty, so that it brings back what
   * the person took out. Only it makes a new file for an agent with the field `rewrites`.
   */
  readonly putBack?: boolean;
  /** The person asked for the entry of this agent, also when its settings file is at risk. All other guards stay. */
  readonly addEntry?: string;
}

/**
 * What a set up did for one place. `recent`: the settings file changed just now. `no-way`: the person has to add it.
 * `later`: nothing is written now. `at-risk`: the agent would write a settings file of the person new for our entry.
 */
export type EntryState =
  | 'added' | 'adopted' | 'repaired' | 'kept' | 'no-folder' | 'no-place' | 'not-ours' | 'taken-out' | 'recent' | 'later'
  | 'at-risk' | 'no-way' | 'failed';

export interface EntryOutcome {
  readonly agent: AgentRow['key'];
  readonly kind: Kind;
  readonly state: EntryState;
  /** The code of a `failed` state. */
  readonly code?: ErrorCode;
  /** Why an `at-risk` entry is not made. */
  readonly reason?: SettingsRisk;
  /** The line for the person about an `at-risk` entry. */
  readonly note?: string;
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
function ourText(way: Way, kind: Kind, ours: Ours, agent: string): string {
  if (kind === 'hook') {
    const hook = { type: 'command', command: agentHookCommand(ours, agent), timeout: AGENT_HOOK_TIMEOUT_MS };
    return JSON.stringify({ hooks: [hook] });
  }
  return JSON.stringify(way.form.value(ours.node, argsOf(ours.entry, agent), ours.env));
}

/** A whole JSON text that holds only our member, with the text of its value. */
const documentOfOurs = (way: Way, value: string, path: readonly string[] = way.form.path): string =>
  [...path, server].reduceRight((inner, name) => `{${JSON.stringify(name)}:${inner}}`, value);

/** The variables that a new entry carries: each one of the way that is set to a home path. */
const variablesOf = (way: Way, env: NodeJS.ProcessEnv): Variables => Object.fromEntries((way.carried ?? []).flatMap(name => {
  const value = env[name];
  return value !== undefined && isHomePath(value) ? [[name, value]] : [];
}));

/**
 * An entry is ours if it has exactly our command and arguments, exactly our variables, and each other field says
 * nothing.
 */
function countsAsOurs(way: Way, value: unknown, ours: Ours, agent: string): boolean {
  const parts = isFields(value) ? way.form.parts(value) : undefined;
  if (parts === undefined) return false;
  const { node, args, env, rest } = parts;
  return node === ours.node && isDeepStrictEqual(args, argsOf(ours.entry, agent)) &&
    isDeepStrictEqual(env === undefined || isEmpty(env) ? {} : env, ours.env) &&
    Object.entries(rest).every(([name, field]) => isEmpty(field) || way.form.silent[name] === field);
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
    const parts = way.form.parts(json.value);
    if (parts === undefined) return undefined;
    const { node, args } = parts;
    const entry = Array.isArray(args) ? args[0] as unknown : undefined;
    const variables = writtenVariables(way, parts.env);
    return typeof node === 'string' && typeof entry === 'string' && variables !== undefined
      ? { node, entry, env: variables } : undefined;
  }
  const { hooks } = json.value;
  const first = Array.isArray(hooks) ? hooks[0] as unknown : undefined;
  const command = isFields(first) ? first['command'] : undefined;
  const parts = typeof command === 'string' ? storedAgentHookParts(command, row.agent) : undefined;
  return parts === undefined ? undefined : { ...parts, env: {} };
}

/** The way to add our value to a file, for an insert and to know a backup of one. */
const additionOf = (way: Way, kind: Kind, value: string) => (bytes: Buffer): Result<Insertion> =>
  kind === 'mcp' ? insertMember(bytes, way.form.path, server, value, way.syntax)
    : insertElement(bytes, HOOK_PATH, value, way.syntax);

/** A start hook of ours for this agent, in any form, is in the file. */
const mentionsHook = (bytes: Buffer, agent: string): boolean => bytes.includes(`hook SessionStart --agent ${agent}`);

/**
 * What a JSON file holds at a path: the member `archive`, or the element that is equal to `value`. A member with a
 * comment in it has no value here, because it is not one that we wrote.
 */
function presentIn(
  bytes: Buffer, way: Way, kind: Kind, value: string, path: readonly string[] = kind === 'mcp' ? way.form.path : HOOK_PATH,
): Present {
  const probe = kind === 'mcp' ? insertMember(bytes, path, server, '{}', way.syntax)
    : insertElement(bytes, path, value, way.syntax);
  if (!probe.ok) return UNREADABLE;
  if (probe.value.state === 'inserted') return NONE;
  if (probe.value.state !== 'exists') return UNREADABLE;
  const read = readValue(bytes, way.syntax);
  if (read.state !== 'read') return UNREADABLE;
  // The probe saw each object of the path one time, with the member or an equal element at its end.
  const holder = path.reduce((at, name) => (at as Fields)[name], read.value);
  if (kind === 'mcp') return { state: 'entry', value: probe.value.commented ? undefined : (holder as Fields)[server] };
  const wanted: unknown = JSON.parse(value);
  const list = holder as readonly unknown[];
  return { state: 'entry', value: list.find(element => isDeepStrictEqual(element, wanted)) };
}

function presentAt(path: string, way: Way, kind: Kind, value: string, at?: readonly string[]): Present {
  const read = readGuarded(path);
  if (!read.ok) return UNREADABLE;
  if (read.value.state === 'absent') return NONE;
  return read.value.state === 'read' ? presentIn(read.value.bytes, way, kind, value, at) : UNREADABLE;
}

/** The names of a file of the settings of this way: each one can get our entry. */
const filesOf = (way: Way): readonly string[] => way.otherFile === undefined ? [way.file] : [way.file, way.otherFile];

/** Each file of the folder that the agent merges: each one can hold a server of our name, and so our row. */
const mergedOf = (way: Way): readonly string[] => [...way.alsoMerged ?? [], ...filesOf(way)];

/** The name of the file that gets our entry: `file`, unless only the other one is there. */
function fileIn(way: Way, folder: string): string {
  const there = (name: string): boolean => {
    const found = statPath(join(folder, name));
    return !found.ok || found.value !== undefined;
  };
  return way.otherFile !== undefined && !there(way.file) && there(way.otherFile) ? way.otherFile : way.file;
}

/** What the files that an agent merges hold under our name. */
interface Seen {
  /** The entries at our place, by the name of the file. */
  readonly entries: readonly { readonly name: string; readonly value: unknown }[];
  /** What is under our name at a place where we never write. */
  readonly elsewhere: readonly unknown[];
  /** The first file with anything at such a place, also an empty object: the agent has servers there. */
  readonly other: { readonly name: string; readonly path: readonly string[] } | undefined;
  /** The names of the files that can not be read or parsed. */
  readonly unreadable: readonly string[];
}

/** Is anything at this path of the file? A file that can not be read or parsed has a look that says so. */
function isThere(file: string, syntax: Syntax | undefined, path: readonly string[]): boolean {
  const read = readGuarded(file);
  if (!read.ok || read.value.state !== 'read') return false;
  const json = readValue(read.value.bytes, syntax);
  return json.state === 'read' &&
    path.reduce((at: unknown, name) => isFields(at) ? at[name] : undefined, json.value) !== undefined;
}

/** Look at each file of the folder that the agent merges. An absent file holds nothing. */
function lookAcross(way: Way, kind: Kind, folder: string, value: string): Seen {
  const names = mergedOf(way);
  const looks = names.map(name => ({ name, present: presentAt(join(folder, name), way, kind, value) }));
  const places = names.flatMap(name => (way.alsoAt ?? []).map(path => ({ name, path })));
  const others = places.map(({ name, path }) => ({ name, present: presentAt(join(folder, name), way, kind, value, path) }));
  const unreadable = [...looks, ...others].filter(look => look.present.state === 'unreadable').map(look => look.name);
  return {
    entries: looks.flatMap(({ name, present }) => present.state === 'entry' ? [{ name, value: present.value }] : []),
    elsewhere: others.flatMap(({ present }) => present.state === 'entry' ? [present.value] : []),
    other: places.find(({ name, path }) => isThere(join(folder, name), way.syntax, path)),
    unreadable: [...new Set(unreadable)],
  };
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

/** Why the script of a settings folder stands against our server. */
interface Blocked {
  readonly file: string;
  readonly path: string;
  /** It adds a server of our name. `false`: it is there and can not be read, so nothing is known. */
  readonly named: boolean;
}

function scriptIn({ script }: Way, folder: string): Blocked | undefined {
  if (script === undefined) return undefined;
  const { file, adds } = script;
  const path = join(folder, file);
  const there = statPath(path);
  if (there.ok && there.value === undefined) return undefined;
  const read = readGuarded(path);
  if (!read.ok || read.value.state !== 'read') return { file, path, named: false };
  return adds(read.value.bytes, server) ? { file, path, named: true } : undefined;
}

/**
 * The text that a change of our member names as the old value. For an agent that writes its file new in another order
 * of names, it is the text of the value that is there, when that is the value of the row.
 */
function oldText(way: Way, bytes: Buffer, text: string): string {
  if (way.sortsNames !== true) return text;
  const present = presentIn(bytes, way, 'mcp', text);
  const written = parseJson(text);
  return present.state === 'entry' && written.ok && isDeepStrictEqual(present.value, written.value)
    ? JSON.stringify(present.value) : text;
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
  // The programs take an empty value of these as no value.
  for (const { variable, below } of way.moves ?? []) {
    const moved = env[variable];
    if (moved !== undefined && moved !== '') return isHomePath(moved) ? join(moved, below) : null;
  }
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
  const { env: settings, programEnv = settings, timeoutMs, onProgram } = call.options;
  onProgram?.();
  return runProgram({ name: command.program, outsideOf, folder: call.home }, args, {
    env: folder === undefined || variable === undefined ? programEnv : { ...programEnv, [variable]: folder },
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

/** The folders of a file of our own: the names of `way.folder`, below the folder that holds the first one. */
function ownPlaceOf({ folder: below, file }: Way, folder: string): OwnPlace {
  const folders = below.split('/');
  return { base: folders.reduce(at => dirname(at), folder), folders, file };
}

/** The bytes of a file of our own. */
const ownBytes = (way: Way, value: string): Buffer => Buffer.from(`${documentOfOurs(way, value)}\n`);

/** Is the agent itself on this machine? A folder of the settings does not count. */
function isOnMachine(
  { table = AGENT_TABLE, env }: Pick<EntryOptions, 'table' | 'env'>, agent: AgentRow['key'],
): boolean {
  const row = table.find(one => one.key === agent);
  return row !== undefined && agentFound(row, env) === 'found';
}

/**
 * The agent that `init --add-entry` can name, or `undefined`: an active one whose settings are checked before its entry.
 * `here`: the agent itself is on this machine. Without it, it gets no entry.
 */
export function addableEntry(
  agent: string, env: NodeJS.ProcessEnv, table: AgentTable = AGENT_TABLE,
): { readonly product: string; readonly here: boolean } | undefined {
  const row = table.find(one => one.key === agent);
  if (row === undefined || !row.active || WAYS[row.key]?.rewrites === undefined) return undefined;
  return { product: row.product, here: isOnMachine({ env, table }, row.key) };
}

/** Is the folder there that gets our entry of this agent? A folder for a file of our own says nothing of the agent. */
export function hasEntryFolder(agent: AgentRow['key'], env: NodeJS.ProcessEnv, home: string): boolean {
  const way = WAYS[agent];
  const folder = way === undefined || way.store === 'file' ? null : folderOf(way, env, home);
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

type Step = Pick<EntryOutcome, 'state' | 'code' | 'reason' | 'note'>;

const state = (value: EntryState): Step => ({ state: value });
const failed = (code: ErrorCode): Step => ({ state: 'failed', code });

const COSTS: Readonly<Record<SettingsRisk, string>> = {
  comment: 'and the comments in it would be lost, and if Goose can not read the file, all settings in it too',
  unreadable: 'and this tool can not read that file to check it',
  form: 'and this tool can not be sure that all settings stay',
  absent: 'and this tool did not find that file to check it',
};

/**
 * What stands against a new entry of this agent, or `undefined`. `note` is the line of `init` and `doctor`. `byHand`
 * comes before the text that a person adds by hand. Neither holds text of the file or a path.
 */
function atRisk({ options, home }: Call, agent: string, { rewrites }: Way):
  { readonly reason: SettingsRisk; readonly note: string; readonly byHand: string } | undefined {
  if (rewrites === undefined) return undefined;
  const reason = rewrites.check(options.env, home);
  if (reason === 'safe') return undefined;
  const product = productOf(agent);
  // A file that was not found can still be there, in another place.
  const [toAdd, copy] = reason === 'absent'
    ? ['If you have that file, make a copy of it first. To add the entry anyway, run:',
      'If you have that file, make a copy of it first']
    : ['To add the entry anyway, make a copy of that file first, then run:', 'Make a copy of that file first'];
  return {
    reason,
    note: `${product} has no search entry: ${product} would write its ${rewrites.file} new, ${COSTS[reason]}. ` +
      `${toAdd} archive init --add-entry ${agent}`,
    byHand: `If you add it, ${product} writes its ${rewrites.file} new, and comments or settings in it can be lost. ` +
      `${copy}. `,
  };
}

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
function repairInFile(run: Run, { agent, way, kind }: Slot, row: MachineEntry, ours: Ours): Step {
  const text = ourText(way, kind, ours, agent);
  const replaced = replaceInFile(row.file, bytes => kind === 'mcp'
    ? replaceMember(bytes, way.form.path, server, oldText(way, bytes, row.text), text, way.syntax)
    : replaceElement(bytes, HOOK_PATH, row.text, text, way.syntax),
  fileChange(run, agent));
  if (!replaced.ok) return failed(replaced.error.code);
  const outcome = replaced.value.state;
  if (outcome === 'replaced') return keep(run, { ...row, text }, 'repaired');
  if (outcome === 'refused') return state('later');
  if (outcome === 'changed') return failed('CONCURRENT_CHANGE');
  if (outcome === 'absent') return state('taken-out');
  if (outcome !== 'other' && outcome !== 'missing') return state('no-way');
  // A run that stopped after the file and before the row left our new value there.
  const present = presentAt(row.file, way, kind, text);
  if (present.state === 'entry' && (kind === 'hook' || countsAsOurs(way, present.value, ours, agent))) {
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
  return after.state === 'entry' && countsAsOurs(way, after.value, ours, agent) ? ok(after.value) : err('IO_ERROR');
}

/** Codex: only its program reads and writes the entry. Its `add` replaces one of the same name, so look first. */
function repairByProgram(run: Run, slot: Slot, row: MachineEntry, old: Ours, ours: Ours): Step {
  if (statPath(row.file).ok && isGonePath(row.file)) return state('taken-out');
  const folder = dirname(row.file);
  const found = askProgram(run, slot.way, folder);
  if (found.state === 'none') return state('taken-out');
  if (found.state === 'no-program') return state('no-way');
  if (found.state !== 'entry') return failed('IO_ERROR');
  const text = ourText(slot.way, 'mcp', ours, slot.agent);
  if (countsAsOurs(slot.way, found.value, ours, slot.agent)) return keep(run, { ...row, text }, 'repaired');
  if (!countsAsOurs(slot.way, found.value, old, slot.agent)) return state('not-ours');
  const added = addByProgram(run, slot, ours, folder, () => askProgram(run, slot.way, folder));
  if (added === 'no-program') return state('no-way');
  if (added === 'refused') return state('later');
  return added.ok ? keep(run, { ...row, text }, 'repaired') : failed(added.error.code);
}

/** Would the agent change one of these paths in its settings, so that the entry names another program? */
const isReplaced = ({ replaces }: Way, parts: HookCommandParts): boolean =>
  replaces !== undefined && [parts.node, parts.entry].some(path => replaces.text.test(path));

/** Why the agent gets no entry that names these paths, as the start of a line, or `undefined` when it can get one. */
function whyReplaced(way: Way, product: string, parts: HookCommandParts | undefined): string | undefined {
  if (parts === undefined || way.replaces === undefined || !isReplaced(way, parts)) return undefined;
  return `${product} changes ${way.replaces.named} in a path of its settings, and the path of Node or of this tool holds one`;
}

/** Why our paths can not go into an entry now, or `undefined` when they can: they stay outside the project. */
function noPaths(run: Run, way: Way): Step | undefined {
  const folders = run.folders();
  if (folders === undefined) return failed('GIT_FAILED');
  return namesProject(run.parts, folders) || isReplaced(way, run.parts) ? state('no-way') : undefined;
}

/** A row whose paths are there costs nothing. A path that is there is never replaced, also of another version. */
function repair(run: Run, slot: Slot, row: MachineEntry): Step {
  const old = partsOf(slot.way, row);
  if (old === undefined || !isGone(old)) return state('kept');
  if (!run.quiet(row.file)) return state('recent');
  const script = scriptIn(slot.way, dirname(row.file));
  if (script !== undefined) return state(script.named ? 'not-ours' : 'no-way');
  // The variables stay: a run that repairs, such as a worker of our server, need not have them.
  const ours = { ...run.parts, env: old.env };
  return noPaths(run, slot.way) ??
    (slot.way.store === 'command' ? repairByProgram(run, slot, row, old, ours) : repairInFile(run, slot, row, ours));
}

/** `backup`: the name that the old row of this place holds, when it is made again. */
function makeByProgram(run: Run, slot: Slot, file: string, backup: string | null): Step {
  const { agent, way } = slot;
  const found = askProgram(run, way);
  if (found.state === 'no-program') return state('no-way');
  if (found.state === 'unreadable') return failed('IO_ERROR');
  const ours = { ...run.parts, env: variablesOf(way, run.options.env) };
  const entry: MachineEntry = { agent, kind: 'mcp', way: 'command', file, text: ourText(way, 'mcp', ours, agent), backup };
  if (found.state === 'entry') {
    return countsAsOurs(way, found.value, ours, agent) ? keep(run, entry, 'adopted') : state('not-ours');
  }
  const added = addByProgram(run, slot, ours, undefined, () => askProgram(run, way));
  if (added === 'no-program') return state('no-way');
  if (added === 'refused') return state('later');
  return added.ok ? keep(run, entry, 'added') : failed(added.error.code);
}

/** Where the settings of an agent are: the folder as it was named, its real path, and the file that gets our entry. */
interface Place {
  readonly folder: string;
  readonly real: string;
  readonly name: string;
}

/**
 * An insert into the JSON file of an agent, or the row of an entry that is there already. The change goes to the file
 * below the folder as it was named, so that a folder that is a link gets no insert. `old` is the old row of this place.
 */
function makeInFile(
  run: Run, slot: Slot, { folder, real, name }: Place, rows: readonly MachineEntry[], old: MachineEntry | undefined,
): Step {
  const { agent, way, kind } = slot;
  const ours = { ...run.parts, env: variablesOf(way, run.options.env) };
  const value = ourText(way, kind, ours, agent);
  const addition = additionOf(way, kind, value);
  const now = run.options.now === undefined ? {} : { now: run.options.now };
  const seen = lookAcross(way, kind, folder, value);
  const script = scriptIn(way, folder);
  const isOurs = (present: unknown): boolean => countsAsOurs(way, present, ours, agent);
  if (script?.named === true ||
      (kind === 'mcp' && !(seen.elsewhere.every(isOurs) && seen.entries.every(one => isOurs(one.value))))) {
    return state('not-ours');
  }
  if (script !== undefined || seen.unreadable.length > 0) return state('no-way');
  const held = seen.entries.find(one => one.name === name) ?? seen.entries[0];
  // The person moved our entry to another file that the agent merges. A second one is not made.
  if (held !== undefined && old !== undefined && held.name !== name) return state('kept');

  const path = join(folder, held?.name ?? name);
  const file = join(real, held?.name ?? name);
  const named = rows.find(row => row.file === file && row.backup !== null)?.backup ?? null;
  if (held !== undefined) {
    const own = named === null ? unnamedBackup(path, addition, now) : ok(null);
    if (!own.ok) return failed(own.error.code);
    const text = JSON.stringify(held.value);
    return keep(run, { agent, kind, way: 'insert', file, text, backup: own.value }, 'adopted');
  }
  // No new entry: it is not known if the agent reads this place together with the other one.
  if (seen.other !== undefined) return state(seen.elsewhere.length > 0 ? 'kept' : 'no-way');

  const done = insertIntoFile(path, addition, { backup: named, create: true, ...now, ...fileChange(run, agent) });
  if (!done.ok) return failed(done.error.code);
  if (done.value.state === 'inserted') {
    const { text, backup } = done.value;
    return keep(run, { agent, kind, way: 'insert', file, text, backup: backup ?? old?.backup ?? null }, 'added');
  }
  if (done.value.state === 'refused') return state('later');
  return done.value.state === 'changed' || done.value.state === 'exists' ? failed('CONCURRENT_CHANGE') : state('no-way');
}

/**
 * A file of our own, or the row of one that is there already. It is made only when the agent is on this machine,
 * because a folder that we would write into proves nothing. A new file waits for `init`, and while a settings file of
 * the agent is at risk; a file that is there already causes no write of the agent.
 */
function makeOwnEntry(run: Run, { agent, way }: Slot, folder: string): Step {
  if (!isOnMachine(run.options, agent)) return state('no-folder');
  const place = ownPlaceOf(way, folder);
  const file = ownPath(place);
  // A path that can not be looked at is for the guards of the write.
  if (follow(file).ok && !run.quiet(file)) return state('recent');
  if (!run.mayAdd()) return state('later');
  const refused = noPaths(run, way);
  if (refused !== undefined) return refused;

  const value = ourText(way, 'mcp', { ...run.parts, env: variablesOf(way, run.options.env) }, agent);
  const change = fileChange(run, agent);
  let risk: Step | undefined;
  // Asked before the first folder, and again directly before the file appears.
  const mayWrite = (): boolean => {
    if (!run.mayWrite(agent)) return false;
    // A worker can start with other variables than the terminal of the person, so only `init` judges that file.
    if (way.rewrites !== undefined && run.options.putBack !== true) return false;
    const found = run.options.addEntry === agent ? undefined : atRisk(run, agent, way);
    risk = found === undefined ? undefined : { state: 'at-risk', reason: found.reason, note: found.note };
    return risk === undefined;
  };
  const done = makeOwn(place, ownBytes(way, value), { ...change, mayWrite });
  if (!done.ok) return failed(done.error.code);
  const row: MachineEntry = { agent, kind: 'mcp', way: 'file', file, text: value, backup: null };
  switch (done.value) {
    case 'made': return keep(run, row, 'added');
    case 'same': return keep(run, row, 'adopted');
    case 'other': return state('not-ours');
    case 'unsafe': return state('no-way');
    case 'refused': return risk ?? state('later');
    case 'changed': return failed('CONCURRENT_CHANGE');
  }
}

function missingSettingsNote(call: Call, agent: AgentRow['key'], way: Way, folder: string): string | undefined {
  const seen = statPath(folder);
  if (!seen.ok || seen.value !== undefined || !isOnMachine(call.options, agent)) return undefined;
  const { env } = call.options;
  const moved = way.moves?.find(({ variable }) => Boolean(env[variable]));
  let place = `~/${way.folder}`;
  if (way.variable !== undefined && env[way.variable] !== undefined) place = `named by ${way.variable}`;
  if (moved !== undefined) place = moved.below === '' ? `named by ${moved.variable}` : `${moved.below} in ${moved.variable}`;
  const product = productOf(agent);
  return `${product} has no settings folder, so it gets no entry. ` +
    `Start ${product} once or make the folder ${place}. Then run archive init again.`;
}

/**
 * A place with no row, or with a row whose entry is gone: add our entry there, or keep the row of an entry that is what
 * we would write. `old` is that row. It keeps its file.
 */
function make(run: Run, slot: Slot, rows: readonly MachineEntry[], old?: MachineEntry): Step {
  const folder = folderOf(slot.way, run.options.env, run.home);
  if (folder === null) return state('no-place');
  if (slot.way.store === 'file') return makeOwnEntry(run, slot, folder);
  const real = realFolder(folder);
  if (real === undefined) {
    const note = slot.kind === 'mcp' ? missingSettingsNote(run, slot.agent, slot.way, folder) : undefined;
    return note === undefined ? state('no-folder') : { state: 'no-folder', note };
  }
  const name = old === undefined ? fileIn(slot.way, folder) : basename(old.file);
  const file = join(real, name);
  if (!run.quiet(file)) return state('recent');
  if (!run.mayAdd()) return state('later');
  return noPaths(run, slot.way) ?? (slot.way.store === 'command'
    ? makeByProgram(run, slot, file, old?.backup ?? null) : makeInFile(run, slot, { folder, real, name }, rows, old));
}

/** Does the row name the settings file that the agent has now? */
function atPresentPlace(run: Run, way: Way, row: MachineEntry): boolean {
  const folder = folderOf(way, run.options.env, run.home);
  if (folder === null) return false;
  // A file of our own can be put back with its folder.
  if (way.store === 'file') return ownPath(ownPlaceOf(way, folder)) === row.file;
  const real = realFolder(folder);
  return real !== undefined && mergedOf(way).some(name => join(real, name) === row.file);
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
  if (found === 'out') return make(run, slot, rows, row);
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
      if (row === undefined) return make(held, slot, rows);
      return options.putBack === true ? restore(held, slot, row, rows) : repair(held, slot, row);
    };
    // Two projects can set up one JSON file at the same time. No lock is held while a program of an agent runs.
    const step = way.store === 'command' ? look(run) : holding(run, look);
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
  if (old === undefined || !countsAsOurs(way, found.value, old, row.agent)) return ok('changed');
  if (!stillLast(call.home)) return ok('listed');
  if (!succeeded(start(call, way, ['mcp', 'remove', server], folder))) return err('IO_ERROR');
  return askProgram(call, way, folder).state === 'none' ? ok('removed') : err('IO_ERROR');
}

/** Remove the entry of one row if it is still what we wrote. */
function removeRow(call: Call, row: MachineEntry): Result<Removed> {
  const way = WAYS[row.agent as AgentRow['key']];
  if (way === undefined || row.way !== way.store || (row.kind === 'hook' && way.startHook !== true)) return ok('stays');
  const found = statPath(row.file);
  if (found.ok && found.value === undefined) return ok('gone');
  if (way.store === 'command') return removeByProgram(call, way, row);
  if (!stillLast(call.home)) return ok('listed');
  // A file that can not be read stays, so that the other files are still done. A failed write is an error.
  if (!readGuarded(row.file).ok) return ok('stays');
  if (way.store === 'file') {
    const whole = removeOwn(row.file, ownBytes(way, row.text));
    if (!whole.ok) return whole;
    switch (whole.value) {
      case 'removed': return ok('removed');
      case 'absent': return ok('gone');
      case 'unsafe': return ok('stays');
      case 'changed': return err('CONCURRENT_CHANGE');
      // The person added to the file, so only our member goes.
      case 'differs': break;
    }
  }
  const done = removeFromFile(row.file, bytes => row.kind === 'mcp'
    ? removeMember(bytes, way.form.path, server, oldText(way, bytes, row.text), way.syntax)
    : removeElement(bytes, HOOK_PATH, row.text, way.syntax));
  // `INTERNAL`: the edit failed its own check, so nothing was written.
  if (!done.ok) return done.error.code === 'BAD_INPUT' || done.error.code === 'INTERNAL' ? ok('stays') : done;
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
    // Each row of one file is of one agent.
    const way = WAYS[rows[0]?.agent as AgentRow['key']];
    const kept = removeBackup(file, bytes => rows.some(row => row.kind === 'mcp'
      ? way === undefined || presentIn(bytes, way, 'mcp', row.text).state !== 'none' : mentionsHook(bytes, row.agent)),
    way?.syntax);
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
  const inFile = way.store !== 'command';
  const present = inFile ? presentAt(row.file, way, row.kind, row.text)
    : isGonePath(row.file) ? NONE : askProgram(call, way, dirname(row.file));
  if (present.state === 'entry') {
    if (row.kind === 'hook') return 'same';
    const same = inFile ? isDeepStrictEqual(present.value, JSON.parse(row.text))
      : countsAsOurs(way, present.value, old, row.agent);
    return same ? 'same' : 'changed';
  }
  if (present.state !== 'none') return 'unknown';
  if (row.kind !== 'hook') return 'out';
  const read = readGuarded(row.file);
  return read.ok && read.value.state === 'read' && mentionsHook(read.value.bytes, row.agent) ? 'changed' : 'out';
}

/** What `doctor` finds at the place of one entry, in one fixed word. */
export type EntryWord = 'ours' | 'changed' | 'taken-out' | 'not-ours' | 'program-gone' | 'none' | 'unknown';

/** The word of a place, and the lines about it when the person has to know. */
interface Finding {
  readonly word: EntryWord;
  readonly notes: readonly string[];
}

const found = (word: EntryWord, ...notes: readonly string[]): Finding => ({ word, notes });

const notOursLine = (product: string): string =>
  `${product} has an MCP entry named archive that is not ours. It stays as it is.`;

/** The exact command or JSON lines with which the person can add an entry that this tool can not add. */
function addLines(way: Way, kind: Kind, ours: Ours, agent: string, file: string): string {
  if (way.store === 'command') {
    const env = Object.fromEntries(Object.entries(ours.env).map(([name, value]) => [name, shellQuote(value)]));
    const words = way.command?.add(shellQuote(ours.node), [shellQuote(ours.entry), 'mcp', '--agent', agent], env) ?? [];
    return `run: ${[way.command?.program, ...words].join(' ')}`;
  }
  const value = ourText(way, kind, ours, agent);
  return kind === 'mcp' ? `add this to ${file}: ${documentOfOurs(way, value)}`
    : `add this to hooks.SessionStart in ${file}: ${value}`;
}

/** The parts of our command for the lines of `doctor`. */
interface OwnParts {
  /** To know an entry of ours. */
  readonly known: HookCommandParts | undefined;
  /** For a line that tells a person to add an entry: only paths that are proven to be good in that entry. */
  readonly named: (way: Way) => HookCommandParts | undefined;
}

const unreadLine = (script: string): string =>
  `This tool can not read ${script}, so it can not tell if that file adds a server named ${server}.`;

/**
 * A row whose entry is in place, while the script of its folder names our server too or can not be read. Then nothing
 * is added or repaired.
 */
function scriptedRow(
  way: Way, row: MachineEntry, product: string, script: Blocked, inPlace: boolean, parts: OwnParts,
): Finding {
  if (script.named) {
    return found('not-ours', inPlace ? `${product} has two places that name an MCP server ${server}: ${row.file} and ` +
      `${script.path}. The one in ${script.file} wins.` : notOursLine(product));
  }
  const old = partsOf(way, row);
  if (old === undefined || !isGone(old)) return found('unknown', unreadLine(script.path));
  const named = parts.named(way);
  const line = named === undefined ? ''
    : ` If it adds none, ${addLines(way, row.kind, { ...named, env: old.env }, row.agent, row.file)}`;
  return found('program-gone', `The ${NAMED[row.kind]} of ${product} names a program that is gone, and it is not ` +
    `repaired. ${unreadLine(script.path)}${line}`);
}

function rowFinding(call: Call, way: Way, row: MachineEntry, product: string, parts: OwnParts): Finding {
  const look = lookAtRow(call, way, row);
  if (look === 'changed') {
    return found('changed', row.kind === 'mcp' ? notOursLine(product)
      : `${product} has a start hook of this tool that was changed. It stays as it is.`);
  }
  if (look === 'out') {
    // The person can have gone over to another place that the agent has for its servers.
    const moved = way.alsoAt === undefined && way.script === undefined ? undefined
      : freeFinding(call, { agent: row.agent as AgentRow['key'], way, kind: row.kind }, dirname(row.file), parts, product);
    if (moved?.word === 'ours') return moved;
    // Where `init` would not make it again, the line says why.
    const why = whyReplaced(way, product, parts.known);
    const again = `The ${NAMED[row.kind]} of ${product} was taken out. ` +
      (why === undefined ? 'To add it again, run: archive init' : `${why}, so it gets no new one.`);
    return found('taken-out', ...(moved?.notes.length ? moved.notes : [atRisk(call, row.agent, way)?.note ?? again]));
  }
  const script = scriptIn(way, dirname(row.file));
  if (script !== undefined) return scriptedRow(way, row, product, script, look === 'same', parts);
  const old = partsOf(way, row);
  if (old === undefined || !isGone(old)) return found(look === 'same' ? 'ours' : 'unknown');
  const gone = `The ${NAMED[row.kind]} of ${product} names a program that is gone`;
  const why = whyReplaced(way, product, parts.known);
  if (why !== undefined) return found('program-gone', `${gone}. It is not repaired: ${why}.`);
  // A file that we can not read gets no repair, so the person gets the line.
  if (look !== 'unknown' || way.store === 'command') return found('program-gone', `${gone}. The next capture repairs it.`);
  const named = parts.named(way);
  const line = named === undefined ? ''
    : ` To repair it, ${addLines(way, row.kind, { ...named, env: old.env }, row.agent, row.file)}`;
  return found('program-gone', `${gone}, and its file can not be changed.${line}`);
}

/** A place with no row: an entry of the name that is or is not ours, or a place that only the person can fill. */
function freeFinding(call: Call, slot: Slot, folder: string, parts: OwnParts, product: string): Finding {
  const { agent, way, kind } = slot;
  const env = variablesOf(way, call.options.env);
  const known = parts.known === undefined ? undefined : { ...parts.known, env };
  const value = known === undefined ? '{}' : ourText(way, kind, known, agent);
  const isOurs = (present: unknown): boolean => known !== undefined && countsAsOurs(way, present, known, agent);
  const toAdd = (files: readonly string[]): Finding => {
    const named = parts.named(way);
    const what = kind === 'mcp' ? 'entry' : 'start hook';
    const warning = atRisk(call, agent, way)?.byHand ?? '';
    return found('unknown', ...(named === undefined ? [] : files.map(file =>
      `${product} has no ${what} of this tool. ${warning}To add it, ` +
      addLines(way, kind, { ...named, env }, agent, file))));
  };
  if (way.store === 'command') {
    const present = askProgram(call, way);
    if (present.state === 'entry') return isOurs(present.value) ? found('ours') : found('not-ours', notOursLine(product));
    // With no answer of the program, its `add` could replace an entry that is there, so no command is named.
    if (present.state === 'no-program') return toAdd([join(folder, way.file)]);
    return found(present.state === 'none' ? 'none' : 'unknown');
  }
  if (way.store === 'file') {
    if (!isOnMachine(call.options, agent)) return found('none');
    const place = ownPlaceOf(way, folder);
    const look = lookOwn(place, ownBytes(way, value));
    if (!look.ok || look.value === 'unsafe') return toAdd([ownPath(place)]);
    if (look.value === 'other') return found('not-ours', notOursLine(product));
    if (look.value === 'absent') {
      // A worker makes no file of an agent with this field, so the person hears of it here.
      if (way.rewrites === undefined) return found('none');
      return found('none', atRisk(call, agent, way)?.note ?? `${product} has no search entry. To add it, run: archive init`);
    }
    return found(known === undefined ? 'unknown' : 'ours');
  }
  const seen = lookAcross(way, kind, folder, value);
  const script = scriptIn(way, folder);
  if (script?.named === true ||
      (kind === 'mcp' && !(seen.elsewhere.every(isOurs) && seen.entries.every(one => isOurs(one.value))))) {
    return found('not-ours', notOursLine(product));
  }
  const there = seen.entries.length + seen.elsewhere.length > 0;
  if (script !== undefined) {
    // The person is told to add an entry only where the file of the settings holds none.
    const named = there ? undefined : parts.named(way);
    const line = named === undefined ? ''
      : ` If it adds none, ${addLines(way, kind, { ...named, env }, agent, join(folder, way.file))}`;
    return found('unknown', `${unreadLine(script.path)}${line}`);
  }
  if (there) return found(known === undefined ? 'unknown' : 'ours');
  if (seen.other !== undefined) {
    const named = parts.named(way);
    if (named === undefined) return found('unknown');
    // The form of that place, without the fields of ours that only say a default.
    const fields = Object.entries(way.form.value(named.node, argsOf(named.entry, agent), env))
      .filter(([field]) => !Object.hasOwn(way.form.silent, field));
    const text = documentOfOurs(way, JSON.stringify(Object.fromEntries(fields)), seen.other.path);
    return found('unknown',
      `${product} has no entry of this tool. To add it, add this to ${join(folder, seen.other.name)}: ${text}`);
  }
  return seen.unreadable.length > 0 ? toAdd(seen.unreadable.map(name => join(folder, name))) : found('none');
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
  const why = whyReplaced(way, product, parts.known);
  const noEntry = why === undefined ? [] : [`${why}, so ${product} gets no entry of this tool.`];
  const folder = folderOf(way, call.options.env, call.home);
  if (folder === null) {
    const named = parts.named(way);
    const warning = atRisk(call, key, way)?.byHand ?? '';
    return {
      words: eachKind(way, 'unknown'),
      notes: named === undefined ? noEntry : [
        `${product} has no known settings place, so it gets no entry. ${warning}To add it, ` +
        addLines(way, 'mcp', { ...named, env: variablesOf(way, call.options.env) }, key, `its ${way.file}`),
      ],
    };
  }
  const real = realFolder(folder);
  // The folder of a file of our own need not be there.
  if (real === undefined && way.store !== 'file') {
    const note = missingSettingsNote(call, key, way, folder);
    return { words: eachKind(way, 'none'), notes: note === undefined ? [] : [note] };
  }
  // A place with no entry that can get none says why, as `init` would add nothing there.
  const free = (kind: Kind): Finding => {
    const made = freeFinding(call, { agent: key, way, kind }, folder, parts, product);
    return made.word === 'none' || made.word === 'unknown' ? found(made.word, ...made.notes, ...noEntry) : made;
  };
  const findings = kindsOf(way).map(kind => {
    const row = rows.find(entry => entry.agent === key && entry.kind === kind);
    return [kind, row === undefined ? free(kind) : rowFinding(call, way, row, product, parts)] as const;
  });
  const notes = findings.flatMap(([, finding]) => finding.notes);
  const backups = way.store !== 'insert' || real === undefined ? []
    : filesOf(way).map(name => `${join(real, name)}.archive-backup`);
  const left = backups.filter(backup => !isGonePath(backup) && !rows.some(row => row.backup === backup));
  return {
    words: Object.fromEntries(findings.map(([kind, finding]) => [kind, finding.word])),
    notes: [...notes, ...left.map(backup => 'A backup that no entry names stays, and it can stop a new entry. ' +
      `If you do not need it, move it away: ${backup}`)],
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
  const named = (way: Way): HookCommandParts | undefined => {
    const folders = known === undefined ? undefined : call.folders();
    return known !== undefined && folders !== undefined && !namesProject(known, folders) && !isReplaced(way, known)
      ? known : undefined;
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
