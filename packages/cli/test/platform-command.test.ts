import { NAMES } from '@internal/contract';
import { expect, it } from 'vitest';
import { windowsExitCode } from '../src/usage.js';

const commands = ['init', 'uninstall', 'doctor', 'forget', 'redact', 'reindex', 'recall', 'notes', 'add', 'mcp', 'curation'];
const background = ['hook', NAMES.captureWorkerCommand, NAMES.curationWorkerCommand];

it.each(commands)('refuses %s on Windows', command => {
  expect(windowsExitCode('win32', command)).toBe(1);
});

it.each(background)('does not start %s on Windows', command => {
  expect(windowsExitCode('win32', command)).toBe(0);
});

it.each([undefined, '--help', '--version', 'unknown', 'constructor'])('keeps normal dispatch for %s on Windows', command => {
  expect(windowsExitCode('win32', command)).toBeUndefined();
});

it.each(['darwin', 'linux'] as const)('keeps normal dispatch for each command on %s', platform => {
  expect([...commands, ...background].map(command => windowsExitCode(platform, command))).toEqual(
    Array.from({ length: commands.length + background.length }, () => undefined),
  );
});
