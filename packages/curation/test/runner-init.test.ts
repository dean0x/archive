import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES, err } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { describe, expect, it, vi } from 'vitest';
import { curationErr } from '../src/core/errors.js';
import type { ShellResult } from '../src/core/errors.js';
import { INSTALL_RECORD_NAME, encodeInstallRecord } from '../src/core/install.js';
import { RUNNER_RECORD_NAME, encodeRunnerRecord } from '../src/core/runner-record.js';
import { CLAUDE_CODE } from '../src/core/runners.js';
import * as executable from '../src/shell/executable.js';
import { executableIdentity } from '../src/shell/executable.js';
import { git } from '../src/shell/git.js';
import { install, uninstall } from '../src/shell/install.js';
import type { InstallDeps, RunnerChoice } from '../src/shell/install.js';
import { createLifecycle } from '../src/shell/lifecycle.js';
import { archive, noStages } from '../src/shell/ports.js';
import { failClosedChildren } from '../src/shell/purge.js';
import { purgeCuration } from '../src/shell/purge-files.js';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { stoppedClock } from './fixtures/busy.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import type { TestProject } from './fixtures/env.js';
import { TABLE, standIns } from './fixtures/stand-ins.js';
import type { StandIns } from './fixtures/stand-ins.js';

useHomeTrap();

const T0 = 1_700_000_000_000;
const LOCK_PROCESS = fileURLToPath(new URL('./fixtures/lock-process.mjs', import.meta.url));

