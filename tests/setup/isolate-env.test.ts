import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { NAMES } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { AGENT_TABLE } from '../../packages/archive/src/agents/table.js';
import { WAYS } from '../../packages/archive/src/install/agent-entries.js';
import { CODEX_DRAFT, PI_DRAFT, RUNNERS } from '../../packages/curation/src/core/runners.js';
import { envWithoutClaude, useFakeClaude } from '../helpers/fake-claude.js';
import { initGitRepo, runGit } from '../helpers/git.js';
import { classifyStdinRun, spawnWithStdin } from '../helpers/spawn.js';
import type { SpawnOutcome } from '../helpers/spawn.js';
import {
  AGENT_PROGRAMS, BLOCKED_AGENTS_FOLDER, BLOCKED_CLAUDE_FOLDER, INHERITED_ENV_NAMES, isInheritedOverride,
} from './inherited-env.js';

const homeAtImport = homedir();
const envAtImport = { ...process.env };

it('sets HOME to a temporary folder before the test file loads', () => {
  expect(dirname(homeAtImport)).toBe(resolve(tmpdir()));
  expect(envAtImport.HOME).toBe(homeAtImport);
});

it('sets USERPROFILE to the test home before the test file loads', () => {
  expect(envAtImport.USERPROFILE).toBe(homeAtImport);
});

it('removes inherited Claude, Git, and internal overrides before imports', () => {
  const overrides = Object.keys(envAtImport).filter(isInheritedOverride);
  expect(overrides.sort()).toEqual(['GIT_CONFIG_NOSYSTEM']);
  expect(envAtImport.GIT_CONFIG_NOSYSTEM).toBe('1');
});

/** The first file of this name on the search path at import: the one that a program start takes. */
const found = (program: string): string | undefined =>
  (envAtImport.PATH ?? '').split(delimiter).map(folder => join(folder, program)).find(file => existsSync(file));

it('puts a claude that fails first on PATH, so that no test reaches the real one', () => {
  const blocked = join(homeAtImport, BLOCKED_CLAUDE_FOLDER);
  expect((envAtImport.PATH ?? '').split(delimiter)[0]).toBe(blocked);
  expect(readFileSync(join(blocked, 'claude'), 'utf8')).toBe('#!/bin/sh\nexit 1\n');
  expect(statSync(join(blocked, 'claude')).mode & 0o111).not.toBe(0);
});

it('puts a program that fails first on PATH for each agent of the table, so that no test reaches a real one', () => {
  for (const row of AGENT_TABLE) {
    const program = AGENT_PROGRAMS[row.key] ?? '';
    const folder = program === 'claude' ? BLOCKED_CLAUDE_FOLDER : BLOCKED_AGENTS_FOLDER;
    const blocked = join(homeAtImport, folder, program);
    expect.soft(found(program), row.key).toBe(blocked);
    expect.soft(existsSync(blocked) && readFileSync(blocked, 'utf8'), row.key).toBe('#!/bin/sh\nexit 1\n');
    expect.soft(existsSync(blocked) && (statSync(blocked).mode & 0o111) !== 0, row.key).toBe(true);
  }
});

it('blocks each program that the code can start', () => {
  const started = [
    ...[...RUNNERS, CODEX_DRAFT, PI_DRAFT].map(runner => runner.program),
    ...Object.values(WAYS).flatMap(way => way.command?.program ?? []),
  ];
  expect(started).toContain('codex');
  expect(started.filter(program => !Object.values(AGENT_PROGRAMS).includes(program))).toEqual([]);
  for (const [key, way] of Object.entries(WAYS)) {
    if (way.command !== undefined) expect(AGENT_PROGRAMS[key]).toBe(way.command.program);
  }
});

it('removes each variable that the table or an entry names, also of an agent that is not active', () => {
  const named = [
    ...AGENT_TABLE.flatMap(row => row.variables.map(variable => variable.name)),
    ...Object.values(WAYS).flatMap(way =>
      [way.variable, way.unproven, ...(way.moves ?? []).map(move => move.variable), ...way.carried ?? []]),
  ].filter(name => name !== undefined);
  expect(named).toEqual(expect.arrayContaining(['GEMINI_CLI_HOME', 'OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME']));
  expect(named.filter(name => !isInheritedOverride(name))).toEqual([]);
  expect(named.filter(name => envAtImport[name] !== undefined)).toEqual([]);
});

describe('with the fake claude on PATH', () => {
  useFakeClaude();

  it('keeps the blocked programs ahead of the folder of node, where a real agent can be installed', () => {
    const folders = (process.env.PATH ?? '').split(delimiter);
    const blocked = folders.indexOf(join(homeAtImport, BLOCKED_AGENTS_FOLDER));
    expect(blocked).toBeGreaterThanOrEqual(0);
    expect(blocked).toBeLessThan(folders.indexOf(dirname(process.execPath)));
  });

  it('keeps the blocked programs when a test drops each folder with a claude', () => {
    expect((envWithoutClaude().PATH ?? '').split(delimiter)).toContain(join(homeAtImport, BLOCKED_AGENTS_FOLDER));
  });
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
