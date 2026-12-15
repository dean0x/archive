#!/usr/bin/env node
import { NAMES } from '@internal/contract';

process.umask(0o077);

function exitHook(output?: string): void {
  if (output === undefined) process.exit(0);
  // Give the one write time to finish, but do not let a closed or stalled pipe block the hook.
  setTimeout(() => process.exit(0), 100).unref();
  process.stdout.once('error', () => process.exit(0));
  process.stdout.write(output, () => process.exit(0));
}

const [, , command, event, extra] = process.argv;
if (command === 'hook') {
  try {
    const { readStdin } = await import('./stdin.js');
    const input = await readStdin(process.stdin);
    if (process.env[NAMES.internalEnv] === '1' || extra !== undefined) process.exit(0);
    const { runHook } = await import('./hook.js');
    exitHook(await runHook(event, input));
  } catch {
    process.exit(0);
  }
} else if (command === NAMES.captureWorkerCommand && event === undefined) {
  // The worker is a detached process with no terminal. It never prints and it always exits zero.
  try {
    const { runCaptureWorkerCommand } = await import('./capture-worker.js');
    await runCaptureWorkerCommand();
  } catch {
    // A failed worker leaves its items in the queue for the next hook.
  }
  process.exit(0);
} else {
  process.exitCode = 1;
}
