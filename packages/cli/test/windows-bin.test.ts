import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES } from '@internal/contract';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import manifest from '../package.json' with { type: 'json' };
import { UNKNOWN_COMMAND_LINES, USAGE_LINES } from '../src/usage.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const recorder = new URL('../../../tests/helpers/record-imports.mjs', import.meta.url).href;
const usage = `${USAGE_LINES.join('\n')}\n`;

const commands = [
  ['init', []], ['uninstall', ['--purge']], ['doctor', []], ['forget', ['--match', 'fixture']],
  ['redact', ['--rerun']], ['reindex', []], ['recall', ['search', 'fixture']], ['notes', []],
  ['add', []], ['mcp', []], ['curation', ['list']],
] as const;

const background = [
  ['hook', ['SessionStart']], [NAMES.captureWorkerCommand, []], [NAMES.curationWorkerCommand, []],
] as const;

let folder: string;
let home: string;
let project: string;
let imports: string;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'archive-windows-'));
  home = join(folder, 'home');
  project = join(folder, 'project');
  imports = join(folder, 'imports.txt');
  mkdirSync(home);
  mkdirSync(project);
});
afterAll(() => rmSync(folder, { recursive: true }));

function cli(...args: string[]) {
  const run = spawnWithStdin(process.execPath, ['--import', recorder, bin, ...args], {
    cwd: project, env: { ...process.env, HOME: home, USERPROFILE: home, RECORD_IMPORTS_FILE: imports }, input: '',
  });
  if (run.kind === 'harness-error') throw run.error;
  return run;
}

// Proves that the recorder sees a command module, so its silence on Windows means something.
it.skipIf(process.platform === 'win32')('records the module of a command on other systems', () => {
  expect(cli('hook', 'SessionStart')).toMatchObject({ status: 0 });
  expect(readFileSync(imports, 'utf8')).toMatch(/^\.\/hook-/mu);
});

describe.skipIf(process.platform !== 'win32')('the built CLI on Windows', () => {
  afterEach(() => {
    expect(existsSync(imports)).toBe(false);
    expect(readdirSync(home)).toEqual([]);
    expect(readdirSync(project)).toEqual([]);
  });

  it.each(commands)('refuses %s', (command, args) => {
    expect(cli(command, ...args)).toMatchObject({
      status: 1, stdout: '', stderr: 'The archive does not run on Windows yet.\n',
    });
  });

  it.each(background)('exits quietly for %s', (command, args) => {
    expect(cli(command, ...args)).toMatchObject({ status: 0, stdout: '', stderr: '' });
  });

  it('prints the version', () => {
    expect(cli('--version')).toMatchObject({ status: 0, stdout: `${manifest.version}\n`, stderr: '' });
  });

  it('prints the main help', () => {
    expect(cli('--help')).toMatchObject({ status: 0, stdout: usage, stderr: '' });
  });

  it('prints the command help', () => {
    expect(cli('init', '--help')).toMatchObject({ status: 0, stdout: expect.stringMatching(/^Usage: .* init /u), stderr: '' });
  });

  it('prints usage when no command is present', () => {
    expect(cli()).toMatchObject({ status: 1, stdout: '', stderr: usage });
  });

  it('prints the usage hint for an unknown command', () => {
    expect(cli('unknown')).toMatchObject({ status: 1, stdout: '', stderr: `${UNKNOWN_COMMAND_LINES.join('\n')}\n` });
  });
});
