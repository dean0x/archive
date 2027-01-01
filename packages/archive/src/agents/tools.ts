import { parseJson } from '@internal/contract';

/**
 * The tools of each agent: the class of a tool, and where its arguments hold paths and commands. A table judges
 * nothing. The rule for secret files is in `redact/secret-files.ts`. A table holds only tools that were seen in the
 * session files of the agent or that are documented. Any other tool has the class `unknown`.
 */

export type ToolClass = 'read' | 'write' | 'shell' | 'other' | 'unknown';

/** What one tool call does, as far as the rule for secret files needs it. */
export interface ToolUse {
  readonly class: ToolClass;
  readonly paths: readonly string[];
  readonly commands: readonly string[];
}

export interface ToolEntry {
  readonly class: Exclude<ToolClass, 'unknown'>;
  /**
   * The argument with a path or a list of paths. With `of`, a path can also be an object with the path in this field.
   * With more than one field, each one that the arguments have is read.
   */
  readonly paths?: { readonly field: string | readonly string[]; readonly of?: string };
  /** The argument with a command or a list of commands. With more than one, each one that the arguments have is read. */
  readonly commands?: string | readonly string[];
  /** The argument with the further words of a command. A command can then be an object of `command` and of these. */
  readonly words?: string;
  /**
   * The argument is a patch in free text, never JSON, or with a name, the field that holds that text. Its header lines
   * name the files.
   */
  readonly patch?: true | string;
  /** The arguments can also be a plain text: it is then the patch, the path or the command. */
  readonly plain?: true;
}

export interface ToolTable {
  /** The side file of a session keeps it in the field `tools`. Raise it with each change of the table. */
  readonly version: string;
  readonly tools: ReadonlyMap<string, ToolEntry>;
}

export const UNKNOWN_USE: ToolUse = Object.freeze({ class: 'unknown', paths: [], commands: [] });

export type Fields = Readonly<Record<string, unknown>>;

export function fieldsOf(value: unknown): Fields | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;
}

const entries = (names: readonly string[], entry: ToolEntry): ReadonlyArray<readonly [string, ToolEntry]> =>
  names.map(name => [name, entry]);

const table = (version: string, rows: ReadonlyArray<readonly [string, ToolEntry]>): ToolTable =>
  Object.freeze({ version, tools: new Map(rows) });

