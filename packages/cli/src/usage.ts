import { CLI_COMMAND_NAME, ERROR_MESSAGES, EVENT_KINDS, NAMES } from '@internal/contract';

/** The curation subcommands, in the order of docs/curation.md. A test compares them with the curation package. */
const CURATION_SUBS = Object.freeze(['status', 'list', 'show', 'pin', 'unpin', 'retire', 'accept', 'restore', 'promote', 'purge', 'doctor']);

/** The help text. It names only the commands for a person; the hook and the worker commands are for the agents and the archive. */
export const USAGE_LINES: readonly string[] = Object.freeze([
  `Usage: ${CLI_COMMAND_NAME} <command> [arguments]`,
  '',
  'Run a command in the project folder.',
  '',
  'Commands:',
  '  init                      Set up the archive in this project.',
  '        [--curator <name>] [--curator-model <id>] [--add-entry goose]',
  '        [--stand-alone]',
  '  doctor                    Report the state of the install and the capture.',
  '  uninstall [--purge]       Remove the archive hooks.',
  '        --purge also removes the store.',
  '  recall search <term>...   Search the past sessions.',
  '        [--limit N] [--since DATE] [--until DATE] [--kind KIND]...',
  '  recall show <citation>    Show one event of a session.',
  '        [--context N]',
  '  notes [words...]          Search active lessons and old devflow notes.',
  '        --full <id>...      Show full entries by id.',
  '  add                       Store one session of another agent from stdin.',
  '  add --held <session id>   Let one held session in.',
  '  forget <session id>...    Forget 1 to 1,000 sessions.',
  '  forget --match <regex>    List the stored sessions and items that match.',
  '  redact --rerun            Apply the current redaction rules again.',
  '  reindex                   Build a new search index.',
  '  curation <sub>            Run a curation command. <sub> is one of:',
  `        ${CURATION_SUBS.join(', ')}`,
  '        curation list shows the notes and their 4-character codes.',
  '  mcp [--agent <name>]      Start the MCP server. Your agent runs this command.',
  '',
  'Options:',
  '  -h, --help                Print this help.',
  '  --version                 Print the version.',
  '',
  `Run "${CLI_COMMAND_NAME} <command> --help" to see the help of one command.`,
]);

/** The help of one command: the forms of the command, then the text. */
function commandHelp(forms: readonly string[], text: readonly string[]): readonly string[] {
  return Object.freeze([
    ...forms.map((form, i) => `${i === 0 ? 'Usage:' : '      '} ${CLI_COMMAND_NAME} ${form}`),
    '',
    ...text,
    '',
    `Run "${CLI_COMMAND_NAME} --help" to see all commands.`,
  ]);
}

