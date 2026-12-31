// The setup and its test both import this list. It has no side effects and loads no application code,
// so the values are literals. The test compares them with the contract names.
export const INHERITED_ENV_PREFIXES: readonly string[] = ['CLAUDE_', 'GIT_'];
export const INHERITED_ENV_NAMES: readonly string[] = [
  'XDG_CONFIG_HOME', 'ARCHIVE_INTERNAL', 'ARCHIVE_PROJECT_ROOT', 'ARCHIVE_START_REASON',
];

// The folder in the test home whose `claude` fails at once and comes first on PATH.
export const BLOCKED_CLAUDE_FOLDER = '.blocked-claude';

// The folder of the programs of the other agents, next on PATH. It is a second folder, because a test that needs no
// `claude` drops each folder that holds one.
export const BLOCKED_AGENTS_FOLDER = '.blocked-agents';

// The program of each agent of the table.
export const AGENT_PROGRAMS: Readonly<Record<string, string>> = {
  'claude-code': 'claude', codex: 'codex', opencode: 'opencode', goose: 'goose', pi: 'pi', 'kimi-code': 'kimi',
  'qwen-code': 'qwen', 'gemini-cli': 'gemini', crush: 'crush', cline: 'cline', aider: 'aider', 'copilot-cli': 'copilot',
};

// The variables that the table or an entry names for an agent, also an agent that is not active. Those of Claude Code
// start with a prefix above.
export const AGENT_VARIABLES: readonly string[] = [
  'CODEX_HOME', 'OPENCODE_DB', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME',
  'XDG_DATA_HOME', 'GOOSE_PATH_ROOT', 'PI_CODING_AGENT_SESSION_DIR', 'PI_CODING_AGENT_DIR', 'KIMI_CODE_HOME',
  'QWEN_RUNTIME_DIR', 'QWEN_HOME', 'GEMINI_CLI_HOME', 'CRUSH_GLOBAL_CONFIG', 'CRUSH_GLOBAL_DATA',
  'CLINE_SESSION_DATA_DIR', 'CLINE_DATA_DIR', 'CLINE_DIR', 'COPILOT_HOME',
];

export function isInheritedOverride(key: string): boolean {
  return INHERITED_ENV_NAMES.includes(key) || AGENT_VARIABLES.includes(key) ||
    INHERITED_ENV_PREFIXES.some(prefix => key.startsWith(prefix));
}
