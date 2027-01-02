import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll } from 'vitest';
import { AGENT_PROGRAMS, BLOCKED_AGENTS_FOLDER, BLOCKED_CLAUDE_FOLDER, isInheritedOverride } from './inherited-env.js';

// Vitest loads this file before each test file. Do not load application code here.
const home = mkdtempSync(join(tmpdir(), 'archive-test-home-'));

for (const key of Object.keys(process.env)) {
  if (isInheritedOverride(key)) delete process.env[key];
}
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.GIT_CONFIG_NOSYSTEM = '1';
if (process.platform === 'win32') {
  // Each store that a test makes below the home gets this access list.
  const tool = (name: string, args: readonly string[]) => execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name), args, { encoding: 'utf8' });
  const id = /"(S-1-[0-9-]+)"\s*$/u.exec(tool('whoami.exe', ['/user', '/fo', 'csv', '/nh']))?.[1] ?? '';
  tool('icacls.exe', [home, '/reset', '/q']);
  tool('icacls.exe', [home, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', `*${id}:(OI)(CI)F`, '*S-1-3-4:(OI)(CI)(RC)', '/q']);
}

// No test runs the program of a real agent. The first PATH entries hold one of each that fails at once, so that the code
// under test, and every child that it starts, finds it before any real one. A test that needs a working program puts a
// fake of tests/helpers/ first on its own PATH.
const blocked = [BLOCKED_CLAUDE_FOLDER, BLOCKED_AGENTS_FOLDER].map(name => join(home, name));
for (const folder of blocked) mkdirSync(folder);
for (const program of Object.values(AGENT_PROGRAMS)) {
  const folder = program === 'claude' ? BLOCKED_CLAUDE_FOLDER : BLOCKED_AGENTS_FOLDER;
  writeFileSync(join(home, folder, program), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
}
process.env.PATH = [...blocked, process.env.PATH ?? ''].join(delimiter);

if (homedir() !== home) {
  rmSync(home, { recursive: true, force: true });
  throw new Error('Test HOME isolation failed');
}

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});