/** The help of each command for a person. The hook and the worker commands have none, so a help flag never changes them. */
const COMMAND_HELP = Object.freeze({
  init: commandHelp(['init [--curator <name>] [--curator-model <id>] [--add-entry goose]', 'init --stand-alone'], [
    `Use the Git common folder for a new ${NAMES.gitStoreDir}/ store.`,
    `Keep an existing archive store in ${NAMES.dataDir}/. Without Git, use ${NAMES.dataDir}/.`,
    'Write hook entries in .claude/settings.local.json.',
    'It writes hooks in the main checkout and leaves Claude Code memory settings unchanged.',
    'In a Git project, use --curator <name> to set the program that writes the lessons. This version can',
    'use claude-code. Omit the flag to keep the present one.',
    'In a Git project, use --curator-model <id> to set the model. Omit the flag to keep it.',
    'In a terminal, use --stand-alone to end managed mode. From then on the archive stores all sessions of',
    'this project, also earlier ones that your agents still keep, and also those from a time when storage was off.',
    'Register the MCP server and install curation.',
    'In a project that is not managed, add the server to other agents that can use it.',
    'Cline and Aider do not get the server or start the archive. Use archive recall search for their sessions.',
    'The archive reads their sessions when Claude Code or another agent starts it in the project.',
    'Goose writes its config.yaml new when it finds our entry. If that can lose a part of the file, there is no entry.',
    'To add it anyway, make a copy of that file first, then use --add-entry goose.',
    'Run it again at any time. A second run changes nothing.',
  ]),
  doctor: commandHelp(['doctor'], ['Report the state of the install and the capture.']),
  uninstall: commandHelp(['uninstall [--purge]'], [
    'Remove the hook entries. Restore memory settings only for an older install. Keep the store.',
    'With no other project on the list of this machine, also remove our entries from other agents.',
    '',
    'Options:',
    '  --purge       Also remove the store. Print its full path first. It does not ask.',
  ]),
  recall: commandHelp([
    'recall search <term>... [--limit N] [--since DATE] [--until DATE] [--kind KIND]...',
    'recall show <citation> [--context N]',
  ], [
    'search finds past events. Every term must occur in the event. Use -- before a term that starts with a dash.',
    'show prints one event of a session. A citation is <session id>#<seq>,',
    'or <first 8 characters of the session id>#<seq> as search prints it.',
    '',
    'Options:',
    '  --limit N     Give at most N results, up to 8 (default 5).',
    '  --since DATE  Give only events from DATE.',
    '  --until DATE  Give only events up to DATE.',
    '  --kind KIND   Give only events of this kind. Repeat it to give more kinds.',
    '  --context N   Also show N events around the event, at most 20.',
    '',
    'DATE is YYYY-MM-DD or a UTC time such as 2026-12-18T10:00:00Z.',
    `KIND is one of: ${EVENT_KINDS.join(', ')}.`,
  ]),
  notes: commandHelp(['notes [words...]', 'notes --full <id> [<id>...]'], [
    'Search active lessons and old devflow notes. Omit words to list all notes.',
    'Use --full to show up to eight entries by id.',
    'This command only reads files.',
  ]),
  add: commandHelp(['add', 'add --held <session id>'], [
    'Store one session of another agent. stdin is UTF-8, with one JSON object for each line.',
    'Line 1 is the session: archive (the number 1), agent, session and folder (a folder of this project).',
    'Each later line has a kind, and can have an id and a time (UTC, ends in Z). The fields of each kind:',
    '  prompt          text, typed (true or false)',
    '  answer          text',
    '  summary         text',
    '  tool_call       tool, call, input',
    '  tool_result     call, text',
    'Send the session from its first line, or give each line an id.',
    'Limits: 16 MiB and 5,000 lines for a send, 256 KiB for a line, 200 characters for a name,',
    'and 200 sessions and 64 MiB for a project in one UTC day.',
    '',
    'Options:',
    '  --held <session id>  Let one held session in. It reads no input. If the session came from add, send it again.',
  ]),
  forget: commandHelp(['forget <session id>...', 'forget --match <regex>'], [
    'Forget 1 to 1,000 sessions. A later capture of a forgotten session writes nothing.',
    'Give the session id, or the id that another agent gave to its session.',
    'With --match, list the stored sessions and items whose text matches the regex. It prints ids only.',
  ]),
  redact: commandHelp(['redact --rerun'], ['Apply the current redaction rules again to every stored string.']),
  reindex: commandHelp(['reindex'], ['Build a new search index from the record. The cursor and every session stay.']),
  curation: commandHelp([
    'curation list [--waiting | --removed] [--json]', 'curation show <item> [--json]', 'curation <sub> [<item>]',
  ], [
    'Run one curation command. <sub> is one of:',
    `  ${CURATION_SUBS.join(', ')}`,
    'List the active notes and the notes that wait. In DevFlow, run devflow archive curation list.',
    'Use --waiting or --removed to list one part. Use --json for the full data.',
    'Use a full item id or its 4-character code for show, pin, unpin, retire, accept, restore and promote.',
    'The code is the last four characters of the id. Purge requires the full id.',
    'Status and doctor take no item.',
  ]),
  mcp: commandHelp(['mcp', 'mcp --agent <name>'], [
    'Start the MCP server on stdin and stdout. Your agent runs this command. init registers it.',
    'With --agent, it is the server for another agent, such as codex or gemini-cli.',
  ]),
} satisfies Record<string, readonly string[]>);

/** The subcommands that may come before a help flag, as in `recall search --help`. */
const SUBCOMMANDS: Readonly<Partial<Record<keyof typeof COMMAND_HELP, readonly string[]>>> = Object.freeze({
  recall: Object.freeze(['search', 'show']),
  curation: CURATION_SUBS,
});

function isHelpFlag(arg: string | undefined): boolean {
  return arg === '--help' || arg === '-h';
}

function isPublicCommand(command: string): command is keyof typeof COMMAND_HELP {
  return Object.hasOwn(COMMAND_HELP, command);
}

/**
 * The help that the arguments ask for, or undefined. The forms are `--help`, `<command> --help` and
 * `<command> <sub> --help`, each with `-h` too. A help flag at any other place stays an argument of the command.
 */
export function helpFor(argv: readonly string[]): readonly string[] | undefined {
  const [command, first, second, ...more] = argv;
  if (command === undefined || more.length > 0) return undefined;
  if (isHelpFlag(command)) return first === undefined ? USAGE_LINES : undefined;
  if (!isPublicCommand(command)) return undefined;
  const asked = second === undefined
    ? isHelpFlag(first)
    : isHelpFlag(second) && first !== undefined && (SUBCOMMANDS[command]?.includes(first) ?? false);
  return asked ? COMMAND_HELP[command] : undefined;
}

/** The Windows exit code for a command. Undefined keeps normal help, version or usage dispatch. */
export function windowsExitCode(platform: NodeJS.Platform, command: string | undefined): 0 | 1 | undefined {
  if (platform !== 'win32' || command === undefined) return undefined;
  if (command === 'hook' || command === NAMES.captureWorkerCommand || command === NAMES.curationWorkerCommand) return 0;
  return isPublicCommand(command) ? 1 : undefined;
}

/** The refusal of an unknown command. It never repeats the argument, like every other refusal of the CLI. */
export const UNKNOWN_COMMAND_LINES: readonly string[] = Object.freeze([
  `BAD_INPUT: ${ERROR_MESSAGES.BAD_INPUT}`,
  `Run "${CLI_COMMAND_NAME} --help" to see the commands.`,
]);