function good<T>(result: ShellResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

const codeOf = (result: ShellResult<unknown>): string => (result.ok ? 'ok' : result.error.code);

function depsFor(programs: StandIns, over: Partial<InstallDeps> = {}): InstallDeps {
  return {
    archive, stages: noStages, git, now: () => T0, busyMs: 500, clock: stoppedClock, nameSuffix: () => 'testsuffix',
    env: () => ({ PATH: programs.path() }), cwd: () => homedir(), runners: TABLE, ...over,
  };
}

/** An `init` of a managed project: the consent file variable is in the environment. */
const managedDeps = (programs: StandIns): InstallDeps =>
  depsFor(programs, { env: () => ({ PATH: programs.path(), [NAMES.consentFileEnv]: '/managed/consent.json' }) });

const recordPath = (env: TestProject, name: string): string => join(env.root, NAMES.gitDir, name);

function textOf(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

/** The two records of the project, as their values. */
function records(env: TestProject): { readonly claude: unknown; readonly second: unknown } {
  const read = (name: string): unknown => {
    const text = textOf(recordPath(env, name));
    return text === undefined ? undefined : JSON.parse(text) as unknown;
  };
  return { claude: read(INSTALL_RECORD_NAME), second: read(RUNNER_RECORD_NAME) };
}

/** Every byte that an install may change. */
function snapshot(env: TestProject): Record<string, string | undefined> {
  const db = join(env.curationDir, 'curation.db');
  return {
    db: existsSync(db) ? readFileSync(db).toString('base64') : undefined,
    claude: textOf(recordPath(env, INSTALL_RECORD_NAME)),
    second: textOf(recordPath(env, RUNNER_RECORD_NAME)),
  };
}

/** The values that the second record of a fixed runner holds for the program at `path`. */
function fixedValues(env: TestProject, path: string, agent: string, extra: Record<string, string> = {}): unknown {
  const { dev, ino } = unwrap(executableIdentity(env.project, archive, path));
  return { v: 1, agent, path, dev, ino, ...extra };
}

function claudeValues(env: TestProject, path: string): unknown {
  return JSON.parse(new TextDecoder().decode(encodeInstallRecord(unwrap(executableIdentity(env.project, archive, path))))) as unknown;
}

function choose(env: TestProject, programs: StandIns, choice: RunnerChoice, over: Partial<InstallDeps> = {}) {
  return install(env.project, depsFor(programs, over), choice);
}

describe('init with no choice', () => {
  it('fixes Claude Code, when it is there, with the record of today byte for byte', () => {
    const env = createTestProject();
    const programs = standIns('codex');
    const claude = programs.add('claude');

    expect(good(install(env.project, depsFor(programs)))).toEqual({ store: 'created', record: 'written' });

    const written = textOf(recordPath(env, INSTALL_RECORD_NAME));
    const identity = unwrap(executableIdentity(env.project, archive, claude.path));
    expect(written).toBe(new TextDecoder().decode(encodeInstallRecord(identity)));
    expect(records(env).second).toBeUndefined();
    const before = snapshot(env);
    expect(good(install(env.project, depsFor(programs)))).toEqual({ store: 'unchanged', record: 'unchanged' });
    expect(snapshot(env)).toEqual(before);
    expect(programs.starts()).toEqual([]);
  });

  it('fixes Codex, when only it is there, in the second record', () => {
    const env = createTestProject();
    const programs = standIns();
    const codex = programs.add('codex');

    expect(good(install(env.project, depsFor(programs)))).toEqual({ store: 'created', record: 'written' });

    expect(records(env)).toEqual({ claude: undefined, second: fixedValues(env, codex.path, 'codex') });
    const before = snapshot(env);
    expect(good(install(env.project, depsFor(programs)))).toEqual({ store: 'unchanged', record: 'unchanged' });
    expect(snapshot(env)).toEqual(before);
    expect(programs.starts()).toEqual([]);
  });

  it('stores the names that can be chosen by themselves, when no program is there', () => {
    const env = createTestProject();
    const programs = standIns('pi');

    expect(good(install(env.project, depsFor(programs)))).toEqual({ store: 'created', record: 'written' });

    expect(records(env)).toEqual({ claude: undefined, second: { v: 1, names: ['claude-code', 'codex'] } });
    const before = snapshot(env);
    expect(good(install(env.project, depsFor(programs)))).toEqual({ store: 'unchanged', record: 'unchanged' });
    expect(snapshot(env)).toEqual(before);
    expect(programs.starts()).toEqual([]);
  });

  it('stores only the name of Claude Code with the table of this version', () => {
    const env = createTestProject();
    const { runners: _table, ...deps } = depsFor(standIns('codex'));

    good(install(env.project, deps));

    expect(records(env)).toEqual({ claude: undefined, second: { v: 1, names: ['claude-code'] } });
  });

  it('fixes Claude Code, when it comes after an open choice', () => {
    const env = createTestProject();
    const programs = standIns();
    good(install(env.project, depsFor(programs)));
    const claude = programs.add('claude');

    expect(good(install(env.project, depsFor(programs)))).toEqual({ store: 'unchanged', record: 'written' });

    expect(records(env)).toEqual({ claude: claudeValues(env, claude.path), second: undefined });
  });

  it('keeps Claude Code, when Codex comes later', () => {
    const env = createTestProject();
    const programs = standIns('claude');
    good(install(env.project, depsFor(programs)));
    programs.add('codex');
    const before = snapshot(env);

    expect(good(install(env.project, depsFor(programs)))).toEqual({ store: 'unchanged', record: 'unchanged' });

    expect(snapshot(env)).toEqual(before);
  });

  it.each([['claude', 'codex'], ['codex', 'claude']] as const)(
    'succeeds and keeps the record, when the fixed %s is gone and %s is there', (fixed, other) => {
      const env = createTestProject();
      const programs = standIns(fixed);
      good(install(env.project, depsFor(programs)));
      programs.remove(fixed);
      programs.add(other);
      const before = snapshot(env);

      expect(good(install(env.project, depsFor(programs)))).toEqual({ store: 'unchanged', record: 'unchanged' });

      expect(snapshot(env)).toEqual(before);
      expect(programs.starts()).toEqual([]);
    },
  );

  it('writes the record of a fixed Codex again when its file changed', () => {
    const env = createTestProject();
    const programs = standIns('codex');
    good(install(env.project, depsFor(programs)));
    programs.remove('codex');
    const next = programs.add('codex');

    expect(good(install(env.project, depsFor(programs)))).toEqual({ store: 'unchanged', record: 'written' });

    expect(records(env).second).toEqual(fixedValues(env, next.path, 'codex'));
  });

  it.each(['claude', 'codex'] as const)('refuses an unsafe %s, also when another program is safe, and changes nothing', unsafe => {
    const env = createTestProject();
    const programs = standIns();
    chmodSync(programs.add(unsafe).path, 0o775);
    if (unsafe === 'claude') programs.add('codex');

    expect(codeOf(install(env.project, depsFor(programs)))).toBe('UNTRUSTED_FILE');

    expect(snapshot(env)).toEqual({ db: undefined, claude: undefined, second: undefined });
    expect(existsSync(env.curationDir)).toBe(false);
  });

  it('refuses a fixed Codex that became unsafe, and keeps its record', () => {
    const env = createTestProject();
    const programs = standIns();
    const codex = programs.add('codex');
    good(install(env.project, depsFor(programs)));
    chmodSync(codex.path, 0o775);
    const before = snapshot(env);

    expect(codeOf(install(env.project, depsFor(programs)))).toBe('UNTRUSTED_FILE');

    expect(snapshot(env)).toEqual(before);
  });

  it('refuses a damaged second record and changes nothing', () => {
    const env = createTestProject();
    const programs = standIns('claude');
    unwrap(archive.writeAnchorSibling(env.project, RUNNER_RECORD_NAME, new TextEncoder().encode('{')));
    const before = snapshot(env);

    expect(codeOf(install(env.project, depsFor(programs)))).toBe('UNTRUSTED_FILE');

    expect(snapshot(env)).toEqual(before);
  });
});

describe('a managed init', () => {
  it('takes only Claude Code into the choice', () => {
    const env = createTestProject();
    const programs = standIns('codex');

    good(install(env.project, managedDeps(programs)));

    expect(records(env)).toEqual({ claude: undefined, second: { v: 1, names: ['claude-code'] } });
  });

  it('replaces a fixed Codex by Claude Code', () => {
    const env = createTestProject();
    const programs = standIns('codex');
    good(install(env.project, depsFor(programs)));
    const claude = programs.add('claude');

    good(install(env.project, managedDeps(programs)));

    expect(records(env)).toEqual({ claude: claudeValues(env, claude.path), second: undefined });
  });

  it('replaces a fixed Codex by the open choice of Claude Code, when claude is not there', () => {
    const env = createTestProject();
    const programs = standIns('codex');
    good(install(env.project, depsFor(programs)));

    good(install(env.project, managedDeps(programs)));

    expect(records(env)).toEqual({ claude: undefined, second: { v: 1, names: ['claude-code'] } });
  });

  it('is told apart from a stand-alone init of a project that is still managed', () => {
    const env = createTestProject();
    const path = join(env.root, NAMES.dataDir, NAMES.project);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')) as object, managed: true }));
    const managedRef: ProjectRef = unwrap(archive.checkActiveProject(env.root));
    const programs = standIns();
    const codex = programs.add('codex');

    good(install(managedRef, depsFor(programs)));

    expect(records(env)).toEqual({ claude: undefined, second: fixedValues(env, codex.path, 'codex') });
  });
});

describe('init with a choice', () => {
  it('replaces Claude Code by Codex', () => {
    const env = createTestProject();
    const programs = standIns('claude');
    const codex = programs.add('codex');
    good(install(env.project, depsFor(programs)));

    expect(good(choose(env, programs, { agent: 'codex' }))).toEqual({ store: 'unchanged', record: 'written' });

    expect(records(env)).toEqual({ claude: undefined, second: fixedValues(env, codex.path, 'codex') });
    expect(programs.starts()).toEqual([]);
  });

  it('replaces Codex by Claude Code', () => {
    const env = createTestProject();
    const programs = standIns('codex');
    good(install(env.project, depsFor(programs)));
    const claude = programs.add('claude');

    good(choose(env, programs, { agent: 'claude-code' }));

    expect(records(env)).toEqual({ claude: claudeValues(env, claude.path), second: undefined });
  });

  it('sets Pi with its provider', () => {
    const env = createTestProject();
    const programs = standIns('claude');
    const pi = programs.add('pi');

    good(choose(env, programs, { agent: 'pi', provider: 'local-model' }));

    expect(records(env)).toEqual({ claude: undefined, second: fixedValues(env, pi.path, 'pi', { provider: 'local-model' }) });
    const before = snapshot(env);
    good(install(env.project, depsFor(programs)));
    expect(snapshot(env)).toEqual(before);
  });

  it('replaces a damaged second record', () => {
    const env = createTestProject();
    const programs = standIns();
    const codex = programs.add('codex');
    unwrap(archive.writeAnchorSibling(env.project, RUNNER_RECORD_NAME, new TextEncoder().encode('{')));

    good(choose(env, programs, { agent: 'codex' }));

    expect(records(env).second).toEqual(fixedValues(env, codex.path, 'codex'));
  });

  it.each<[string, RunnerChoice, string]>([
    ['an agent with no row', { agent: 'gemini-cli' }, 'BAD_INPUT'],
    ['Pi with no provider', { agent: 'pi' }, 'BAD_INPUT'],
    ['Pi with a provider that is a flag', { agent: 'pi', provider: '--flag' }, 'BAD_INPUT'],
    ['a provider for Codex', { agent: 'codex', provider: 'local-model' }, 'BAD_INPUT'],
    ['a program that is not there', { agent: 'codex' }, 'NOT_FOUND'],
  ])('refuses %s before the first write', (_title, choice, code) => {
    const env = createTestProject();
    const programs = standIns('claude', 'pi');

    expect(codeOf(choose(env, programs, choice))).toBe(code);

    expect(snapshot(env)).toEqual({ db: undefined, claude: undefined, second: undefined });
  });

  it('refuses another runner than Claude Code in a managed init', () => {
    const env = createTestProject();
    const programs = standIns('codex');

    const managed = managedDeps(programs);

    expect(codeOf(install(env.project, managed, { agent: 'codex' }))).toBe('BAD_INPUT');
    expect(existsSync(env.curationDir)).toBe(false);
  });

  /** A port whose remove fails, as a stop between the write of one record and the removal of the other. */
  const stopped: InstallDeps['archive'] = { ...archive, removeAnchorSibling: () => err('IO_ERROR') };

  it('leaves the new choice when it stops on the way to Codex, and a repeat finishes it', () => {
    const env = createTestProject();
    const programs = standIns('claude');
    const codex = programs.add('codex');
    good(install(env.project, depsFor(programs)));
    const claude = records(env).claude;

    expect(codeOf(choose(env, programs, { agent: 'codex' }, { archive: stopped }))).toBe('IO_ERROR');
    expect(records(env)).toEqual({ claude, second: fixedValues(env, codex.path, 'codex') });

    good(choose(env, programs, { agent: 'codex' }));
    expect(records(env)).toEqual({ claude: undefined, second: fixedValues(env, codex.path, 'codex') });
  });

  it('leaves the old choice when it stops on the way to Claude Code, and a repeat finishes it', () => {
    const env = createTestProject();
    const programs = standIns('codex');
    good(install(env.project, depsFor(programs)));
    const second = records(env).second;
    const claude = programs.add('claude');

    expect(codeOf(choose(env, programs, { agent: 'claude-code' }, { archive: stopped }))).toBe('IO_ERROR');
    expect(records(env)).toEqual({ claude: claudeValues(env, claude.path), second });

    good(choose(env, programs, { agent: 'claude-code' }));
    expect(records(env)).toEqual({ claude: claudeValues(env, claude.path), second: undefined });
  });
});

describe('the note of an open choice for init', () => {
  function lifecycleFor(programs: StandIns, env: Record<string, string> = {}) {
    return createLifecycle({ runners: TABLE, env: () => ({ PATH: programs.path(), ...env }), cwd: () => homedir() });
  }

  it('is there after each init while no runner is set, and gone when one is set', () => {
    const env = createTestProject();
    const programs = standIns();
    const lifecycle = lifecycleFor(programs);
    const line = 'Lessons will use the first of Claude Code (Anthropic) or Codex (OpenAI) that is signed in.';

    for (let run = 0; run < 2; run += 1) {
      expect(lifecycle.install(env.project).ok).toBe(true);
      expect(lifecycle.openRunnerNote(env.project)).toBe(line);
    }
    programs.add('codex');
    lifecycle.install(env.project);

    expect(lifecycle.openRunnerNote(env.project)).toBeUndefined();
    expect(programs.starts()).toEqual([]);
  });

  it('lets init succeed and explains how to replace a Windows install that cannot be used', () => {
    const env = createTestProject();
    const lifecycle = lifecycleFor(standIns());
    const find = vi.spyOn(executable, 'locateProgram').mockImplementation((_, __, name) =>
      name === 'claude' ? curationErr('CURATION_LAUNCHER') : err('NOT_FOUND'));
    try {
      expect(lifecycle.install(env.project).ok).toBe(true);
      expect(lifecycle.missingRunnerNote(env.project)).toBe(
        'This install of Claude Code is not supported on Windows. Use the native install or npm under your home folder or Program Files. The lessons wait.',
      );
      expect(lifecycle.findCurator(env.project, 'claude-code')).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' },
        note: expect.stringContaining('not supported on Windows') });
    } finally {
      find.mockRestore();
    }
  });

  it('names only Claude Code in a managed init', () => {
    const env = createTestProject();
    const lifecycle = lifecycleFor(standIns('codex'), { [NAMES.consentFileEnv]: '/managed/consent.json' });

    lifecycle.install(env.project);

    expect(lifecycle.openRunnerNote(env.project)).toBe('Lessons will use Claude Code (Anthropic) when it is signed in.');
  });

  it('is absent for a project with no record', () => {
    expect(lifecycleFor(standIns()).openRunnerNote(createTestProject().project)).toBeUndefined();
  });
});

