import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NAMES } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { INSTALL_RECORD_NAME } from '../src/core/install.js';
import { formatStatus } from '../src/core/report.js';
import type { InstalledStatus } from '../src/core/report.js';
import { RUNNER_RECORD_NAME, encodeRunnerRecord } from '../src/core/runner-record.js';
import { CLAUDE_CODE } from '../src/core/runners.js';
import { statusCommand } from '../src/shell/commands.js';
import { git } from '../src/shell/git.js';
import { install } from '../src/shell/install.js';
import type { InstallDeps, RunnerChoice } from '../src/shell/install.js';
import { createLifecycle } from '../src/shell/lifecycle.js';
import { archive, noStages } from '../src/shell/ports.js';
import { createWorkerDeps } from '../src/shell/worker.js';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { stoppedClock } from './fixtures/busy.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import type { TestProject } from './fixtures/env.js';
import { TABLE, standIns } from './fixtures/stand-ins.js';
import type { StandIns } from './fixtures/stand-ins.js';
import { createRig, good, startEnv } from './fixtures/worker-rig.js';
import type { Rig } from './fixtures/worker-rig.js';

useHomeTrap();

const HOUR = 60 * 60 * 1000;

function depsFor(programs: StandIns, over: Partial<InstallDeps> = {}): InstallDeps {
  return {
    archive, stages: noStages, git, now: () => 1_700_000_000_000, busyMs: 500, clock: stoppedClock,
    env: () => ({ PATH: programs.path() }), cwd: () => homedir(), runners: TABLE, ...over,
  };
}

function installed(programs: StandIns, choice?: RunnerChoice): TestProject {
  const env = createTestProject();
  good(install(env.project, depsFor(programs), choice));
  return env;
}

function statusOf(env: TestProject, runners = TABLE): InstalledStatus {
  const report = good(statusCommand.run(env.project, {}, { runners }));
  if (!report.installed) throw new Error('The project has no store');
  return report;
}

/** The same project after its record says that it is managed. */
function managedEnv(env: TestProject): TestProject {
  const path = join(env.root, NAMES.dataDir, NAMES.project);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')) as object, managed: true }));
  return { ...env, project: unwrap(archive.checkActiveProject(env.root)) };
}

/** The lines of `status` about the runner. */
const linesOf = (env: TestProject, runners = TABLE): readonly string[] =>
  formatStatus(statusOf(env, runners)).split('\n').filter(line => /^curator:|^The lessons wait:/u.test(line));

/** A rig with a fixed runner, Codex by default, and a worker run of the production curator. */
function fixedRig(programs: StandIns, agent = 'codex'): { readonly rig: Rig; readonly run: () => Promise<unknown> } {
  const rig = createRig({ runner: false });
  good(install(rig.project.project, depsFor(programs), { agent }));
  const tmp = realpathSync(mkdtempSync(join(homedir(), 'tmp-')));
  const env = () => ({ ...startEnv(rig.project), PATH: programs.path(), HOME: homedir(), TMPDIR: tmp });
  let batches = 0;
  const run = (): Promise<unknown> => {
    rig.advance(12 * HOUR);
    batches += 1;
    rig.seed(2, 3, `Remember rule ${batches}`);
    return rig.go({ env, runners: TABLE, curator: createWorkerDeps({ archive: rig.tap.archive, env }).curator });
  };
  return { rig, run };
}

function waitRow(env: TestProject, value: string): void {
  const db = new DatabaseSync(join(env.curationDir, 'curation.db'));
  try {
    db.prepare(`INSERT OR REPLACE INTO config (key, value) VALUES ('curator_runner_wait', ?)`).run(value);
  } finally {
    db.close();
  }
}

const SIGNED_OUT = 'The lessons wait: Codex (OpenAI) is not signed in.';

