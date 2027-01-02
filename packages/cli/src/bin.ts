#!/usr/bin/env node
import { lstatSync, realpathSync } from 'node:fs';
import { enableCompileCache } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { ERROR_MESSAGES, NAMES } from '@internal/contract';
import { helpFor, UNKNOWN_COMMAND_LINES, USAGE_LINES, windowsExitCode } from './usage.js';

/** The version of the published package. The build replaces this name with the version in package.json. */
declare const __CLI_VERSION__: string;

process.umask(0o077);

const MAX_SETUP_ANCESTORS = 256;
const PATH_CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
const IF_ABSENT = { throwIfNoEntry: false } as const;

function outsideProject(setup: string): boolean {
  let folder = setup;
  for (let depth = 0; depth < MAX_SETUP_ANCESTORS; depth += 1) {
    if (lstatSync(join(folder, NAMES.gitDir), IF_ABSENT) || lstatSync(join(folder, NAMES.dataDir), IF_ABSENT)) return false;
    const parent = dirname(folder);
    if (parent === folder) return true;
    folder = parent;
  }
  return false;
}

function enableHookCache(consent: string | undefined): void {
  if (consent === undefined || !isAbsolute(consent) || normalize(consent) !== consent || PATH_CONTROL.test(consent)) return;
  try {
    const setup = dirname(consent);
    // Use the managed setup folder. Do not use a project or a bundle version folder.
    if (setup !== join(realpathSync.native(homedir()), '.devflow', NAMES.archiveDir) ||
        !lstatSync(consent, IF_ABSENT)?.isFile() || realpathSync.native(setup) !== setup || !outsideProject(setup)) return;
    const cache = join(setup, NAMES.compileCacheDir);
    const stat = lstatSync(cache, IF_ABSENT);
    if (stat !== undefined && (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0 ||
        (stat.mode & 0o200) === 0)) return;
    enableCompileCache(cache);
  } catch {
    // A cache failure must not change the hook result.
  }
}

function writeHook(output: string, done: () => void): void {
  // Give the one write time to finish, but do not let a closed or stalled pipe block the hook.
  setTimeout(() => done(), 100).unref();
  process.stdout.once('error', () => done());
  process.stdout.write(output, () => done());
}

function exitHook(output?: string): void {
  if (output === undefined) process.exit(0);
  writeHook(output, () => process.exit(0));
}

function write(stream: NodeJS.WriteStream, lines: readonly string[]): void {
  for (const line of lines) stream.write(`${line}\n`);
}

/**
 * A reader such as `head` can close the pipe early. The rest of the output is then dropped, and a command that still
 * works finishes its work. Any other write error stays an error.
 */
function ignoreClosedPipe(stream: NodeJS.WriteStream): void {
  stream.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
  });
}

