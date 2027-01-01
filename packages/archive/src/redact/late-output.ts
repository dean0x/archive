import { parseJson } from '@internal/contract';
import { jsonText } from '../json-text.js';
import { normalPath, withoutJsonEscapes } from './secret-glob.js';

/**
 * Rule 7 for a command that goes on in the background. Its first result names a task, and its output comes back later:
 * by a tool that takes the task id, by the output file of the task, or in a notice. This module binds that later text
 * to the command by the task id. The output of a task that is not known is dropped, because its command can not be judged.
 *
 * Codex has the same case: the first result of `exec_command` names the session of a command that still runs, and
 * `write_stdin` takes that session id and brings back the later output. Its other tools that bring later output name
 * no command, so their output is always dropped. So is the output of a script that can bring back earlier output.
 */

/** The tasks that a source file keeps between captures. The output of an older task is then dropped as not known. */
export const MAX_TASKS = 500;

// The tasks share `open_tool_pairs` with the open tool uses. This prefix sets them apart.
const TASK_PREFIX = 'task:';
const OUTPUT_TOOLS: ReadonlySet<string> = new Set(['BashOutput', 'TaskOutput', 'AgentOutputTool']);
const ID_FIELD = /"(?:bash_id|shell_id|task_id|agent_?id)":"([^"\\]*)"/giu;
// The messages in which Claude Code names a new task. Any text can quote one, so only the start and the end of a result count.
const TASK_MESSAGE = /^\s*(?:Command [^\n]{0,200}?\bID: |Monitor started \(task |Async agent [\s\S]{0,600}?\bagentId: )([\w-]+)/u;
const FOLDER_NOTE = 'Session cwd ';
const MESSAGE_CHARS = 2_000;
const NOTICE_ID = /<task-id>([^<]*)<\/task-id>/gu;
const OUTPUT_SUFFIX = '.output';
// The ids that Claude Code makes for a command, a monitor, a workflow and an agent.
const GENERATED_ID = /^(?:[abmw][a-z0-9]{8}|a[a-z0-9]{16})$/u;
// The folder of Claude Code for temporary files. It holds the folder with the output files.
const TEMP_FOLDER = /^claude(?:-\d+)?$/u;
const TASKS_FOLDER = 'tasks';
// `$`, `{` and `*` stay in the word, so that a name that the shell completes is not a known task.
const WORD_SEPARATORS = /[\s;&|<>()`"'=\\]+/u;
const COMPLETED_NAME = /[^\w-]/u;
// The tool of Codex that brings back the later output of a command, and the forms of the session id.
const SESSION_OUTPUT_TOOL = 'write_stdin';
// The plain name of a tool after the list of the tools, as `.name` or `["name"]`, but not the subagent tool of OpenCode
// 1.x. In the JSON form of a script a quote can have a backslash.
const PLAIN_TOOL = String.raw`\s*(?:\??\.\s*(?!task\b)[A-Za-z_]|(?:\?\.\s*)?\[\s*(\\?["'])(?!task\b)[\w-]+\1\s*\])`;
// The same for Goose: the plain name of a tool, or a call of `call` with the whole name as one text.
const GOOSE_TOOL = String.raw`\s*\??\.\s*(?:(?!call(?![\w$]))[A-Za-z_$]|call\s*\(\s*(\\?["'\x60])[\w-]+\1\s*[,)])`;
// The tool of an agent that runs a script, and the texts of a script that can bring back output which no argument binds to
// the call that made it.
const SCRIPTS: ReadonlyMap<string, { readonly tool: RegExp; readonly earlier: RegExp }> = new Map([
  // A script that takes a stored value, or that calls the tool above.
  ['codex', { tool: /(?:^|\.)exec$/u, earlier: /\bload\s*\(|write_stdin/u }],
  // A script that names a subagent or the tools for other sessions, or that uses the list of the tools in another way
  // than with the plain name of a tool. A word in a path does not count.
  ['opencode', {
    tool: /^execute$/u,
    earlier: new RegExp(String.raw`(?<![\w/-])(?:(?:sub)?agent|opencode|tools(?!${PLAIN_TOOL}))(?![\w/-])`, 'u'),
  }],
  // A script that names a tool for a subagent or for other sessions, in any case, or that uses the list of the tools in
  // another way.
  ['goose', {
    tool: /(?:^|__)execute(?:_javascript|_typescript|_code)?$/u,
    earlier: new RegExp(
      String.raw`chat_?recall|manage_?schedule|delegate|(?<![\w/-])tools(?![\w/-])(?!${GOOSE_TOOL})`, 'iu'),
  }],
]);
// The tools of an agent that bring the output of a command, a script or a subagent, which no argument binds to the call
// that started it.
const UNBOUND_OUTPUT_TOOLS: ReadonlyMap<string, RegExp> = new Map([
  ['codex', /(?:^|\.)(?:wait|wait_agent|close_agent|resume_agent)$/u],
  ['gemini-cli', /^read_background_output$/u],
  ['kimi-code', /^TaskOutput$/u],
  // A helper or a team of Cline, whose answer comes in the result, and the tools of our server.
  ['cline', /^(?:spawn_agent|ux_verifier|archive__(?:search|show))$|^(?:subagent|team)_/u],
  // A subagent of Goose, whose answer comes in the result or in a later message, and the tools that give the text of
  // other sessions.
  ['goose', /(?:^|__)(?:delegate|chatrecall|manage_schedule)$/u],
  // A subagent of OpenCode, `task` in 1.x. Its answer comes in the result or, from the background, in a later message.
  // The others give the text of another session or of an MCP server, which no argument names.
  ['opencode', /^(?:task|subagent|opencode_session_(?:read|search)|opencode_artifact_read|opencode_read_mcp_resource)$/u],
  // A subagent of Crush, a job that goes on, a terminal that stays open, and the tools that give the text of sessions or
  // of the log, also those of our server.
  ['crush', /^(?:agent(?:_dispatch|_send|_status|_stop)?|agentic_fetch|job_(?:output|kill|list)|terminal|recall|crush_info|mcp_{1,2}archive_{1,2}\w+)$/u],
]);
// The session files of an agent hold what its reader leaves out. So the result of a call of any agent that names one is
// dropped, and the call stays. A name that a normal project can have is not here: each one has the folder of its program
// or the variable that names it. Each pattern tests one word in the form of `normalPath`. The part before a glob mark
// holds no such mark, so a word with many of them has one way to match.
const AIDER_SESSION_FILES: readonly RegExp[] = [
  /(?:^|\/)\.aider\.(?:chat\.history\.md|input\.history|llm\.history)(?!\.?[\w-])/u,
  /(?:^|\/)\.aider[^/*?[{]*[*?[{]/u,
  /\$\{?aider_(?:chat|input|llm)_history_file(?!\w)/u,
];
const CRUSH_SESSION_FILES: readonly RegExp[] = [
  // The data folder of a project: the database, the copies of old messages, the log and the files of long outputs.
  /(?:^|\/)\.crush(?:\/|$)/u,
  // The database and the copies in a data folder with another name.
  /(?:^|\/)crush\.db(?:-wal|-shm)?(?!\.?[\w-])/u,
  // The global data folder, and the variables that name a data folder.
  /(?:^|\/)share\/crush(?:\/|$)/u,
  /\$\{?crush_(?:data_dir|global_data)(?!\w)/u,
];
const CLINE_SESSION_FILES: readonly RegExp[] = [
  // The folder of Cline, its data folder, a glob in them, and the sessions, databases and old tasks below.
  /(?:^|\/)\.cline(?:\/data)?(?:$|\/[^/]*[*?[{])/u,
  /(?:^|\/)\.cline\/data\/(?:sessions|db|tasks)(?:\/|$)/u,
  // The variables that name a folder of Cline.
  /\$\{?cline_(?:dir|data_dir|session_data_dir|db_data_dir)(?!\w)/u,
];
// The variable that names the database of OpenCode.
const OPENCODE_DB_VARIABLE = /\$\{?opencode_db(?!\w)/u;
// The other agents: the folder or the database of the sessions, and a glob in the place of its name.
const OTHER_SESSION_FILES: readonly RegExp[] = [
  // Codex, Pi and Kimi Code.
  /(?:^|\/)(?:\.codex|\$\{?codex_home\}?)\/(?:(?:archived_)?sessions(?:\/|$)|[^/*?[{]*[*?[{])/u,
  /(?:^|\/)(?:\.pi\/agent|\$\{?pi_coding_agent_dir\}?)\/(?:sessions(?:\/|$)|[^/*?[{]*[*?[{])/u,
  /\$\{?pi_coding_agent_session_dir(?!\w)/u,
  /(?:^|\/)(?:\.kimi-code|\$\{?kimi_code_home\}?)\/(?:sessions(?:\/|$)|[^/*?[{]*[*?[{])/u,
  // Qwen Code and Gemini CLI, which keep the sessions in a folder for each project.
  /(?:^|\/)(?:\.qwen|\$\{?qwen_(?:home|runtime_dir)\}?)\/projects\/[^/]+\/(?:(?:chats|subagents)(?:\/|$)|[^/*?[{]*[*?[{])/u,
  /(?:^|\/)\.gemini\/tmp\/[^/]+\/(?:chats(?:\/|$)|[^/*?[{]*[*?[{])/u,
  // Goose.
  /(?:^|\/)(?:share\/goose|\$\{?xdg_data_home\}?\/goose|\$\{?goose_path_root\}?\/data)\/(?:sessions(?:\/|$)|[^/*?[{]*[*?[{])/u,
  /(?:^|\/)goose\/sessions\/(?:sessions\.db(?:-wal|-shm)?(?!\.?[\w-])|[^/*?[{]*[*?[{])/u,
  // OpenCode.
  /(?:^|\/)(?:share\/opencode|\$\{?xdg_data_home\}?\/opencode)\/(?:(?:storage|tool-output)(?:\/|$)|[^/*?[{]*[*?[{])/u,
  /(?:^|\/)opencode\/opencode[^/]*\.db(?:-wal|-shm)?(?!\.?[\w-])/u,
  OPENCODE_DB_VARIABLE,
  // Claude Code: the record of a session, the folder of its subagents, and a glob that can name one of them. The folder
  // of a project and its notes in `memory` stay.
  /(?:^|\/)(?:\.claude|\$\{?claude_config_dir\}?)\/projects\/[^/]+\/(?:[^/]*\.jsonl(?!\.?[\w-])|[^/]*\*\*|[^/]*[*?\]}](?:(?:(?:(?:(?:\.?j)?s)?o)?n)?l)?$|(?!memory(?:\/|$))[^/]+\/(?:subagents(?:\/|$)|[^/.*?[{]*[*?[{][^/.]*(?:\/|$)))/u,
];
const SESSION_FILES: readonly RegExp[] =
  [...AIDER_SESSION_FILES, ...CRUSH_SESSION_FILES, ...CLINE_SESSION_FILES, ...OTHER_SESSION_FILES];
/** A word with none of these names no file of the lists above, so it is not parsed. */
export const SESSION_PROGRAMS = /aider|crush|cline|claude|codex|kimi|qwen|gemini|goose|opencode|\.pi(?![\w-])|pi_coding/iu;
// The quotes around a variable that stands before the rest of a path, as in `"$CODEX_HOME"/sessions`.
const QUOTED_VARIABLE = /(["'])(\$\{?\w{1,64}\}?)\1(?=[\\/])/gu;
// Not the backslash, which separates the parts of a Windows path.
const PLACE_SEPARATORS = /[\s;&|<>()`"'=:]+/u;
// The files and folders in which an agent saves the output of a tool or of a command, also the session files that a
// program tells its model to read, which hold each output. No argument binds such a file to the call that made the
// output, so a call that names one is dropped. Each pattern tests one word of the input in the form of `normalPath`. A
// glob counts too. The part before a glob mark holds no such mark, so a word with many of them has one way to match.
const SAVED_OUTPUT: ReadonlyMap<string, readonly RegExp[]> = new Map([
  ['pi', [
    // `<temporary folder>/pi-<kind>-<16 hex>.<extension>`
    /(?:^|\/)pi-(?:bash|powershell|mcp|codemode)-[0-9a-f]{16}\./u,
    /(?:^|\/)pi-(?:(?:bash|powershell|mcp|codemode)[^/]*)?[*?[{]/u,
  ]],
  ['kimi-code', [
    // The whole result of a tool: `tool-results/<tool>-<call id>-<uuid>.txt`.
    /(?:^|\/)tool-results\/[^/]*-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.txt(?!\.?[\w-])/u,
    // The output of a task: `tasks/<task id>/output.log`.
    /(?:^|\/)tasks\/(?:[a-z0-9-]*-[0-9a-z]{8}|[^/*?[{]*[*?[{][^/]*)\/output\.log(?!\.?[\w-])/u,
    // Both folders, in the folder of a session or of one of its agents.
    /(?:^|\/)sessions\/(?:wd_[^/]*|[^/*?[{]*[*?[{][^/]*)\/[^/]+(?:\/agents\/[^/]+)?\/(?:tasks|tool-results)(?:\/|$)/u,
    // The output of a task in an environment that is not this machine: `<temporary folder>/kimi-code/task-output`.
    /(?:^|\/)kimi-code\/task-output(?:\/|$)/u,
    // The record of an agent, `<session>/agents/<agent>/wire.jsonl`, and the folders that hold it.
    /(?:^|\/)wire\.jsonl(?!\.?[\w-])/u,
    /(?:^|\/)agents\/[^/]+\/[^/*?[{]*[*?[{][^/]*\.jsonl(?!\.?[\w-])/u,
    /(?:^|\/)sessions\/wd_[^/]*(?:\/[^/]+(?:\/agents(?:\/[^/]+)?)?)?$/u,
    /(?:^|\/)\.kimi-code\/sessions(?:\/[^/*?[{]*[*?[{][^/]*)*$/u,
  ]],
  ['qwen-code', [
    // `shell-<id>.output` of a background command, `<tool>_<12 hex>.output` of a long output.
    /(?:^|\/)(?:shell-bg_[0-9a-f]{8}|[^/]*_[0-9a-f]{12}|[^/*?[{]*[*?[{][^/]*)\.output(?!\.?[\w-])/u,
    /(?:^|\/)shell-bg_[^/*?[{]*[*?[{]/u,
    // The temporary folder of a project, which is named by a hash: the folder itself, its folders of output and a glob.
    /(?:^|\/)tmp\/[0-9a-f]{64}(?:$|\/(?:(?:tool-results|background-shells)(?:\/|$)|[^/*?[{]*[*?[{]))/u,
    // The records of a session, `projects/<project>/chats/<id>.jsonl` and `.../subagents/`, and the folders above them.
    /(?:^|\/)\.qwen\/projects(?:\/[^/]+(?:\/(?:chats|subagents|[^/*?[{]*[*?[{][^/]*)(?:\/.*)?)?)?$/u,
    /(?:^|\/)projects\/(?:-|[a-z]--)[^/]*\/(?:chats|subagents)(?:\/|$)/u,
    /(?:^|\/)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.jsonl(?!\.?[\w-])/u,
  ]],
  ['goose', [
    // `<temporary folder>/goose_mcp_response_<6 characters>.txt`: a text of a tool over the limit of Goose.
    /(?:^|\/)goose_(?:mcp_response_|[^/*?[{]*[*?[{])/u,
    // `<temporary folder>/.tmp<6 characters>/output-<number>`: the whole output of a long command.
    /(?:^|\/)\.tmp(?:[0-9a-z]{6}|[^/*?[{]*[*?[{][^/]*)\/(?:output-|[^/*?[{]*[*?[{])/u,
    /(?:^|\/)\.tmp[0-9a-z]{6}$/u,
    // The folder of the database, which holds each output, and of the old session files.
    /(?:^|\/)goose\/sessions(?:\/|$)/u,
    // The database itself in any folder, and a glob for it in a folder of sessions.
    /(?:^|\/)sessions\.db(?:-wal|-shm)?(?!\.?[\w-])/u,
    /(?:^|\/)sessions\/(?=[^/]*[*?[{])(?:[^/]*[*?\]}]|[^/]*(?:db|wal|shm))$/u,
    // The data folder itself, a glob in it, and a path below the variable that names its root.
    /(?:^|\/)share\/goose(?:\/[^/*?[{]*[*?[{].*)?$/u,
    /\$\{?goose_path_root(?!\w)/u,
  ]],
  ['opencode', [
    // The data folder: `tool-output/tool_<id>` holds the whole text of a long output, and `storage/` the old session files.
    /(?:^|\/)opencode\/(?:tool-output|storage)(?:\/|$)/u,
    /(?:^|\/)tool-output\/(?:tool_|[^/*?[{]*[*?[{])/u,
    /(?:^|\/)tool_[0-9a-f]{12}[0-9a-z]{14}(?!\.?[\w-])/u,
    // 2.x: `tool-output/<project id>/sh_<id>.out` holds the whole output of a command.
    /(?:^|\/)tool-output\/[^/]+\/(?:sh_|[^/*?[{]*[*?[{])/u,
    /(?:^|\/)sh_[0-9a-f]{12}[0-9a-z]*\.out(?!\.?[\w-])/u,
    // The same in an environment that is not this machine: `<temporary folder>/opencode-shell` or the cache folder.
    /(?:^|\/)opencode-shell(?:-[^/]*)?\/(?:sh_|[^/*?[{]*[*?[{])/u,
    /(?:^|\/)(?:tmp|temp|t)\/opencode-shell(?:$|[-/*?[{])/u,
    /(?:^|\/)\.cache\/opencode\/shell(?:\/|$)/u,
    // The store of the data that a message is too small for: `blobs/<SHA-256>`.
    /(?:^|\/)opencode\/blobs(?:\/|$)/u,
    /(?:^|\/)blobs\/[0-9a-f]{64}(?!\.?[\w-])/u,
    // The database holds each output, and so does its log.
    /(?:^|\/)opencode(?:-[\w.-]+)?\.db(?:-wal)?(?!\.?[\w-])/u,
    /(?:^|\/)opencode[^/*?[{]*[*?[{][^/]*\.db/u,
    // The data folder itself, and a glob in it.
    /(?:^|\/)share\/opencode(?:\/[^/*?[{]*[*?[{].*)?$/u,
    OPENCODE_DB_VARIABLE,
  ]],
  ['crush', [
    ...CRUSH_SESSION_FILES,
    /(?:^|\/)crush(?:\.[a-z-]{0,8})?[*?[{][^/]*$/u,
    // A long output that Crush saved, `output-<digits>.log`: in `shell-output/` of the data folder, or else in the
    // temporary folder.
    /(?:^|\/)shell-output(?:\/(?:output-|[^/*?[{]*[*?[{])|$)/u,
    /(?:^|\/)output-(?:\d{1,10}\.log(?!\.?[\w-])|\d{0,10}[*?[{])/u,
    /(?:^|\/)compaction\/[^/]+\/[^/]*\.txt(?!\.?[\w-])/u,
    /(?:^|\/)crush\.log(?!\.?[\w-])/u,
  ]],
  ['cline', [
    ...CLINE_SESSION_FILES,
    // `<temporary folder>/cline-command-<random>/`: the log of a command in the background, and the file beside it.
    /(?:^|\/)cline-(?:command-|[^/*?[{]*[*?[{])/u,
    // The session files in any folder, also with a glob at their end.
    /\.(?:messages|compaction)\.(?:json(?!\.?[\w-])|[^/*?[{]{0,32}[*?[{])/u,
    // The databases in any folder, and the list of sessions that stands for one of them.
    /(?:^|\/)(?:sessions|session-search)\.db(?:-wal|-shm)?(?!\.?[\w-])/u,
    /(?:^|\/)sessions\.index\.json(?!\.?[\w-])/u,
  ]],
  ['gemini-cli', [
    // `.gemini/tmp/<project>/tool-outputs/session-<id>/<tool>_<call id>.txt`
    /(?:^|\/)\.gemini\/tmp\/[^/]+\/tool-outputs(?:\/|$)/u,
    /(?:^|\/)tool-outputs\/session-(?:[0-9a-f]{8}-[0-9a-f]{4}-|[^/*?[{]*[*?[{])/u,
    // `.gemini/tmp/background-processes/background-<process id>.log`
    /(?:^|\/)\.gemini\/tmp\/background-processes(?:\/|$)/u,
    /(?:^|\/)background-processes\/background-(?:\d+|[^/*?[{]*[*?[{][^/]*)\.log(?!\.?[\w-])/u,
    // The records of a session, `.gemini/tmp/<project>/chats/session-<time>-<id>.jsonl`, and the folders above them.
    /(?:^|\/)\.gemini\/tmp(?:\/[^/]+(?:\/(?:chats|[^/*?[{]*[*?[{][^/]*)(?:\/.*)?)?)?$/u,
    /(?:^|\/)session-\d{4}-\d{2}-\d{2}t\d{2}-\d{2}-[0-9a-z-]*\.jsonl?(?!\.?[\w-])/u,
  ]],
]);
/**
 * The own program of an agent and, later in the same command, a word with which it prints sessions. A path can stand
 * before the program, but the program is not a folder of a path. `;`, `&`, `|` and a line end stop the command, and at
 * most 200 characters stand between, so the time is linear.
 */
const printCommand = (program: string, words: string): RegExp => new RegExp(
  String.raw`(?<![\w.-])${program}(?:\.exe)?(?![\w./-]|\\[\w.-])[^;&|\n\r]{0,200}?(?<![\w./\\-])(?:${words})(?![\w./-])`,
  'iu');
const PRINTS_SESSIONS: ReadonlyMap<string, RegExp> = new Map([
  ['opencode', printCommand(String.raw`opencode(?:-ai)?(?:@[\w.-]+)?`, 'export|db|session')],
  ['goose', printCommand('goose', 'sessions?|schedule|chatrecall')],
  ['crush', printCommand('crush', 'sessions?|stats|projects|logs')],
  ['cline', printCommand(String.raw`cline(?:@[\w.-]+)?`, 'history')],
]);
// The escapes of a JSON text that change where a word or a command ends.
const ESCAPES: ReadonlyMap<string, string> = new Map([['n', '\n'], ['r', '\r'], ['t', ' '], ['"', '"'], ['\\', '\\']]);
// The entry of the tasks that says that a script of this session lost its result. No program gives this id.
const DROPPED_SCRIPT = '*script';
const SESSION_ID = /^\d{1,19}$/u;
const RUNNING_SESSION = /^Process running with session ID (\d{1,19})$/mu;
const OUTPUT_MARK = '\nOutput:\n';

/** True if a word of a text that names a place is a session file of an agent. */
export function namesSessionFile(text: string): boolean {
  return SESSION_PROGRAMS.test(text) && text.replace(QUOTED_VARIABLE, '$2').split(PLACE_SEPARATORS).some(word => {
    if (!SESSION_PROGRAMS.test(word)) return false;
    const path = normalPath(word);
    return SESSION_FILES.some(pattern => pattern.test(path));
  });
}

export interface LateOutput {
  /** Take the task that a tool result starts. `taskId` is the id that the entry holds apart from the text. */
  learn(text: string, taskId: string | undefined, hit: boolean): void;
  /** True if a tool use can bring back output that must be dropped. `input` is its input as JSON. */
  isDropped(name: string, input: string | undefined): boolean;
  /** True if a notice of a task must be dropped. */
  isDroppedNotice(text: string): boolean;
  /** The entries for `open_tool_pairs`: each hit first, then the newest other tasks. */
  snapshot(): Readonly<Record<string, boolean>>;
}

/** The id of the task that a result starts. The message can stand after the first output of the command. */
function startedTask(text: string): string | undefined {
  const lines = text.slice(-MESSAGE_CHARS).split('\n').filter(line => line.trim() !== '');
  if (lines.at(-1)?.startsWith(FOLDER_NOTE) === true) lines.pop();
  return (TASK_MESSAGE.exec(text) ?? TASK_MESSAGE.exec(lines.at(-1) ?? ''))?.[1];
}

export const isTaskKey = (key: string): boolean => key.startsWith(TASK_PREFIX);

/** The tasks of `open_tool_pairs`, by id in lower case. The value is true if the output of the task must be dropped. */
function taskVerdicts(stored: Readonly<Record<string, boolean>>) {
  const tasks = new Map(Object.entries(stored).filter(([key]) => isTaskKey(key))
    .map(([key, hit]): [string, boolean] => [key.slice(TASK_PREFIX.length), hit]));
  return {
    isClean: (id: string): boolean => tasks.get(id.toLowerCase()) === false,
    isHit: (id: string): boolean => tasks.get(id.toLowerCase()) === true,
    /** A hit stays, also when the id is used again. */
    add(id: string, hit: boolean): void {
      const key = id.toLowerCase();
      tasks.set(key, hit || tasks.get(key) === true);
    },
    /** The entries for `open_tool_pairs`: each hit first, then the newest other tasks. */
    snapshot(): Readonly<Record<string, boolean>> {
      const all = [...tasks];
      const hits = all.filter(([, hit]) => hit).slice(-MAX_TASKS);
      const room = MAX_TASKS - hits.length;
      const others = all.filter(([, hit]) => !hit);
      const kept = [...hits, ...others.slice(Math.max(0, others.length - room))];
      return Object.fromEntries(kept.map(([id, hit]) => [`${TASK_PREFIX}${id}`, hit]));
    },
  };
}

/** `stored` is the `open_tool_pairs` of the last capture. */
export function createLateOutput(stored: Readonly<Record<string, boolean>>): LateOutput {
  const { isClean, isHit, add, snapshot } = taskVerdicts(stored);

  /** The word, in lower case, names the output file of a task that is a hit or is not known, or the folder of these files. */
  function namesOutput(word: string): boolean {
    if (!word.includes(OUTPUT_SUFFIX) && !word.includes(TASKS_FOLDER)) return false;
    const parts = normalPath(word).split('/');
    const name = parts.at(-1) ?? '';
    const inTasks = parts.at(-2) === TASKS_FOLDER;
    const inTemp = parts.some(part => TEMP_FOLDER.test(part));
    // A call can read every file of the folder.
    if (inTemp && name === TASKS_FOLDER) return true;
    if (!name.endsWith(OUTPUT_SUFFIX)) return inTemp && inTasks && COMPLETED_NAME.test(name);
    const id = name.slice(0, -OUTPUT_SUFFIX.length);
    if (inTasks && (inTemp || COMPLETED_NAME.test(id))) return !isClean(id);
    return GENERATED_ID.test(id) && (inTasks || /\d/u.test(id)) && !isClean(id);
  }

  return {
    learn(text, taskId, hit) {
      const id = taskId ?? startedTask(text);
      if (id !== undefined) add(id, hit);
    },
    isDropped(name, input) {
      if (input === undefined) return true;
      if (OUTPUT_TOOLS.has(name)) {
        const ids = Array.from(input.matchAll(ID_FIELD), ([, id = '']) => id);
        if (ids.length === 0 || !ids.every(isClean)) return true;
      }
      const text = withoutJsonEscapes(input).toLowerCase();
      return text.split(/[^\w-]+/u).some(isHit) || text.split(WORD_SEPARATORS).some(namesOutput);
    },
    isDroppedNotice(text) {
      if (!text.includes('<task-notification>')) return false;
      const ids = Array.from(text.matchAll(NOTICE_ID), ([, id = '']) => id.trim().toLowerCase());
      return ids.some(isHit) || (text.includes('<event>') && !(ids.length > 0 && ids.every(isClean)));
    },
    snapshot,
  };
}

export interface RunningSessions {
  /**
   * True if the output of this call must be dropped. `hit` is the verdict of the rule on its own arguments. An input
   * that can not be written counts as a hit.
   */
  drops(tool: string, input: unknown, hit: boolean): boolean;
  /** Bind the session that the header of a result names to the verdict of the call of that result. */
  learn(text: string, hit: boolean): void;
  /** The entries for `open_tool_pairs`: each hit first, then the newest other sessions. */
  snapshot(): Readonly<Record<string, boolean>>;
}

/** The session id in the arguments of `write_stdin`, or undefined if they hold none that can be read. */
function sessionOf(input: unknown): string | undefined {
  const decoded = typeof input === 'string' ? parseJson(input) : undefined;
  const args: unknown = decoded === undefined ? input : decoded.ok ? decoded.value : undefined;
  const id: unknown = args !== null && typeof args === 'object' ? (args as Record<string, unknown>)['session_id'] : undefined;
  const text = typeof id === 'number' || typeof id === 'string' ? String(id) : '';
  return SESSION_ID.test(text) ? text : undefined;
}

/**
 * An input as one text: a text as it is, else its JSON, which holds each text of it at any depth. Undefined for an input
 * that nests too deep to be written.
 */
const writtenInput = (input: unknown): string | undefined =>
  (typeof input === 'string' ? input : input === undefined ? '' : jsonText(input));

/** True if a text of a written input names a file or a folder in which the agent saves output. */
function namesSavedOutput(saved: readonly RegExp[], written: string): boolean {
  return withoutJsonEscapes(written).split(WORD_SEPARATORS).some(word => {
    const path = normalPath(word);
    return saved.some(pattern => pattern.test(path));
  });
}

/** True if a written input holds a command of the pattern. A backslash at a line end joins lines. */
function namesPrintingCommand(pattern: RegExp | undefined, written: string): boolean {
  if (pattern === undefined) return false;
  const commands = written.replaceAll(/\\([nrt"\\])/gu, (_, escaped: string) => ESCAPES.get(escaped) ?? ' ');
  return pattern.test(commands.replaceAll(/\\\r?\n/gu, ' '));
}

/**
 * The running sessions of a session of another agent. `stored` is its `open_tool_pairs`. Only Codex names the session
 * that a tool brings back output of, so only for it are sessions kept. For each agent, the output of a tool that no
 * argument binds to a command is dropped, and so is the result of a call that names a file of saved output. A script of
 * Goose or OpenCode can keep a value, so after one whose result is dropped, the result of each later one is dropped too.
 */
export function createRunningSessions(agent: string, stored: Readonly<Record<string, boolean>>): RunningSessions {
  const tasks = taskVerdicts(stored);
  const applies = agent === 'codex';
  const unbound = UNBOUND_OUTPUT_TOOLS.get(agent);
  const script = SCRIPTS.get(agent);
  const saved = SAVED_OUTPUT.get(agent) ?? [];
  const prints = PRINTS_SESSIONS.get(agent);
  return {
    drops(tool, input, judged) {
      // An input that can not be written can name any file and any command, so it is a hit.
      const written = writtenInput(input);
      const hit = judged || written === undefined;
      const text = written ?? '';
      const unseen = unbound?.test(tool) === true || namesSavedOutput(saved, text) || namesPrintingCommand(prints, text);
      if (script?.tool.test(tool) === true) {
        const dropped = hit || unseen || tasks.isHit(DROPPED_SCRIPT) || script.earlier.test(withoutJsonEscapes(text));
        if (dropped && !applies) tasks.add(DROPPED_SCRIPT, true);
        return dropped;
      }
      if (unseen) return true;
      if (!applies || tool !== SESSION_OUTPUT_TOOL) return hit;
      const id = sessionOf(input);
      if (id === undefined) return true;
      // A command that was typed into the session marks all later output of that session.
      if (hit) tasks.add(id, true);
      return !tasks.isClean(id);
    },
    learn(text, hit) {
      // Only the header counts: the output of a command can print the same line.
      const end = text.indexOf(OUTPUT_MARK);
      const id = !applies || end < 0 ? undefined : RUNNING_SESSION.exec(text.slice(0, end))?.[1];
      if (id !== undefined) tasks.add(id, hit);
    },
    snapshot: tasks.snapshot,
  };
}