/** Claude Code has its own parser, so the rule reads the fields of these tools itself. */
export const CLAUDE_CODE_TOOLS: ToolTable = table('1', [
  ...entries(['Read', 'NotebookRead', 'Grep'], { class: 'read' }),
  ...entries(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'], { class: 'write' }),
  ...entries(['Bash'], { class: 'shell' }),
  // Tools that take prose, ids or a web address. Only their path fields can name a file that they read.
  ...entries([
    'Agent', 'AskUserQuestion', 'BashOutput', 'CronCreate', 'CronDelete', 'CronList', 'EnterPlanMode', 'EnterWorktree',
    'ExitPlanMode', 'ExitWorktree', 'Glob', 'KillBash', 'KillShell', 'LS', 'ListAgents', 'PushNotification',
    'RemoteTrigger', 'ReportFindings', 'ScheduleWakeup', 'SendMessage', 'Skill', 'SlashCommand', 'StructuredOutput',
    'SubagentHandback', 'Task', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskOutput', 'TaskStop', 'TaskUpdate', 'TodoRead',
    'TodoWrite', 'ToolSearch', 'WebFetch', 'WebSearch', 'Workflow',
  ], { class: 'other' }),
]);

const TABLES: ReadonlyMap<string, ToolTable> = new Map([
  ['claude-code', CLAUDE_CODE_TOOLS],
  ['codex', table('1', [
    ['exec_command', { class: 'shell', commands: 'cmd' }],
    ['apply_patch', { class: 'write', patch: true }],
  ])],
  // The tools of both lines. 2.x renames `bash`, `apply_patch` and `task`, and names a file in `path`. A call that the
  // copy to 2.x kept has the old field. `lsp`, `execute`, each tool that reads other sessions and each tool of an MCP
  // server stay `unknown`.
  ['opencode', table('3', [
    ...entries(['bash', 'shell'], { class: 'shell', commands: 'command' }),
    ['read', { class: 'read', paths: { field: ['filePath', 'path'] } }],
    ...entries(['write', 'edit'], { class: 'write', paths: { field: ['filePath', 'path'] } }),
    ...entries(['apply_patch', 'patch'], { class: 'write', patch: 'patchText' }),
    // A search can leave out its path and its filter, and its filter can name a file too. With no filter, each text of
    // the call is judged.
    ['grep', { class: 'read', paths: { field: 'include' } }],
    // A list of names reads no content.
    ['glob', { class: 'other', paths: { field: 'path' } }],
    ...entries(
      ['invalid', 'plan_exit', 'question', 'skill', 'subagent', 'task', 'todowrite', 'webfetch', 'websearch'],
      { class: 'other' },
    ),
  ])],
  ['pi', table('2', [
    ['bash', { class: 'shell', commands: 'command' }],
    ...entries(['read'], { class: 'read', paths: { field: 'path' } }),
    ...entries(['write', 'edit'], { class: 'write', paths: { field: 'path' } }),
    // A search can leave out its path, and a glob can name a file too. Then each text of the call is judged.
    ...entries(['grep'], { class: 'read', paths: { field: 'path' } }),
    // These list names only, so they read no content.
    ...entries(['find', 'ls'], { class: 'other', paths: { field: 'path' } }),
  ])],
  ['kimi-code', table('2', [
    ['Bash', { class: 'shell', commands: 'command' }],
    ['Read', { class: 'read', paths: { field: 'path' } }],
    ...entries(['Write', 'Edit'], { class: 'write', paths: { field: 'path' } }),
    // A search can leave out its path, and a glob can name a file too. Then each text of the call is judged.
    ['Grep', { class: 'read', paths: { field: 'path' } }],
    // A list of names reads no content, and a subagent has rows of its own.
    ['Glob', { class: 'other', paths: { field: 'path' } }],
    ...entries(['Agent'], { class: 'other' }),
  ])],
  // A tool that runs code, calls another tool or can name a file in any field is not here. It stays `unknown`, so the
  // rule tests each text of its arguments.
  ['qwen-code', table('2', [
    ['run_shell_command', { class: 'shell', commands: 'command' }],
    ['monitor', { class: 'shell', commands: 'command' }],
    ...entries(['read_file', 'zoom_image'], { class: 'read', paths: { field: 'file_path' } }),
    ...entries(['write_file', 'edit'], { class: 'write', paths: { field: 'file_path' } }),
    ['notebook_edit', { class: 'write', paths: { field: 'notebook_path' } }],
    // A search can leave out its path, and a glob can name a file too. Then each text of the call is judged.
    ['grep_search', { class: 'read', paths: { field: 'path' } }],
    // These list names only, so they read no content.
    ...entries(['glob', 'list_directory'], { class: 'other', paths: { field: 'path' } }),
    ...entries([
      'advisor', 'agent', 'ask_user_question', 'ask_user_question_async', 'autofix_pr', 'create_sub_session',
      'cron_create', 'cron_delete', 'cron_list', 'enter_plan_mode', 'enter_worktree', 'exit_plan_mode', 'exit_worktree',
      'get_context_remaining', 'get_goal', 'list_agents', 'list_sub_sessions', 'loop_wakeup', 'manage_memory',
      'mcp_events', 'propose_goal', 'prune_tool_result', 'report_findings', 'request_shutdown', 'save_memory',
      'search_memory', 'send_message', 'skill', 'structured_output', 'subscribe_mcp_event', 'task_create', 'task_list',
      'task_stop', 'task_update', 'team_create', 'team_delete', 'team_plan_approval', 'todo_write', 'tool_search',
      'update_goal', 'wait_for_user_input', 'wait_sub_sessions', 'web_fetch', 'web_search',
    ], { class: 'other' }),
  ])],
  ['gemini-cli', table('2', [
    ['run_shell_command', { class: 'shell', commands: 'command' }],
    ['read_file', { class: 'read', paths: { field: 'file_path' } }],
    ...entries(['write_file', 'replace'], { class: 'write', paths: { field: 'file_path' } }),
    ['read_many_files', { class: 'read', paths: { field: 'include' } }],
    // A search can leave out its folder, and its filter can name a file too. Then each text of the call is judged.
    ['grep_search', { class: 'read', paths: { field: 'dir_path' } }],
    ...entries(['glob', 'list_directory'], { class: 'other', paths: { field: 'dir_path' } }),
    ['get_internal_docs', { class: 'other', paths: { field: 'path' } }],
    ...entries([
      'activate_skill', 'ask_user', 'complete_task', 'enter_plan_mode', 'exit_plan_mode', 'google_web_search',
      'invoke_agent', 'list_background_processes', 'list_mcp_resources', 'tracker_add_dependency', 'tracker_create_task',
      'tracker_get_task', 'tracker_list_tasks', 'tracker_update_task', 'tracker_visualize', 'update_topic', 'web_fetch',
      'write_todos',
    ], { class: 'other' }),
  ])],
  // The built-in tools, with and without the name of their extension, which older rows have. Each other tool stays
  // `unknown`.
  ['goose', table('1', ['', 'developer__'].flatMap((prefix): ReadonlyArray<readonly [string, ToolEntry]> => [
    [`${prefix}shell`, { class: 'shell', commands: 'command' }],
    ...entries([`${prefix}write`, `${prefix}edit`], { class: 'write', paths: { field: 'path' } }),
    // A list of names reads no content.
    [`${prefix}tree`, { class: 'other', paths: { field: 'path' } }],
    [`${prefix}read_image`, { class: 'read', paths: { field: 'source' } }],
  ]))],
  // The built-in tools, the old names, the command that a person types after `!`, and the tools of our server, also in
  // the form of older releases. `terminal` types text into a program, `read_mcp_resource` takes an address, and the
  // fields of the `lsp_` tools are not all known, so these stay `unknown`.
  ['crush', table('1', [
    ...entries(['bash', 'shell_command'], { class: 'shell', commands: 'command' }),
    ['view', { class: 'read', paths: { field: 'file_path' } }],
    ...entries(['write', 'edit', 'multiedit', 'download'], { class: 'write', paths: { field: 'file_path' } }),
    // A search can leave out its path, and its filter can name a file too. With neither, each text of the call is judged.
    ['grep', { class: 'read', paths: { field: ['path', 'include'] } }],
    ...entries(['glob', 'ls'], { class: 'other', paths: { field: 'path' } }),
    ['fetch', { class: 'other', paths: { field: ['file_path'] } }],
    ...entries([
      'agent', 'agent_dispatch', 'agent_send', 'agent_status', 'agent_stop', 'agentic_fetch', 'crush_info', 'job_kill',
      'job_list', 'job_output', 'list_mcp_resources', 'question', 'recall', 'sourcegraph', 'todos', 'web_fetch',
      'web_search', 'mcp__archive__search', 'mcp__archive__show', 'mcp_archive_search', 'mcp_archive_show',
    ], { class: 'other' }),
  ])],
  // Cline takes loose forms of the arguments and stores them as the model gave them. `submit_and_exit` and the other
  // tools with prose read no file. A subagent, a team tool and a tool of an MCP server stay `unknown`.
  ['cline', table('2', [
    ['read_files', { class: 'read', paths: { field: ['files', 'paths', 'file_path'], of: 'path' }, plain: true }],
    ['run_commands', { class: 'shell', commands: ['commands', 'command', 'cmd'], words: 'args', plain: true }],
    // A file that the person attaches is a block of this type in the user message. It is a read of its path.
    ['file', { class: 'read', paths: { field: 'path' } }],
    ['editor', { class: 'write', paths: { field: 'path' } }],
    ['apply_patch', { class: 'write', patch: 'input', plain: true }],
    // A search names no file. With no path, each text of the call is judged.
    ['search_codebase', { class: 'read', paths: { field: 'path' } }],
    ...entries(
      ['ask_question', 'fetch_web_content', 'skills', 'submit_and_exit', 'switch_to_act_mode'], { class: 'other' },
    ),
  ])],
]);

const NO_TOOLS: ToolTable = table('1', []);

/** The table of an agent. A key that this version does not know has no tools, so each of its tools is `unknown`. */
export function toolTableOf(agent: string): ToolTable {
  return TABLES.get(agent) ?? NO_TOOLS;
}

const allTexts = (values: readonly unknown[]): values is readonly string[] => values.every(text => typeof text === 'string');

/** A text or a list of texts. With `of`, each one can also be an object that holds the text in this field. */
function textsOf(value: unknown, of?: string): readonly string[] | undefined {
  if (typeof value === 'string') return [value];
  const items: readonly unknown[] | undefined = Array.isArray(value) ? value
    : of !== undefined && fieldsOf(value) !== undefined ? [value] : undefined;
  if (items === undefined) return undefined;
  const texts = of === undefined ? items
    : items.map(item => (typeof item === 'string' ? item : fieldsOf(item)?.[of]));
  return allTexts(texts) ? texts : undefined;
}

/** One command: a text, or an object of `command` and of its further words. */
function commandOf(value: unknown, words: string): string | undefined {
  if (typeof value === 'string') return value;
  const held = fieldsOf(value);
  const command = held?.['command'];
  const more: unknown = held?.[words] ?? [];
  return typeof command === 'string' && Array.isArray(more) && allTexts(more) ? [command, ...more].join(' ') : undefined;
}

/** The names of the fields of an entry that the arguments have. A single name is read also when it is not there. */
const namesOf = (fields: Fields, field: string | readonly string[]): readonly string[] =>
  typeof field === 'string' ? [field] : field.filter(name => fields[name] !== undefined);

/** The texts of each of the fields, or undefined if one of them can not be read. */
function textsIn(
  names: readonly string[], read: (name: string) => readonly string[] | undefined,
): readonly string[] | undefined {
  const found = names.map(read);
  return found.every(texts => texts !== undefined) ? found.flat() : undefined;
}

/** The paths that the fields of an entry hold, or undefined if one of them can not be read. */
function pathsOf(fields: Fields, { field, of }: NonNullable<ToolEntry['paths']>): readonly string[] | undefined {
  return textsIn(namesOf(fields, field), name => textsOf(fields[name], of));
}

/** The commands that the fields of an entry hold, or undefined if one of them can not be read. */
function commandsOf(fields: Fields, field: string | readonly string[], words: string | undefined): readonly string[] | undefined {
  if (words === undefined) return textsIn(namesOf(fields, field), name => textsOf(fields[name]));
  // With further words beside it, the command of the arguments is one command with them.
  const joined = fields[words] !== undefined;
  const whole = joined ? commandOf(fields, words) : undefined;
  if (joined && whole === undefined) return undefined;
  const rest = textsIn(namesOf(fields, field).filter(name => !joined || name !== 'command'), name => {
    const value = fields[name];
    const commands = (Array.isArray(value) ? value as readonly unknown[] : [value]).map(item => commandOf(item, words));
    return commands.every(command => command !== undefined) ? commands : undefined;
  });
  return rest === undefined || whole === undefined ? rest : [whole, ...rest];
}

// The lines of a patch that name a file, and the other lines that start in the same way.
const PATCH_FILE = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/u;
const PATCH_OTHER = /^\*\*\* (?:Begin Patch|End Patch|End of File|Environment ID: .*)$/u;

/** The files that a patch names, or undefined if the text is no patch whose file names can all be read. */
function patchFiles(input: unknown): readonly string[] | undefined {
  if (typeof input !== 'string') return undefined;
  // Codex takes white space around these lines.
  const lines = input.split('\n').map(line => line.trim()).filter(line => line.startsWith('*** '));
  if (!lines.includes('*** Begin Patch') || !lines.includes('*** End Patch')) return undefined;
  const files: string[] = [];
  for (const line of lines) {
    const file = PATCH_FILE.exec(line)?.[1];
    if (file !== undefined) files.push(file);
    else if (!PATCH_OTHER.test(line)) return undefined;
  }
  return files;
}

/** The arguments as fields. A text is decoded as JSON first. */
function argumentsOf(args: unknown): Fields | undefined {
  if (typeof args !== 'string') return fieldsOf(args);
  const parsed = parseJson(args);
  return parsed.ok ? fieldsOf(parsed.value) : undefined;
}

/** A plain text in the place of the arguments. A text that starts like a JSON object or list and is none is no plain text. */
function plainText(args: unknown): string | undefined {
  if (typeof args !== 'string') return undefined;
  const parsed = parseJson(args);
  if (parsed.ok) return typeof parsed.value === 'string' ? parsed.value : undefined;
  return /^\s*[[{]/u.test(args) ? undefined : args;
}

/** The fields of the arguments. A plain text stands for the path or the command of an entry that takes one. */
function fieldsFor(entry: ToolEntry, args: unknown): Fields | undefined {
  const fields = argumentsOf(args);
  const text = fields === undefined && entry.plain === true ? plainText(args) : undefined;
  if (text === undefined) return fields;
  const field = entry.paths?.field ?? entry.commands;
  const name = typeof field === 'string' ? field : field?.[0];
  return name === undefined ? undefined : { [name]: text };
}

function readUse(entry: ToolEntry, args: unknown): ToolUse | undefined {
  if (entry.patch !== undefined) {
    const patch = entry.patch === true ? args
      : argumentsOf(args)?.[entry.patch] ?? (entry.plain === true ? plainText(args) : undefined);
    const files = patchFiles(patch);
    return files === undefined ? undefined : { class: entry.class, paths: files, commands: [] };
  }
  const fields = fieldsFor(entry, args);
  if (fields === undefined) return undefined;
  const paths = entry.paths === undefined ? [] : pathsOf(fields, entry.paths);
  const commands = entry.commands === undefined ? [] : commandsOf(fields, entry.commands, entry.words);
  if (paths === undefined || commands === undefined) return undefined;
  // Some tools read `@name` as the file `name`, so the rule tests both.
  const named = paths.flatMap(path => (path.startsWith('@') ? [path, path.slice(1)] : [path]));
  return { class: entry.class, paths: named, commands };
}

// The names of the fields of the tools of Crush have these characters only.
const CRUSH_FIELD = /^[a-z0-9_]+$/u;

/**
 * Crush decodes the arguments with no regard to letter case, so a field in other letters can be the one that the tool
 * reads. Such a call can not be judged by its fields.
 */
const hidesField = (agent: string, args: unknown): boolean =>
  agent === 'crush' && Object.keys(argumentsOf(args) ?? {}).some(name => !CRUSH_FIELD.test(name));

/**
 * The use of one tool call, from the arguments as the agent stored them. A tool that is not in the table of the agent,
 * or whose paths or commands can not be read, has the class `unknown`. So the rule tests each text of its arguments.
 */
export function toolUseOf(agent: string, tool: string, args: unknown): ToolUse {
  const entry = toolTableOf(agent).tools.get(tool);
  if (entry === undefined || hidesField(agent, args)) return UNKNOWN_USE;
  const use = readUse(entry, args);
  if (use === undefined) return UNKNOWN_USE;
  const empty = use.paths.length === 0 && use.commands.length === 0;
  return empty && use.class !== 'other' ? UNKNOWN_USE : use;
}
