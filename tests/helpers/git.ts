import { spawnWithStdin } from './spawn.js';

export function runGit(cwd: string, args: readonly string[]): string {
  const run = spawnWithStdin('git', [
    '-c', 'user.name=Archive Test',
    '-c', 'user.email=archive-test@example.invalid',
    '-c', 'commit.gpgSign=false',
    ...args,
  ], { input: '', cwd });
  if (run.kind === 'harness-error') throw run.error;
  if (run.kind === 'failed') {
    throw new Error(`Fixture Git failed (status ${run.status}, signal ${run.signal})`);
  }
  return run.stdout;
}

export function initGitRepo(cwd: string): void {
  runGit(cwd, ['init', '--template=', '--initial-branch=main']);
}
