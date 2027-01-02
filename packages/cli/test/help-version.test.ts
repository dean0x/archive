import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLI_COMMAND_NAME, ERROR_MESSAGES, NAMES } from '@internal/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { CURATION_SUBCOMMANDS } from '../../curation/src/shell/cli.js';
import { LIFECYCLE_COMMANDS } from '../src/commands/run.js';
import { helpFor, USAGE_LINES } from '../src/usage.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const hint = `Run "${CLI_COMMAND_NAME} --help" to see the commands.\n`;
const unknown = `BAD_INPUT: ${ERROR_MESSAGES.BAD_INPUT}\n${hint}`;
const COMMANDS = [...LIFECYCLE_COMMANDS, 'recall search', 'recall show', 'notes', 'add', 'curation', 'mcp'];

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

const PUBLIC = [...LIFECYCLE_COMMANDS, 'recall', 'notes', 'add', 'curation', 'mcp'];
const usageOf = (command: string) => `Usage: ${CLI_COMMAND_NAME} ${command}`;

it.each(PUBLIC.flatMap(command => [[command, '--help'], [command, '-h']]))('%s %s prints the help of the command and exits zero', (command, flag) => {
  const run = cli(command, flag);
  expect(run).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
  expect(run.stdout.startsWith(usageOf(command))).toBe(true);
  expect(run.stdout).toContain(`Run "${CLI_COMMAND_NAME} --help" to see all commands.\n`);
});

it('runs no command for a help request: init --help writes no project', () => {
  expect(cli('init', '--help').kind).toBe('clean');
  expect(readdirSync(cwd)).toEqual([]);
});

it.each([
  ['recall', 'search', '--help'], ['recall', 'show', '-h'], ['curation', 'status', '--help'], ['curation', 'promote', '-h'],
])('%s %s %s prints the help of the command', (command, sub, flag) => {
  const run = cli(command, sub, flag);
  expect(run).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
  expect(run.stdout).toBe(cli(command, '--help').stdout);
});

it('lists every curation subcommand in the curation help', () => {
  const line = cli('curation', '--help').stdout.split('\n').find(text => text.trim().startsWith('status,'));
  expect(line?.trim().split(/,\s*/u).sort()).toEqual([...CURATION_SUBCOMMANDS].sort());
});

it.each([
  ['the main help', ['--help'], 'Your agent runs this command.'],
  ['the main help', ['--help'], 'mcp [--agent <name>]'],
  ['the main help', ['--help'], '[--curator <name>]'],
  ['the help of mcp', ['mcp', '--help'], 'Your agent runs this command.'],
  ['the help of mcp', ['mcp', '--help'], `${CLI_COMMAND_NAME} mcp --agent <name>`],
  ['the help of init', ['init', '--help'], 'add the server to other agents that can use it'],
  ['the help of init', ['init', '--help'], 'your agents still keep'],
  ['the help of uninstall', ['uninstall', '--help'], 'our entries from other agents'],
  ['the help of forget', ['forget', '--help'], 'the id that another agent gave'],
])('%s %j says "%s"', (_name, args, words) => {
  expect(cli(...args).stdout.replaceAll(/\n\s*/gu, ' ')).toContain(words);
});

it('treats a help flag at another place as an argument of the command', () => {
  // Recall refuses an option that it does not know. The refusal has no usage hint. On Windows no command runs.
  const refusal = process.platform === 'win32'
    ? 'The archive does not run on Windows yet.\n' : `BAD_INPUT: ${ERROR_MESSAGES.BAD_INPUT}\n`;
  expect(cli('recall', 'search', 'word', '--help')).toMatchObject({ kind: 'failed', status: 1, stdout: '', stderr: refusal });
  expect(cli('recall', 'bogus', '--help')).toMatchObject({ kind: 'failed', status: 1, stdout: '', stderr: refusal });
  expect(cli('bogus', '--help')).toMatchObject({ kind: 'failed', status: 1, stdout: '', stderr: unknown });
}, 40_000);

describe('helpFor', () => {
  it('gives the main usage only for a lone help flag', () => {
    expect(helpFor(['--help'])).toBe(USAGE_LINES);
    expect(helpFor(['-h'])).toBe(USAGE_LINES);
    expect(helpFor(['--help', 'init'])).toBeUndefined();
    expect(helpFor([])).toBeUndefined();
  });

  it('gives no help to the hook and the worker commands', () => {
    for (const command of ['hook', NAMES.captureWorkerCommand, NAMES.curationWorkerCommand]) {
      expect(helpFor([command, '--help'])).toBeUndefined();
    }
  });

  it('gives no help for a subcommand that the command does not have, or for extra arguments', () => {
    expect(helpFor(['init', 'search', '--help'])).toBeUndefined();
    expect(helpFor(['forget', '--match', '--help'])).toBeUndefined();
    expect(helpFor(['recall', 'search', '--help', 'x'])).toBeUndefined();
    expect(helpFor(['toString', '--help'])).toBeUndefined();
    expect(helpFor(['constructor', '--help'])).toBeUndefined();
    expect(helpFor(['__proto__', '--help'])).toBeUndefined();
    expect(helpFor(['hasOwnProperty', '-h'])).toBeUndefined();
  });
});

it('names the list and its note code in both help forms', () => {
  const main = cli('--help').stdout;
  expect(main).toContain('curation list');
  expect(main).toContain('4-character code');
  const detail = cli('curation', 'list', '--help').stdout;
  expect(detail).toContain('curation list [--waiting | --removed] [--json]');
  expect(detail).toContain('4-character code');
  expect(detail).toContain('devflow archive curation list');
});
