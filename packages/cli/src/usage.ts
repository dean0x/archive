import { CLI_COMMAND_NAME, ERROR_MESSAGES, NAMES } from '@internal/contract';

/** The help text. It names only the commands for a person; the hook and the worker commands are for Claude Code and the archive. */
export const USAGE_LINES: readonly string[] = Object.freeze([
  `Usage: ${CLI_COMMAND_NAME} <command> [arguments]`,
  '',
  'Run a command in the project folder.',
  '',
  'Commands:',
  '  init                      Set up the archive in this project.',
  '  doctor                    Report the state of the install and the capture.',
  '  uninstall [--purge]       Remove the hooks and restore the old settings.',
  `        --purge also removes ${NAMES.dataDir}/.`,
  '  recall search <term>...   Search the past sessions.',
  '        [--limit N] [--since DATE] [--until DATE] [--kind KIND]...',
  '  recall show <citation>    Show one event of a session.',
  '        [--context N]',
  '  forget <session id>...    Forget 1 to 1,000 sessions.',
  '  forget --match <regex>    List the stored sessions and items that match.',
  '  redact --rerun            Apply the current redaction rules again.',
  '  reindex                   Build a new search index.',
  '  curation <sub>            Run a curation command. <sub> is one of:',
  '        status, show, pin, unpin, retire, accept, restore, promote, purge, doctor',
  '  mcp                       Start the MCP server. Claude Code runs this command.',
  '',
  'Options:',
  '  -h, --help                Print this help.',
  '  --version                 Print the version.',
]);

/** The refusal of an unknown command. It never repeats the argument, like every other refusal of the CLI. */
export const UNKNOWN_COMMAND_LINES: readonly string[] = Object.freeze([
  `BAD_INPUT: ${ERROR_MESSAGES.BAD_INPUT}`,
  `Run "${CLI_COMMAND_NAME} --help" to see the commands.`,
]);
