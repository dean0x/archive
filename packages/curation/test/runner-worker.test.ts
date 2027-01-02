import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import { describe, expect, it, vi } from 'vitest';
import { curationErr, toContractResult } from '../src/core/errors.js';
import { encodeInstallRecord, INSTALL_RECORD_NAME } from '../src/core/install.js';
import { RUNNER_RECORD_NAME, encodeRunnerRecord } from '../src/core/runner-record.js';
import type { RunnerAgent, RunnerRecord } from '../src/core/runner-record.js';
import { CLAUDE_CODE } from '../src/core/runners.js';
import { closeStore, openStore } from '../src/shell/db.js';
import * as executable from '../src/shell/executable.js';
import { commitPlan } from '../src/shell/store.js';
import { createWorkerDeps } from '../src/shell/worker.js';
import type { WorkerDeps, WorkerOutcome } from '../src/shell/worker.js';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { put } from './fixtures/curation-store.js';
import { useHomeTrap } from './fixtures/env.js';
import { CODEX_ROW, PI_ROW, TABLE, standIns } from './fixtures/stand-ins.js';
import type { ProgramName, StandIns } from './fixtures/stand-ins.js';
import { DAY, LIMIT, T0, createRig, good, startEnv } from './fixtures/worker-rig.js';
import type { Rig } from './fixtures/worker-rig.js';

useHomeTrap();

/** A rig whose project has no record of any runner. */
const bareRig = (): Rig => createRig({ runner: false });

function writeRecord(rig: Rig, name: string, bytes: Uint8Array): void {
  unwrap(rig.tap.archive.writeAnchorSibling(rig.project.project, name, bytes));
}

const recordPath = (rig: Rig, name: string): string => join(rig.project.root, NAMES.gitDir, name);

function recordText(rig: Rig, name: string): string | undefined {
  return existsSync(recordPath(rig, name)) ? readFileSync(recordPath(rig, name), 'utf8') : undefined;
}

const textOf = (record: RunnerRecord): string => Buffer.from(encodeRunnerRecord(record)).toString();

/** A project with the open choice of these names. */
function openRig(...names: readonly RunnerAgent[]): Rig {
  const rig = bareRig();
  writeRecord(rig, RUNNER_RECORD_NAME, encodeRunnerRecord({ kind: 'open', names }));
  return rig;
}

const identityOf = (rig: Rig, programs: StandIns, name: ProgramName) =>
  unwrap(toContractResult(executable.locateProgram(rig.project.project, rig.tap.archive, name, { PATH: programs.path() })));

/** A project whose fixed runner is Codex or Pi, with its stand-in. */
function fixedRig(programs: StandIns, agent: 'codex' | 'pi', provider?: string): Rig {
  const rig = bareRig();
  writeRecord(rig, RUNNER_RECORD_NAME, encodeRunnerRecord({
    kind: 'fixed', agent, ...identityOf(rig, programs, agent), ...(provider === undefined ? {} : { provider }),
  }));
  return rig;
}

/** One run with the curator of a production run, and the stand-ins as the only programs. */
function run(rig: Rig, programs: StandIns, over: Partial<WorkerDeps> = {}): Promise<WorkerOutcome> {
  const tmp = realpathSync(mkdtempSync(join(homedir(), 'tmp-')));
  const env = () => ({ ...startEnv(rig.project), PATH: programs.path(), HOME: homedir(), TMPDIR: tmp });
  return rig.go({ env, runners: TABLE, curator: createWorkerDeps({ archive: rig.tap.archive, env }).curator, ...over });
}

const startedNames = (programs: StandIns): readonly string[] => [...new Set(programs.calls().map(([name]) => name!))];
const asked = (programs: StandIns): readonly string[] =>
  programs.starts().filter(start => start === 'claude auth' || start === 'codex login');

const delivered = (rig: Rig): number =>
  rig.raw(db => Number(db.prepare('SELECT count(*) AS n FROM cursors').get()?.['n']));
const usedSlots = (rig: Rig): number =>
  rig.raw(db => Number(db.prepare(`SELECT count(*) AS n FROM slots WHERE state <> 'freed'`).get()?.['n']));