describe('the runner in status', () => {
  it.each<readonly [string, RunnerChoice, string]>([
    ['claude', { agent: 'claude-code' }, 'curator: Claude Code (Anthropic)'],
    ['codex', { agent: 'codex' }, 'curator: Codex (OpenAI)'],
    ['pi', { agent: 'pi', provider: 'synthetic-provider' }, 'curator: Pi (Earendil Works), provider synthetic-provider'],
  ])('names the fixed runner %s with its company, and starts no program', (_name, choice, line) => {
    const programs = standIns('claude', 'codex', 'pi');
    const env = installed(programs, choice);

    expect(linesOf(env)).toEqual([line]);
    expect(statusOf(env).curator).toMatchObject({ state: 'fixed', agent: choice.agent, waitCode: null });
    expect(programs.starts()).toEqual([]);
  });

  it('names the programs that the lessons wait for while no runner is set', () => {
    const env = installed(standIns());

    expect(linesOf(env)).toEqual([
      'curator: none yet. Lessons wait for Claude Code (Anthropic) or Codex (OpenAI) to be signed in.',
    ]);
    expect(statusOf(env).curator).toEqual({
      state: 'open', runners: [
        { agent: 'claude-code', title: 'Claude Code', company: 'Anthropic' },
        { agent: 'codex', title: 'Codex', company: 'OpenAI' },
      ],
    });
  });

  it('says that no curator is set for a project with no record, and names init', () => {
    const env = installed(standIns('claude'));
    unwrap(archive.removeAnchorSibling(env.project, INSTALL_RECORD_NAME));

    expect(linesOf(env)).toEqual(['curator: no curator is set. Run archive init.']);
    expect(statusOf(env).curator).toEqual({ state: 'none' });
  });

  it('names no init in a managed project, where it is refused', () => {
    const env = installed(standIns('claude'));
    unwrap(archive.removeAnchorSibling(env.project, INSTALL_RECORD_NAME));
    const managed = managedEnv(env);

    expect(linesOf(managed)).toEqual(['curator: no curator is set']);
    expect(statusOf(managed).curator).toEqual({ state: 'none', managed: true });
  });

  it('gives the line of no curator for an open choice with no name that has a row', () => {
    const env = installed(standIns());

    expect(linesOf(env, [])).toEqual(['curator: no curator is set. Run archive init.']);
    expect(statusOf(env, []).curator).toEqual({ state: 'open', runners: [] });
    expect(linesOf(managedEnv(env), [])).toEqual(['curator: no curator is set']);
  });

  it('gives the name of an agent that has no row here, and the command that sets one that works', () => {
    const env = installed(standIns('codex'), { agent: 'codex' });

    expect(linesOf(env, [CLAUDE_CODE])).toEqual([
      'curator: codex. This version can not use it. Run archive init --curator claude-code.',
    ]);
  });

  it('names no command in a managed project', () => {
    const env = installed(standIns('claude'));

    expect(linesOf(managedEnv(env), [])).toEqual(['curator: claude-code']);
  });

  it('gives the code of a damaged record and still reports', () => {
    const env = installed(standIns('claude'));
    unwrap(archive.writeAnchorSibling(env.project, RUNNER_RECORD_NAME, new TextEncoder().encode('{')));

    expect(linesOf(env)).toEqual(['curator: UNTRUSTED_FILE. Run archive doctor.']);
    expect(statusOf(env).curator).toEqual({ state: 'unreadable', code: 'UNTRUSTED_FILE' });
  });
});

describe('the reason why the lessons wait', () => {
  it('says that the runner is not signed in, until a good commit', async () => {
    const programs = standIns('claude', 'codex');
    const { rig, run } = fixedRig(programs);
    programs.add('codex', { status: 'out' });

    await run();
    expect(linesOf(rig.project)).toEqual(['curator: Codex (OpenAI)', SIGNED_OUT]);
    expect(statusOf(rig.project).curator).toMatchObject({ waitCode: 'CURATION_SIGNED_OUT' });

    programs.add('codex');
    expect(await run()).toMatchObject({ status: 'committed' });
    expect(linesOf(rig.project)).toEqual(['curator: Codex (OpenAI)']);
  });

  it.each<readonly [string, string, (programs: StandIns) => void]>([
    ['missing', 'NOT_FOUND', programs => { programs.remove('codex'); }],
    ['too old', 'CURATION_VERSION', programs => { programs.add('codex', { version: 'codex-cli 0.1.0' }); }],
  ])('gives the code when the runner is %s', async (_kind, code, fault) => {
    const programs = standIns('codex');
    const { rig, run } = fixedRig(programs);
    fault(programs);

    await run();

    expect(linesOf(rig.project)).toEqual(['curator: Codex (OpenAI)', `The lessons wait: ${code}. Run archive doctor.`]);
  });

  it('gives the code when the runner is at its usage limit', async () => {
    const programs = standIns('claude');
    const { rig, run } = fixedRig(programs, 'claude-code');
    programs.add('claude', { fails: 'Claude usage limit reached' });

    await run();

    expect(linesOf(rig.project)).toEqual([
      'curator: Claude Code (Anthropic)', 'The lessons wait: CURATION_USAGE_LIMIT. Run archive doctor.',
    ]);
  });

  it('goes when `init` sets another runner, and stays when it keeps the runner', async () => {
    const programs = standIns('claude', 'codex');
    const { rig, run } = fixedRig(programs);
    programs.add('codex', { status: 'out' });
    await run();

    good(install(rig.project.project, depsFor(programs), { agent: 'codex' }));
    expect(linesOf(rig.project)).toEqual(['curator: Codex (OpenAI)', SIGNED_OUT]);

    good(install(rig.project.project, depsFor(programs), { agent: 'claude-code' }));
    good(install(rig.project.project, depsFor(programs), { agent: 'codex' }));
    expect(linesOf(rig.project)).toEqual(['curator: Codex (OpenAI)']);
  });

  it('goes when the worker chooses a runner', async () => {
    const programs = standIns('codex');
    const env = installed(standIns());
    waitRow(env, 'CURATION_SIGNED_OUT');
    const rig = createRig({ runner: false });
    unwrap(rig.tap.archive.writeAnchorSibling(
      rig.project.project, RUNNER_RECORD_NAME, encodeRunnerRecord({ kind: 'open', names: ['codex'] })));
    waitRow(rig.project, 'CURATION_SIGNED_OUT');
    const workerEnv = () => ({ ...startEnv(rig.project), PATH: programs.path(), HOME: homedir() });

    await rig.go({ env: workerEnv, runners: TABLE });

    expect(linesOf(rig.project)).toEqual(['curator: Codex (OpenAI)']);
    expect(linesOf(env)).toContain('curator: none yet. Lessons wait for Claude Code (Anthropic) or Codex (OpenAI) to be signed in.');
  });

  it('shows nothing for a stored value that is not a code', () => {
    const env = installed(standIns('codex'), { agent: 'codex' });
    waitRow(env, 'synthetic text\n');

    expect(linesOf(env)).toEqual(['curator: Codex (OpenAI)']);
    expect(statusOf(env).curator).toMatchObject({ waitCode: null });
  });
});