describe('the note of a set program that is gone', () => {
  const lifecycleFor = (programs: StandIns) =>
    createLifecycle({ runners: TABLE, env: () => ({ PATH: programs.path() }), cwd: () => homedir() });

  it('names the program of the runner, keeps its record and starts nothing', () => {
    const env = createTestProject();
    const programs = standIns('codex');
    good(install(env.project, depsFor(programs)));
    const before = records(env);
    programs.remove('codex');
    const lifecycle = lifecycleFor(programs);

    expect(lifecycle.install(env.project).ok).toBe(true);

    expect(lifecycle.missingRunnerNote(env.project))
      .toBe('Codex is not on the search path. The lessons wait. Correct your PATH, then run archive init again.');
    expect(records(env)).toEqual(before);
    expect(programs.starts()).toEqual([]);
  });

  it('reports an unsupported install only when the recorded Claude Code also cannot start', () => {
    const env = createTestProject();
    const programs = standIns('claude');
    const lifecycle = lifecycleFor(programs);
    good(install(env.project, depsFor(programs)));
    const before = records(env);
    const find = vi.spyOn(executable, 'locateProgram').mockReturnValue(curationErr('CURATION_LAUNCHER'));
    try {
      expect(lifecycle.missingRunnerNote(env.project, true)).toBeUndefined();
      programs.remove('claude');
      expect(lifecycle.install(env.project).ok).toBe(true);
      expect(records(env)).toEqual(before);
      expect(lifecycle.missingRunnerNote(env.project, true)).toContain('not supported on Windows');
      expect(lifecycle.missingRunnerNote(env.project)).toContain('The lessons wait.');
      expect(programs.starts()).toEqual([]);
    } finally {
      find.mockRestore();
    }
  });

  it('is absent while the program is on the search path, or while the recorded one can still start', () => {
    const env = createTestProject();
    const programs = standIns('codex');
    good(install(env.project, depsFor(programs)));

    expect(lifecycleFor(programs).missingRunnerNote(env.project)).toBeUndefined();
    expect(lifecycleFor(standIns()).missingRunnerNote(env.project)).toBeUndefined();
    expect(programs.starts()).toEqual([]);
  });

  it.each([
    ['no record', false],
    ['an open choice', true],
  ])('is absent with %s', (_, installed) => {
    const env = createTestProject();
    const lifecycle = lifecycleFor(standIns());
    if (installed) expect(lifecycle.install(env.project).ok).toBe(true);

    expect(lifecycle.missingRunnerNote(env.project)).toBeUndefined();
  });
});