describe('a worker with the open choice', () => {
  it('takes the first name that is signed in, writes it and goes on in the same run', async () => {
    const programs = standIns('claude', 'codex');
    const rig = openRig('claude-code', 'codex');
    rig.seed(2, 3);

    expect(await run(rig, programs)).toMatchObject({ status: 'committed', mode: 'extract' });

    const claude = identityOf(rig, programs, 'claude');
    expect(recordText(rig, INSTALL_RECORD_NAME)).toBe(Buffer.from(encodeInstallRecord(claude)).toString());
    expect(recordText(rig, RUNNER_RECORD_NAME)).toBeUndefined();
    expect(startedNames(programs)).toEqual(['claude']);
    expect(asked(programs)).toEqual(['claude auth']);
  });

  it('asks nobody again at the next run', async () => {
    const programs = standIns('claude', 'codex');
    const rig = openRig('claude-code', 'codex');
    rig.seed(2, 3);
    await run(rig, programs);
    rig.advance(60 * 60 * 1000);
    rig.seed(2, 3, 'Keep this rule too');

    expect(await run(rig, programs)).toMatchObject({ status: 'committed' });
    expect(asked(programs)).toEqual(['claude auth']);
  });

  it.each(['signed out', 'not there'])('passes a first name that is %s, and takes the next', async kind => {
    const programs = standIns('claude', 'codex');
    if (kind === 'signed out') programs.add('claude', { status: 'out' });
    else programs.remove('claude');
    const rig = openRig('claude-code', 'codex');
    rig.seed(2, 3);

    expect(await run(rig, programs)).toMatchObject({ status: 'committed' });

    expect(recordText(rig, RUNNER_RECORD_NAME)).toBe(textOf({ kind: 'fixed', agent: 'codex', ...identityOf(rig, programs, 'codex') }));
    expect(recordText(rig, INSTALL_RECORD_NAME)).toBeUndefined();
    // Codex is asked for the choice, and once more before its model call.
    expect(asked(programs)).toEqual([...(kind === 'signed out' ? ['claude auth'] : []), 'codex login', 'codex login']);
    expect(programs.starts().filter(start => start.startsWith('claude'))).toEqual(kind === 'signed out' ? ['claude auth'] : []);
  });

  it('chooses none when no name is signed in, and leaves the job as it was', async () => {
    const programs = standIns('claude', 'codex');
    programs.add('claude', { status: 'out' });
    programs.add('codex', { status: 'out' });
    const rig = openRig('claude-code', 'codex');
    rig.seed(2, 3);
    const before = recordText(rig, RUNNER_RECORD_NAME);

    expect(await run(rig, programs)).toEqual({ status: 'idle', reason: 'no-runner', deltas: 0, parked: false, feedbackSent: 0 });

    expect(recordText(rig, RUNNER_RECORD_NAME)).toBe(before);
    expect(recordText(rig, INSTALL_RECORD_NAME)).toBeUndefined();
    expect(rig.tap.calls.readEvents).toBe(0);
    expect(delivered(rig)).toBe(0);
    expect(usedSlots(rig)).toBe(0);
    expect(rig.snapshot().budgets).toMatchObject({ failureCount: 0, backoffUntilMs: 0 });
    expect(rig.errorCodes()).toEqual([]);

    // The same events go to the runner that is signed in later.
    programs.add('codex');
    rig.advance(60 * 60 * 1000);
    expect(await run(rig, programs)).toMatchObject({ status: 'committed', mode: 'extract' });
  });

  it('waits without a charge when only an unsupported Windows install is present', async () => {
    const programs = standIns();
    const rig = openRig('claude-code');
    rig.seed(2, 3);
    const before = recordText(rig, RUNNER_RECORD_NAME);
    const find = vi.spyOn(executable, 'locateProgram').mockReturnValue(curationErr('CURATION_LAUNCHER'));
    try {
      expect(await run(rig, programs)).toMatchObject({ status: 'idle', reason: 'no-runner' });
      expect(recordText(rig, RUNNER_RECORD_NAME)).toBe(before);
      expect(programs.starts()).toEqual([]);
      expect(usedSlots(rig)).toBe(0);
      expect(rig.errorCodes()).toEqual([]);
    } finally {
      find.mockRestore();
    }
  });

  it('ends the choice at the first answer that it can not read', async () => {
    const programs = standIns('claude', 'codex');
    programs.add('claude', { status: 'odd' });
    const rig = openRig('claude-code', 'codex');
    rig.seed(2, 3);

    expect(await run(rig, programs)).toMatchObject({ status: 'idle', reason: 'no-runner' });

    expect(programs.starts()).toEqual(['claude auth']);
    expect(rig.errorCodes()).toEqual(['IO_ERROR']);
    expect(rig.errorText()).not.toContain('synthetic-account');
    expect(recordText(rig, INSTALL_RECORD_NAME)).toBeUndefined();
  });

  it('ends the choice at a first program that is not safe, and starts no program', async () => {
    const programs = standIns('codex');
    chmodSync(programs.add('claude').path, 0o775);
    const rig = openRig('claude-code', 'codex');
    rig.seed(2, 3);
    const before = recordText(rig, RUNNER_RECORD_NAME);

    expect(await run(rig, programs)).toMatchObject({ status: 'idle', reason: 'no-runner' });

    expect(rig.errorCodes()).toEqual(['UNTRUSTED_FILE']);
    expect(programs.starts()).toEqual([]);
    expect(recordText(rig, RUNNER_RECORD_NAME)).toBe(before);
    expect(recordText(rig, INSTALL_RECORD_NAME)).toBeUndefined();
  });

  it('asks neither a name with no row nor a program that has no status command', async () => {
    const programs = standIns('codex', 'pi');
    const rig = openRig('pi', 'codex');
    rig.seed(2, 3);

    expect(await run(rig, programs, { runners: [CLAUDE_CODE, PI_ROW] })).toMatchObject({ reason: 'no-runner' });
    expect(programs.starts()).toEqual([]);
    rig.advance(60 * 60 * 1000);

    expect(await run(rig, programs)).toMatchObject({ status: 'committed' });
    expect(startedNames(programs)).toEqual(['codex']);
  });

  it('starts nothing for a project with no record at all', async () => {
    const programs = standIns('claude', 'codex');
    const rig = bareRig();
    rig.seed(2, 3);

    expect(await run(rig, programs)).toMatchObject({ status: 'idle', reason: 'no-runner' });

    expect(programs.starts()).toEqual([]);
    expect(rig.tap.calls.readEvents).toBe(0);
    expect(rig.errorCodes()).toEqual([]);
  });

  it('writes nothing when the records change while a program is asked', async () => {
    const programs = standIns('claude');
    const rig = openRig('claude-code', 'codex');
    const changed = textOf({ kind: 'open', names: ['codex'] });
    programs.add('claude', { writes: { file: recordPath(rig, RUNNER_RECORD_NAME), text: changed } });
    rig.seed(2, 3);

    expect(await run(rig, programs)).toMatchObject({ status: 'stale', reason: 'CURATION_STALE' });

    expect(recordText(rig, INSTALL_RECORD_NAME)).toBeUndefined();
    expect(recordText(rig, RUNNER_RECORD_NAME)).toBe(changed);
    expect(programs.starts()).toEqual(['claude auth']);
  });

  it('keeps a due review due while no runner is chosen', async () => {
    const programs = standIns('codex');
    programs.add('codex', { status: 'out' });
    const rig = openRig('codex');
    const store = good(openStore(rig.project.project, { deadline: LIMIT }));
    try {
      good(commitPlan(store, {
        nowMs: T0 - 7 * DAY, guard: { generation: 1 }, items: [put('review', 'lesson', 'Review this note.')],
      }, LIMIT));
    } finally {
      closeStore(store);
    }

    expect(await run(rig, programs)).toMatchObject({ status: 'idle', reason: 'no-runner' });

    // Maintenance and the review have separate clocks. The due review waits for a runner.
    expect(rig.snapshot().budgets).toMatchObject({ maintenanceMs: T0, lastReviewMs: null, reviewDue: true });
  });
});

