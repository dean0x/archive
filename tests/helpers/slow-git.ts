import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The time that the hook entries of Claude Code allow. A hook that runs longer is killed. */
export const HOOK_ENTRY_LIMIT_MS = 5_000;

/** A search path whose Git waits this many seconds before each answer. `null`: it never answers. */
export function slowGitPath(seconds: number | null): string {
  const folder = mkdtempSync(join(homedir(), 'slow-git-'));
  const program = join(folder, 'git');
  // `exec` keeps one process, so that the kill of a Git that hangs leaves none behind.
  writeFileSync(program, seconds === null ? '#!/bin/sh\nexec /bin/sleep 60\n'
    : `#!/bin/sh\n/bin/sleep ${seconds}\nexec /usr/bin/git "$@"\n`);
  chmodSync(program, 0o755);
  return `${folder}:/usr/bin:/bin`;
}
