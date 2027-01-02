import { mkdtempSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ok } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { packBatch } from '../src/core/curator-io.js';
import type { PackedBatch } from '../src/core/curator-io.js';
import { toContractResult } from '../src/core/errors.js';
import type { ShellResult } from '../src/core/errors.js';
import { parseCuratorModel } from '../src/core/model.js';
import { RUNNER_RECORD_NAME } from '../src/core/runner-record.js';
import { CLAUDE_CODE } from '../src/core/runners.js';
import type { Runner } from '../src/core/runners.js';
import { locateProgram } from '../src/shell/executable.js';
import { git } from '../src/shell/git.js';
import { install } from '../src/shell/install.js';
import { setCuratorModel } from '../src/shell/model-config.js';
import { archive, noStages } from '../src/shell/ports.js';
import { runCurator } from '../src/shell/spawn.js';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { stoppedClock } from './fixtures/busy.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import type { TestProject } from './fixtures/env.js';
import { CODEX_ROW, TABLE, standIns } from './fixtures/stand-ins.js';
import type { StandIns } from './fixtures/stand-ins.js';

useHomeTrap();

const access = { archive, stages: noStages, busyMs: 500, clock: stoppedClock };

function good<T>(result: ShellResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

function batch(): PackedBatch {
  return good(packBatch({ mode: 'extract', items: [], entries: [] }));
}

function setup(): { readonly env: TestProject; readonly programs: StandIns } {
  const env = createTestProject();
  const programs = standIns('claude', 'codex');
  return { env, programs };
}

function choose(env: TestProject, programs: StandIns, agent: 'claude-code' | 'codex'): void {
  good(install(env.project, {
    archive, stages: noStages, git, now: () => 1_700_000_000_000, busyMs: 500, clock: stoppedClock,
    env: () => ({ PATH: programs.path() }), cwd: () => homedir(), runners: TABLE,
  }, { agent }));
}

const save = (env: TestProject, model: string): void => {
  good(setCuratorModel(env.project, unwrap(parseCuratorModel(model)), access));
};

/** The model that the call of `runner` names to its program, or undefined when it names none. */
async function modelOfCall(env: TestProject, programs: StandIns, runner: Runner): Promise<string | undefined> {
  const flag = runner.agent === 'claude-code' ? '--model' : '-m';
  const tmp = realpathSync(mkdtempSync(join(homedir(), 'tmp-')));
  const run = runCurator({ p: env.project, batch: batch(), checkLaunch: () => ok(undefined) }, {
    archive, runner, trusted: p => toContractResult(locateProgram(p, archive, runner.program, { PATH: programs.path() })),
    env: () => ({ PATH: programs.path(), HOME: homedir(), TMPDIR: tmp }), limits: { runMs: 10_000, killMs: 2_000 },
  });
  good(await run.result);
  const argv = programs.calls().findLast(([name, first]) => name === runner.program && first !== '--version' && first !== 'login');
  if (argv === undefined) throw new Error('The stand-in got no model call');
  const at = argv.indexOf(flag);
  return at < 0 ? undefined : argv[at + 1];
}

function savedRows(env: TestProject): unknown {
  const db = new DatabaseSync(join(env.curationDir, 'curation.db'), { readOnly: true });
  try {
    return db.prepare(`SELECT key, value FROM config WHERE key LIKE 'curator_model%' ORDER BY key`).all().map(row => ({ ...row }));
  } finally {
    db.close();
  }
}

describe('the saved model belongs to a runner', () => {
  it('keeps a saved Claude name away from Codex, which takes its default model', async () => {
    const { env, programs } = setup();
    choose(env, programs, 'claude-code');
    save(env, 'claude-saved');
    choose(env, programs, 'codex');

    expect(await modelOfCall(env, programs, CODEX_ROW)).toBe('gpt-6-luna');
  });

  it('keeps a saved Codex name away from Claude Code, which names no model', async () => {
    const { env, programs } = setup();
    choose(env, programs, 'codex');
    save(env, 'codex-saved');

    expect(await modelOfCall(env, programs, CODEX_ROW)).toBe('codex-saved');
    choose(env, programs, 'claude-code');
    expect(await modelOfCall(env, programs, CLAUDE_CODE)).toBeUndefined();
  });

  it('finds the name of a runner again after a change and back', async () => {
    const { env, programs } = setup();
    choose(env, programs, 'claude-code');
    save(env, 'claude-saved');
    choose(env, programs, 'codex');
    save(env, 'codex-saved');
    choose(env, programs, 'claude-code');

    expect(await modelOfCall(env, programs, CLAUDE_CODE)).toBe('claude-saved');
    choose(env, programs, 'codex');
    expect(await modelOfCall(env, programs, CODEX_ROW)).toBe('codex-saved');
    // Claude Code keeps the released key, so that an older version still reads it.
    expect(savedRows(env)).toEqual([
      { key: 'curator_model', value: 'claude-saved' }, { key: 'curator_model_codex', value: 'codex-saved' },
    ]);
  });

  it('writes the key of Claude Code while no runner is set', () => {
    const env = createTestProject();
    good(install(env.project, {
      archive, stages: noStages, git, now: () => 1_700_000_000_000, busyMs: 500, clock: stoppedClock,
      env: () => ({ PATH: standIns().path() }), cwd: () => homedir(), runners: TABLE,
    }));

    save(env, 'claude-saved');

    expect(savedRows(env)).toEqual([{ key: 'curator_model', value: 'claude-saved' }]);
  });

  it('refuses to save while the second record is damaged', () => {
    const { env, programs } = setup();
    choose(env, programs, 'codex');
    unwrap(archive.writeAnchorSibling(env.project, RUNNER_RECORD_NAME, new TextEncoder().encode('{')));

    const saved = setCuratorModel(env.project, unwrap(parseCuratorModel('codex-saved')), access);

    expect(saved).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
    expect(savedRows(env)).toEqual([]);
  });
});
