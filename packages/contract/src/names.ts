import { err, ok } from './result.js';
import type { Result } from './result.js';

// The published npm package and its command.
export const PUBLISHED_PACKAGE_NAME = '@dean0x/archive';
// The curation library, published as its own package. The CLI bundle holds its own copy and never loads this one.
export const CURATION_PACKAGE_NAME = '@dean0x/curation';
export const CLI_COMMAND_NAME = 'archive';
// The first field of the session line of `archive add`. It is part of a frozen form, so it does not follow the command name.
export const ADD_FORM_FIELD = 'archive';

export const NAMES = Object.freeze({
  dataDir: '.archive',
  gitStoreDir: 'archive-store',
  // `init` builds the data folder under this prefix and renames it. A crash can leave one behind.
  dataTempPrefix: '.archive-tmp-',
  ignoreFile: '.gitignore',
  project: 'project.json',
  archiveDir: 'archive',
  curationDir: 'curation',
  config: 'config.json',
  install: 'install.json',
  state: 'state.json',
  sessionsDir: 'sessions',
  jsonSuffix: '.json',
  jsonlSuffix: '.jsonl',
  sourceSuffix: '.src.json',
  feedback: 'feedback.jsonl',
  tombstones: 'tombstones.jsonl',
  indexPrefix: 'index-',
  databaseSuffix: '.db',
  journalSuffix: '-journal',
  walSuffix: '-wal',
  shmSuffix: '-shm',
  lock: 'lock.db',
  maintenanceLock: 'maint.db',
  gitInstallLock: 'archive-install.lock',
  nonGitInstallLock: '.archive-install.lock',
  anchorPrefix: 'archive-',
  anchor: 'archive-anchor',
  marksDir: 'marks',
  queueDir: 'queue',
  queueOverflow: '.overflow',
  queueOverflowClaimed: '.overflow-claimed',
  queueTempPrefix: '.tmp-',
  stagingSuffix: '.tmp',
  workerPid: 'worker.pid',
  errorLog: 'errors.log',
  curatorCallLog: 'calls.log',
  gitDir: '.git',
  gitInfoDir: 'info',
  gitExclude: 'exclude',
  gitWorktreesDir: 'worktrees',
  claudeDir: '.claude',
  claudeProjectsDir: 'projects',
  /** The folder of a project that other agents read their skills from. */
  agentsDir: '.agents',
  /** The folder of the skills, in the folder of Claude Code and in the one of other agents. */
  skillsDir: 'skills',
  settingsLocal: 'settings.local.json',
  subagentsDir: 'subagents',
  subagentPrefix: 'agent-',
  captureWorkerCommand: 'capture-worker',
  curationWorkerCommand: 'curation-worker',
  claudeProjectDirEnv: 'CLAUDE_PROJECT_DIR',
  claudeConfigDirEnv: 'CLAUDE_CONFIG_DIR',
  codexHomeEnv: 'CODEX_HOME',
  projectRootEnv: 'ARCHIVE_PROJECT_ROOT',
  consentFileEnv: 'ARCHIVE_CONSENT_FILE',
  compileCacheDir: 'compile-cache',
  internalEnv: 'ARCHIVE_INTERNAL',
  // The name of the recall MCP server in the local scope of Claude Code, and the name that its tools carry.
  mcpServer: CLI_COMMAND_NAME,
  // The side file of a session of another agent: `<session id>.agent.json`.
  agentSuffix: '.agent.json',
  agentsFile: 'agents.json',
  agentsCache: 'agents-cache.json',
  agentsMarks: 'agents-marks.json',
  heldFile: 'held.jsonl',
  wakeFlag: 'wake',
  // The count of the hook events that had no session path.
  hookMisses: 'hook-misses.json',
  skippedStarts: 'skipped-starts.json',
  // The machine folder is not `.archive`, because a folder with that name is the sign of a project.
  machineDir: '.archive-machine',
  machineFile: 'machine.json',
  // Each start of the capture worker names its reason in this variable.
  startReasonEnv: 'ARCHIVE_START_REASON',
});

/** The fixed name of each agent in ids. A name never changes, also after a rename of the agent. */
export const SOURCE_KEYS = Object.freeze([
  'claude-code', 'codex', 'opencode', 'goose', 'pi', 'kimi-code', 'qwen-code', 'gemini-cli', 'crush', 'cline', 'aider',
  'copilot-cli',
] as const);
/** Names that are kept for later built-in agents. */
export const RESERVED_KEYS = Object.freeze([
  'grok-build', 'antigravity', 'factory-droid', 'cursor', 'devin', 'amp', 'windsurf', 'kiro-cli', 'junie', 'augment',
] as const);

declare const agentName: unique symbol;
/** A built-in source key. */
export type AgentKey = (typeof SOURCE_KEYS)[number] & { readonly [agentName]: 'source' };
/** The name of an agent that only `archive add` uses. It is no built-in and no reserved key. */
export type AddedAgent = string & { readonly [agentName]: 'added' };

const AGENT_NAME = /^[a-z][a-z0-9-]{1,31}$/;

/** The form of each agent name, also of a key that a later version adds. */
export function isAgentName(input: unknown): input is string {
  return typeof input === 'string' && AGENT_NAME.test(input);
}

export function isAgentKey(input: unknown): input is AgentKey {
  return SOURCE_KEYS.some(key => key === input);
}

export function isAddedAgent(input: unknown): input is AddedAgent {
  return isAgentName(input) && !isAgentKey(input) && !RESERVED_KEYS.some(key => key === input);
}

export function parseAgentKey(input: unknown): Result<AgentKey> {
  return isAgentKey(input) ? ok(input) : err('BAD_INPUT');
}

export function parseAddedAgent(input: unknown): Result<AddedAgent> {
  return isAddedAgent(input) ? ok(input) : err('BAD_INPUT');
}

export function indexName(generation: number): Result<string> {
  if (!Number.isSafeInteger(generation) || generation < 0) return err('BAD_INPUT');
  return ok(`${NAMES.indexPrefix}${generation}${NAMES.databaseSuffix}`);
}