describe('the program of the runner in doctor', () => {
  async function doctorOf(env: TestProject, programs: StandIns, runners = TABLE) {
    const tmp = realpathSync(mkdtempSync(join(homedir(), 'tmp-')));
    const lifecycle = createLifecycle({
      runners, cwd: () => env.root,
      env: () => ({ PATH: programs.path(), HOME: homedir(), TMPDIR: tmp, [NAMES.claudeProjectDirEnv]: env.root }),
    });
    return unwrap(await lifecycle.doctor(env.project));
  }

  it('checks the record and the version of a fixed Codex, with no sign-in question', async () => {
    const programs = standIns('claude', 'codex');
    const env = installed(programs, { agent: 'codex' });

    expect(await doctorOf(env, programs)).toMatchObject({
      setup: 'ok', executable: { check: 'ok', version: '0.180.0', versionCheck: 'ok' }, answerForm: 'structured',
    });
    expect(programs.starts()).toEqual(['codex --version']);
  });

  it('gives the version code for a Codex that is too old', async () => {
    const programs = standIns('codex');
    const env = installed(programs, { agent: 'codex' });
    programs.add('codex', { version: 'codex-cli 0.1.0' });

    expect(await doctorOf(env, programs)).toMatchObject({ setup: 'CURATION_VERSION', executable: { version: '0.1.0' } });
  });

  it('starts nothing for a runner with no row', async () => {
    const programs = standIns('codex');
    const env = installed(programs, { agent: 'codex' });

    expect(await doctorOf(env, programs, [CLAUDE_CODE])).toMatchObject({
      setup: 'CURATION_VERSION', executable: { check: 'ok', version: null, versionCheck: 'skipped' },
    });
    expect(programs.starts()).toEqual([]);
  });

  it('is ok while the choice of a stand-alone project is open, with the executable part as before', async () => {
    const programs = standIns();
    const env = installed(programs);

    expect(await doctorOf(env, programs)).toMatchObject({
      setup: 'ok', executable: { check: 'NOT_FOUND', version: null, versionCheck: 'skipped' }, answerForm: null,
      runner: { state: 'open', runners: [{ agent: 'claude-code' }, { agent: 'codex' }] },
    });
  });

  it('is as before for an open choice in a managed project, and with no runner at all', async () => {
    const programs = standIns();
    const env = installed(programs);

    expect(await doctorOf(managedEnv(env), programs)).toMatchObject({ setup: 'NOT_FOUND', runner: { state: 'open', managed: true } });

    unwrap(archive.removeAnchorSibling(env.project, RUNNER_RECORD_NAME));
    expect(await doctorOf(env, programs)).toMatchObject({ setup: 'NOT_FOUND', runner: { state: 'none' } });
  });

  it('keeps the check of the store first while the choice is open', async () => {
    const programs = standIns();
    const env = installed(programs);
    rmSync(join(env.curationDir, 'curation.db'));

    expect(await doctorOf(env, programs)).toMatchObject({ setup: 'CURATION_STORE_MISSING' });
  });

  it('gives the fixed runner with the kept reason of its last try', async () => {
    const programs = standIns('codex');
    const env = installed(programs, { agent: 'codex' });
    waitRow(env, 'CURATION_SIGNED_OUT');

    expect(await doctorOf(env, programs)).toMatchObject(
      { runner: { state: 'fixed', agent: 'codex', waitCode: 'CURATION_SIGNED_OUT' } });
  });

  it('gives the code of a damaged second record', async () => {
    const programs = standIns('claude');
    const env = installed(programs);
    unwrap(archive.writeAnchorSibling(env.project, RUNNER_RECORD_NAME, new TextEncoder().encode('{')));

    const report = await doctorOf(env, programs);

    expect(report.executable).toEqual({ check: 'UNTRUSTED_FILE', version: null, versionCheck: 'skipped' });
    expect(programs.starts()).toEqual([]);
  });
});