describe('the writer transaction of the records', () => {
  /** Hold the writer lock of the store in another process, as a worker in its commit does. */
  async function locked<T>(env: TestProject, run: () => T): Promise<T> {
    const holder = spawn(process.execPath, [LOCK_PROCESS, join(env.curationDir, 'curation.db')], {
      stdio: ['pipe', 'pipe', 'ignore'], timeout: 30_000, killSignal: 'SIGKILL',
    });
    const closed = once(holder, 'close');
    try {
      // A holder that fails closes its output with no line, so the wait always ends.
      const first = await Promise.race([once(holder.stdout, 'data'), closed]);
      expect(String(first[0])).toBe('held\n');
      return run();
    } finally {
      holder.stdin.end();
      await closed;
    }
  }

  it('says that the store is busy and changes no record while another process writes, and changes it afterwards', async () => {
    const env = createTestProject();
    const programs = standIns('claude', 'codex');
    good(install(env.project, depsFor(programs)));
    const before = snapshot(env);

    expect(codeOf(await locked(env, () => choose(env, programs, { agent: 'codex' })))).toBe('LOCK_BUSY');
    expect(snapshot(env)).toEqual(before);

    expect(good(choose(env, programs, { agent: 'codex' }))).toEqual({ store: 'unchanged', record: 'written' });
  });

  it('keeps a choice that a worker makes between the plan and the write', () => {
    const env = createTestProject();
    const programs = standIns();
    // With no program there, the choice stays open.
    good(install(env.project, depsFor(programs)));
    programs.add('claude');
    const codex = programs.add('codex');
    let chosen: string | undefined;
    // The first path check is for the store, after the plan. Here a worker fixes Codex.
    const guardPath: typeof archive.guardPath = (...args) => {
      if (chosen === undefined) {
        const program = unwrap(executableIdentity(env.project, archive, codex.path));
        const record = encodeRunnerRecord({ kind: 'fixed', agent: 'codex', ...program });
        unwrap(archive.writeAnchorSibling(env.project, RUNNER_RECORD_NAME, record));
        chosen = textOf(recordPath(env, RUNNER_RECORD_NAME));
      }
      return archive.guardPath(...args);
    };

    const outcome = good(install(env.project, depsFor(programs, { archive: { ...archive, guardPath } })));

    expect(outcome).toEqual({ store: 'unchanged', record: 'unchanged' });
    expect(records(env)).toEqual({ claude: undefined, second: fixedValues(env, codex.path, 'codex') });
    expect(textOf(recordPath(env, RUNNER_RECORD_NAME))).toBe(chosen);
  });
});

