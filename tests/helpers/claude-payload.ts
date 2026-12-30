import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import { PROJECT_ID } from './archive-project.js';

/**
 * The `transcript_path` of a hook payload of Claude Code: a session file in the config folder. No file is made. `config`
 * is the value of CLAUDE_CONFIG_DIR, and the default folder is in the home of the hook process.
 */
export function transcriptPath(sessionId = PROJECT_ID, config = join(homedir(), NAMES.claudeDir)): string {
  return join(config, NAMES.claudeProjectsDir, '-invented-project', `${sessionId}${NAMES.jsonlSuffix}`);
}
