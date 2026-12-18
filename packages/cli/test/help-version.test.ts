import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLI_COMMAND_NAME, ERROR_MESSAGES, NAMES } from '@internal/contract';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { CURATION_SUBCOMMANDS } from '../../curation/src/shell/cli.js';
import { LIFECYCLE_COMMANDS } from '../src/commands/run.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const hint = `Run "${CLI_COMMAND_NAME} --help" to see the commands.\n`;
const unknown = `BAD_INPUT: ${ERROR_MESSAGES.BAD_INPUT}\n${hint}`;
const COMMANDS = [...LIFECYCLE_COMMANDS, 'recall search', 'recall show', 'curation', 'mcp'];

// A folder with no project: the help, the version and a refusal must not need one, and must not write one.
let cwd: string;
beforeAll(() => { cwd = mkdtempSync(join(tmpdir(), 'archive-help-')); });
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

function cli(...args: string[]) {
  const run = spawnWithStdin(process.execPath, [bin, ...args], { input: '', cwd });
  if (run.kind === 'harness-error') throw run.error;
  return run;
}

it.each(['--help', '-h'])('%s prints the usage and every command on stdout and exits zero', flag => {
  const run = cli(flag);
  expect(run).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
  expect(run.stdout.startsWith(`Usage: ${CLI_COMMAND_NAME} <command>`)).toBe(true);
  for (const command of COMMANDS) expect(run.stdout).toContain(`\n  ${command} `);
  expect(run.stdout).toContain('--version');
  const curation = run.stdout.split('\n').find(line => line.trim().startsWith('status,'));
  expect(curation?.trim().split(/,\s*/u).sort()).toEqual([...CURATION_SUBCOMMANDS].sort());
});

it('does not list the internal hook and worker commands', () => {
  const lines = cli('--help').stdout.split('\n').map(line => line.trim().split(' ')[0]);
  expect(lines).toContain('init');
  for (const internal of ['hook', NAMES.captureWorkerCommand, NAMES.curationWorkerCommand]) expect(lines).not.toContain(internal);
});

it('--version prints the package version and exits zero', () => {
  expect(cli('--version')).toMatchObject({ kind: 'clean', status: 0, stdout: `${manifest.version}\n`, stderr: '' });
});

it('prints the usage on stderr and exits one when no command is given', () => {
  const run = cli();
  expect(run).toMatchObject({ kind: 'failed', status: 1, stdout: '' });
  expect(run.stderr.startsWith(`Usage: ${CLI_COMMAND_NAME} <command>`)).toBe(true);
  expect(run.stderr).toBe(cli('--help').stdout);
});

it.each([
  ['an unknown command', ['bogus']],
  ['an unknown option', ['--bogus']],
  ['--help with an extra argument', ['--help', 'extra']],
  ['--version with an extra argument', ['--version', 'extra']],
])('refuses %s with a short error and the usage hint', (_name, args) => {
  expect(cli(...args)).toMatchObject({ kind: 'failed', status: 1, stdout: '', stderr: unknown });
});

it('never prints the text of an unknown argument', () => {
  const word = ['zq8', 'secret', 'arg'].join('-');
  const run = cli(word);
  expect(run.stderr).toBe(unknown);
  expect(run.stderr).not.toContain(word);
});
