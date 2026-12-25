import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { checkActiveProject } from '@internal/archive';
import { CLI_COMMAND_NAME, ERROR_MESSAGES } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { builtBin, runBuiltCommand } from '../../../tests/helpers/built-bin.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { SPAWN_KILL_MS } from '../../../tests/helpers/spawn.js';

const roots: string[] = [];
useFakeClaude();
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fresh(git = false): string {
  const root = emptyRoot(git);
  roots.push(root);
  return root;
}

/** Run the built bin with one output that its reader closed before the first write, as `head` can do. */
function runClosed(cwd: string, closed: 'stdout' | 'stderr', ...args: string[]) {
  return new Promise<{ status: number | null; signal: NodeJS.Signals | null; other: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', builtBin, ...args], {
      cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'], timeout: SPAWN_KILL_MS, killSignal: 'SIGKILL',
    });
    child[closed].destroy();
    let other = '';
    child[closed === 'stdout' ? 'stderr' : 'stdout'].on('data', (chunk: Buffer) => { other += chunk.toString('utf8'); });
    child.once('error', reject);
    child.once('close', (status, signal) => resolve({ status, signal, other }));
  });
}

it.each([
  ['--help'], ['--version'], ['recall', 'search', '--help'], ['notes', '--help'], ['curation', 'status', '--help'],
])('ends with no error text when the reader closes the pipe: %s %s %s', async (...args) => {
  expect(await runClosed(fresh(), 'stdout', ...args.filter(Boolean))).toEqual({ status: 0, signal: null, other: '' });
});

it('keeps the exit code of a refusal when the reader closes stderr', async () => {
  expect(await runClosed(fresh(), 'stderr', 'bogus')).toEqual({ status: 1, signal: null, other: '' });
});

it('still prints a refusal on stderr when the reader closes stdout', async () => {
  const run = await runClosed(fresh(), 'stdout', 'bogus');
  expect(run).toMatchObject({ status: 1, signal: null });
  expect(run.other).toBe(`BAD_INPUT: ${ERROR_MESSAGES.BAD_INPUT}\nRun "${CLI_COMMAND_NAME} --help" to see the commands.\n`);
});

it('finishes a purge that prints its progress to a closed pipe', async () => {
  const root = fresh(true);
  expect(runBuiltCommand(root, 'init')).toMatchObject({ kind: 'clean', stdout: 'initialized\n' });
  const { storeDir } = unwrap(checkActiveProject(root));
  expect(await runClosed(root, 'stdout', 'uninstall', '--purge')).toEqual({ status: 0, signal: null, other: '' });
  expect(existsSync(storeDir)).toBe(false);
});
