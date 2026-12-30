import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { NAMES } from '@internal/contract';
import { expect, it } from 'vitest';
import { initGitRepo, runGit } from '../helpers/git.js';
import { classifyStdinRun, spawnWithStdin } from '../helpers/spawn.js';
import type { SpawnOutcome } from '../helpers/spawn.js';
import { BLOCKED_CLAUDE_FOLDER, INHERITED_ENV_NAMES, isInheritedOverride } from './inherited-env.js';

const homeAtImport = homedir();
const envAtImport = { ...process.env };

it('sets HOME to a temporary folder before the test file loads', () => {
  expect(dirname(homeAtImport)).toBe(resolve(tmpdir()));
  expect(envAtImport.HOME).toBe(homeAtImport);
});

it('removes inherited Claude, Git, and internal overrides before imports', () => {
  const overrides = Object.keys(envAtImport).filter(isInheritedOverride);
  expect(overrides.sort()).toEqual(['GIT_CONFIG_NOSYSTEM']);
  expect(envAtImport.GIT_CONFIG_NOSYSTEM).toBe('1');
});

it('puts a claude that fails first on PATH, so that no test reaches the real one', () => {
  const blocked = join(homeAtImport, BLOCKED_CLAUDE_FOLDER);
  expect((envAtImport.PATH ?? '').split(delimiter)[0]).toBe(blocked);
  expect(readFileSync(join(blocked, 'claude'), 'utf8')).toBe('#!/bin/sh\nexit 1\n');
  expect(statSync(join(blocked, 'claude')).mode & 0o111).not.toBe(0);
});

it('removes the variables of a worker that the contract names', () => {
  for (const name of [NAMES.internalEnv, NAMES.projectRootEnv, NAMES.startReasonEnv]) {
    expect(INHERITED_ENV_NAMES).toContain(name);
    expect(isInheritedOverride(name)).toBe(true);
    expect(envAtImport[name]).toBeUndefined();
  }
});

it('passes stdin and literal arguments to a child without a shell', () => {
  const run = spawnWithStdin(process.execPath, ['-', 'a; b'], {
    input: 'process.stdout.write(process.argv[2]);',
  });
  expect(run).toMatchObject({ kind: 'clean', stdout: 'a; b' });
});

const epipe = Object.assign(new Error('Fixture stdin error'), { code: 'EPIPE' });
const exit: SpawnOutcome = { stdout: '', stderr: '', status: 0, signal: null };

it('accepts EPIPE when the child exits with status zero', () => {
  expect(classifyStdinRun({ ...exit, error: epipe })).toMatchObject({ kind: 'clean', stdinEpipe: true });
});

it('fails a nonzero exit even when the parent gets EPIPE', () => {
  expect(classifyStdinRun({ ...exit, status: 1, error: epipe })).toMatchObject({ kind: 'failed', status: 1 });
});

it('fails a signal exit even when the parent gets EPIPE', () => {
  const run = classifyStdinRun({ ...exit, status: null, signal: 'SIGTERM', error: epipe });
  expect(run).toMatchObject({ kind: 'failed', signal: 'SIGTERM' });
});

it('reports other spawn errors as harness errors', () => {
  const error = Object.assign(new Error('Fixture timeout'), { code: 'ETIMEDOUT' });
  expect(classifyStdinRun({ ...exit, error })).toEqual({ kind: 'harness-error', error });
});

it('creates a Git fixture on main that can commit without user settings', () => {
  const repo = mkdtempSync(join(tmpdir(), 'archive-test-git-'));
  try {
    initGitRepo(repo);
    runGit(repo, ['commit', '--allow-empty', '-m', 'fixture']);
    const log = runGit(repo, ['log', '-1', '--format=%D:%s%n%an <%ae>']);
    expect(log.trim()).toBe('HEAD -> main:fixture\nArchive Test <archive-test@example.invalid>');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