describe('a worker with a fixed runner', () => {
  it.each<readonly [string, string, (programs: StandIns) => void]>([
    ['signed out', 'CURATION_SIGNED_OUT', programs => { programs.add('codex', { status: 'out' }); }],
    ['missing', 'NOT_FOUND', programs => { programs.remove('codex'); }],
    ['too old', 'CURATION_VERSION', programs => { programs.add('codex', { version: 'codex-cli 0.1.0' }); }],
  ])('waits when Codex is %s, and starts no other program', async (_kind, code, fault) => {
    const programs = standIns('claude', 'codex');
    const rig = fixedRig(programs, 'codex');
    const before = recordText(rig, RUNNER_RECORD_NAME);
    fault(programs);
    rig.seed(2, 3);

    expect(await run(rig, programs)).toMatchObject({ status: 'failed', reason: code });

    expect(rig.snapshot().budgets).toMatchObject({ failureCount: 1 });
    expect(rig.snapshot().budgets.backoffUntilMs).toBeGreaterThan(T0);
    expect(programs.starts().filter(start => !start.startsWith('codex'))).toEqual([]);
    expect(recordText(rig, RUNNER_RECORD_NAME)).toBe(before);
    expect(delivered(rig)).toBe(0);
  });

  it('starts nothing for a runner that has no row, and waits with the version code', async () => {
    const programs = standIns('claude', 'pi');
    const rig = fixedRig(programs, 'pi', 'synthetic-provider');
    rig.seed(2, 3);

    expect(await run(rig, programs, { runners: [CLAUDE_CODE, CODEX_ROW] })).toMatchObject({ reason: 'CURATION_VERSION' });

    expect(programs.starts()).toEqual([]);
  });

  it('gives the curator the row, the record check and the provider of its runner', async () => {
    const programs = standIns('claude', 'pi');
    const rig = fixedRig(programs, 'pi', 'synthetic-provider');
    rig.seed(2, 3);
    const given: Array<Parameters<WorkerDeps['curator']>[1]> = [];

    await run(rig, programs, {
      curator: (request, bound) => {
        given.push(bound);
        return rig.deps().curator(request, bound);
      },
    });

    expect(given).toHaveLength(1);
    expect(given[0]).toMatchObject({ runner: PI_ROW, provider: 'synthetic-provider' });
    expect(unwrap(given[0]!.trusted(rig.project.project)).path).toBe(identityOf(rig, programs, 'pi').path);
  });
});