describe('the end of curation and the records', () => {
  /** A project that a stop left with both records. */
  function withBoth(): { readonly env: TestProject; readonly programs: StandIns } {
    const env = createTestProject();
    const programs = standIns('codex');
    good(install(env.project, depsFor(programs)));
    unwrap(archive.writeAnchorSibling(env.project, INSTALL_RECORD_NAME, encodeInstallRecord({ path: '/a/b', dev: '1', ino: '2' })));
    return { env, programs };
  }

  it('keeps both records at uninstall', () => {
    const { env, programs } = withBoth();
    const { claude, second } = snapshot(env);

    good(uninstall(env.project, depsFor(programs)));

    expect(snapshot(env)).toMatchObject({ claude, second });
  });

  it('removes both records at purge', () => {
    const { env, programs } = withBoth();

    good(purgeCuration(env.project, { ...depsFor(programs), archive, children: failClosedChildren }));

    expect(records(env)).toEqual({ claude: undefined, second: undefined });
  });
});

it.each<[string, number, string, boolean]>([
  ['exit 1 and no one signed in', 1, '{"loggedIn":false,"authMethod":"none"}\n', true],
  ['exit 1 and a sign-in', 1, '{"loggedIn":true}', false],
  ['another exit code', 2, '{"loggedIn":false}', false],
  ['text that is not JSON', 1, 'Not logged in', false],
  ['a value that is no object', 1, 'false', false],
  ['null', 1, 'null', false],
  ['another type of the value', 1, '{"loggedIn":"false"}', false],
])('reads the status answer of Claude Code with %s as signed out: %s', (_title, exitCode, stdout, signedOut) => {
  expect(CLAUDE_CODE.choiceCheck?.args).toEqual(['auth', 'status']);
  expect(CLAUDE_CODE.choiceCheck?.signedOut(exitCode, stdout, '')).toBe(signedOut);
  expect(CLAUDE_CODE.signIn).toEqual({ by: 'answer' });
});

it('gives each row a name for a user, and never chooses Pi by itself', () => {
  expect(TABLE.map(row => [row.title, row.choiceCheck === null])).toEqual([
    ['Claude Code', false], ['Codex', false], ['Pi', true],
  ]);
  expect(TABLE[0]).toBe(CLAUDE_CODE);
});
