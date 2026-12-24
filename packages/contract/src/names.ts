import { err, ok } from './result.js';
import type { Result } from './result.js';

// The published npm package and its command.
export const PUBLISHED_PACKAGE_NAME = '@dean0x/archive';
// The curation library, published as its own package. The CLI bundle holds its own copy and never loads this one.
export const CURATION_PACKAGE_NAME = '@dean0x/curation';
export const CLI_COMMAND_NAME = 'archive';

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
  claudeSkillsDir: 'skills',
  settingsLocal: 'settings.local.json',
  subagentsDir: 'subagents',
  subagentPrefix: 'agent-',
  captureWorkerCommand: 'capture-worker',
  curationWorkerCommand: 'curation-worker',
  claudeProjectDirEnv: 'CLAUDE_PROJECT_DIR',
  claudeConfigDirEnv: 'CLAUDE_CONFIG_DIR',
  projectRootEnv: 'ARCHIVE_PROJECT_ROOT',
  consentFileEnv: 'ARCHIVE_CONSENT_FILE',
  compileCacheDir: 'compile-cache',
  internalEnv: 'ARCHIVE_INTERNAL',
  // The name of the recall MCP server in the local scope of Claude Code, and the name that its tools carry.
  mcpServer: CLI_COMMAND_NAME,
});

export function indexName(generation: number): Result<string> {
  if (!Number.isSafeInteger(generation) || generation < 0) return err('BAD_INPUT');
  return ok(`${NAMES.indexPrefix}${generation}${NAMES.databaseSuffix}`);
}
