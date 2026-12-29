// The setup and its test both import this list. It has no side effects and loads no application code,
// so the values are literals. The test compares them with the contract names.
export const INHERITED_ENV_PREFIXES: readonly string[] = ['CLAUDE_', 'GIT_'];
export const INHERITED_ENV_NAMES: readonly string[] = [
  'XDG_CONFIG_HOME', 'ARCHIVE_INTERNAL', 'ARCHIVE_PROJECT_ROOT', 'ARCHIVE_START_REASON',
];

// The folder in the test home whose `claude` fails at once and comes first on PATH.
export const BLOCKED_CLAUDE_FOLDER = '.blocked-claude';

export function isInheritedOverride(key: string): boolean {
  return INHERITED_ENV_NAMES.includes(key) || INHERITED_ENV_PREFIXES.some(prefix => key.startsWith(prefix));
}