const [, , command, event, extra, agent] = process.argv;
// The hook handles its own output, and the workers print nothing.
if (command !== 'hook' && command !== NAMES.captureWorkerCommand && command !== NAMES.curationWorkerCommand) {
  ignoreClosedPipe(process.stdout);
  ignoreClosedPipe(process.stderr);
}
// A help request runs no command. The hook and the worker commands have no help, so their path does not change.
const help = helpFor(process.argv.slice(2));
const windowsExit = windowsExitCode(process.platform, command);
if (help !== undefined) {
  write(process.stdout, help);
} else if (windowsExit !== undefined) {
  if (windowsExit === 1) write(process.stderr, ['The archive does not run on Windows yet.']);
  process.exitCode = windowsExit;
} else if (command === 'init' || command === 'uninstall' || command === 'doctor' || command === 'forget' || command === 'redact' || command === 'reindex') {
  // The lifecycle and maintenance commands run in a terminal. They print fixed text and ids, and set the exit code; they never throw.
  try {
    const { runLifecycleCommand } = await import('./commands/run.js');
    const outcome = await runLifecycleCommand(command, process.argv.slice(3), {
      cwd: process.cwd(), node: process.execPath, entry: process.argv[1], env: process.env,
      progress: line => write(process.stdout, [line]),
      terminal: process.stdin.isTTY === true && process.stdout.isTTY === true,
    });
    write(process.stdout, outcome.stdout);
    write(process.stderr, outcome.stderr);
    process.exitCode = outcome.exitCode;
  } catch {
    process.stderr.write(`INTERNAL: ${ERROR_MESSAGES.INTERNAL}\n`);
    process.exitCode = 1;
  }
} else if (command === 'hook') {
  try {
    if (process.env[NAMES.internalEnv] !== '1' && extra === undefined) enableHookCache(process.env[NAMES.consentFileEnv]);
    const { readStdin } = await import('./stdin.js');
    const input = await readStdin(process.stdin);
    // The one form with more words is `hook SessionStart --agent <key>`, the start hook in another agent.
    const forAgent = event === 'SessionStart' && extra === '--agent' && process.argv.length === 6;
    if (process.env[NAMES.internalEnv] === '1' || (extra !== undefined && !forAgent)) process.exit(0);
    const { runHook, runAgentHook } = await import('./hook.js');
    if (forAgent && agent !== undefined) {
      await runAgentHook(agent, input, text => new Promise(done => writeHook(text, done)));
      process.exit(0);
    }
    exitHook(await runHook(event, input));
  } catch {
    process.exit(0);
  }
} else if (command === 'recall') {
  // Recall runs in a terminal or through the Bash tool of a session. It prints the result or a fixed error, and it
  // never throws. Its module loads here, so a hook process never loads the index or SQLite.
  try {
    const { runRecallCommand } = await import('./commands/recall.js');
    const outcome = await runRecallCommand(process.argv.slice(3), { cwd: process.cwd() });
    write(process.stdout, outcome.stdout);
    write(process.stderr, outcome.stderr);
    process.exitCode = outcome.exitCode;
  } catch {
    process.stderr.write(`INTERNAL: ${ERROR_MESSAGES.INTERNAL}\n`);
    process.exitCode = 1;
  }
} else if (command === 'notes') {
  const { runNotesCommand } = await import('@dean0x/curation');
  const report = (message: string) => process.stderr.write(`${message}\n`);
  const result = await runNotesCommand(process.argv.slice(3), { cwd: process.cwd(), env: process.env, report });
  if (result.ok) process.stdout.write(result.value);
  else {
    process.stderr.write(`${result.error.code}: ${result.error.message}\n`);
    process.exitCode = 1;
  }
} else if (command === 'add') {
  // `add` reads one session from stdin. Its module loads here, so a hook process never loads it.
  try {
    const { runAdd } = await import('./commands/add.js');
    const outcome = await runAdd(process.argv.slice(3), {
      cwd: process.cwd(), env: process.env, entry: process.argv[1], input: process.stdin,
    });
    write(process.stdout, outcome.stdout);
    write(process.stderr, outcome.stderr);
    process.exitCode = outcome.exitCode;
  } catch {
    process.stderr.write(`INTERNAL: ${ERROR_MESSAGES.INTERNAL}\n`);
    process.exitCode = 1;
  }
} else if (command === 'mcp') {
  // Claude Code starts the server and talks to it over stdin and stdout. Its module loads here, so a hook process never
  // loads the MCP code. A refusal goes to stderr only: stdout carries protocol messages and nothing else.
  try {
    const { runMcpCommand } = await import('./commands/mcp.js');
    const outcome = await runMcpCommand(process.argv.slice(3), {
      env: process.env, input: process.stdin, output: process.stdout, entry: process.argv[1],
      stop: () => process.stdin.destroy(),
    });
    write(process.stderr, outcome.stderr);
    process.exitCode = outcome.exitCode;
  } catch {
    process.stderr.write(`INTERNAL: ${ERROR_MESSAGES.INTERNAL}\n`);
    process.exitCode = 1;
  }
} else if (command === NAMES.captureWorkerCommand && event === undefined) {
  // An agent can stop all children of our server when it ends.
  process.once('SIGTERM', () => undefined);
  // The worker is a detached process with no terminal. It never prints and it always exits zero.
  try {
    const { runCaptureWorkerCommand } = await import('./capture-worker.js');
    await runCaptureWorkerCommand();
  } catch {
    // A failed worker leaves its items in the queue for the next hook.
  }
  process.exit(0);
} else if (command === NAMES.curationWorkerCommand && event === undefined) {
  // The curation worker is a detached process with no terminal. It never prints and it always exits zero.
  try {
    const { runCurationWorker } = await import('@dean0x/curation');
    await runCurationWorker();
  } catch {
    // A failed worker leaves its work for the next run.
  }
  process.exit(0);
} else if (command === 'curation') {
  // The curation commands supply terminal text and an exit code. The bin handles a failed import.
  try {
    const { runCurationCommand } = await import('@dean0x/curation');
    const outcome = await runCurationCommand(process.argv.slice(3), { cwd: process.cwd() });
    write(process.stdout, outcome.stdout);
    write(process.stderr, outcome.stderr);
    process.exitCode = outcome.exitCode;
  } catch {
    process.stderr.write(`INTERNAL: ${ERROR_MESSAGES.INTERNAL}\n`);
    process.exitCode = 1;
  }
} else if (command === '--version' && event === undefined) {
  write(process.stdout, [__CLI_VERSION__]);
} else if (command === undefined) {
  write(process.stderr, USAGE_LINES);
  process.exitCode = 1;
} else {
  // An unknown command, or an option with an extra argument. The text of the argument is not printed.
  write(process.stderr, UNKNOWN_COMMAND_LINES);
  process.exitCode = 1;
}
