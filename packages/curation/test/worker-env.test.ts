import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import type { LaunchRequest } from '../src/shell/hooks.js';
import { install } from '../src/shell/install.js';
import { git } from '../src/shell/git.js';
import { archive, noStages } from '../src/shell/ports.js';
import { createWorkerDeps } from '../src/shell/worker.js';
import { stoppedClock } from './fixtures/busy.js';
import { makeRig, setPublished, writeIndex } from './fixtures/hook-rig.js';
import { TABLE, standIns } from './fixtures/stand-ins.js';
import type { StandIns } from './fixtures/stand-ins.js';
import { createRig } from './fixtures/worker-rig.js';

// The whole way of a folder variable: the environment of a hook, the environment of the worker that the hook starts,
// and the environment of each program that the worker starts. Every program is a stand-in.

const HOUR = 3_600_000;
const scratch = (name: string): string => realpathSync(mkdtempSync(join(homedir(), name)));

/** One hook call in a project with a fixed runner, then one run of the worker with what the hook handed on. */
async function throughHook(programs: StandIns, agent: string, hookEnv: Readonly<Record<string, string>>) {
  const rig = createRig({ runner: false });
  const installed = install(rig.project.project, {
    archive, stages: noStages, git, env: () => ({ PATH: programs.path() }), cwd: () => homedir(), runners: TABLE,
    now: () => 1_700_000_000_000, busyMs: 500, clock: stoppedClock,
  }, { agent });
  expect(installed.ok).toBe(true);
  const launched: LaunchRequest[] = [];
  const hook = makeRig({
    project: rig.project, installed: false, store: false, env: hookEnv,
    launch: request => {
      launched.push(request);
      return { ok: true, value: undefined };
    },
  });
  writeIndex(rig.project);
  setPublished(rig.project, 0);
  hook.call('SessionEnd');
  expect(launched).toHaveLength(1);
  const handed = (launched[0] as LaunchRequest).env;

  const env = () => handed;
  rig.advance(12 * HOUR);
  rig.seed(2, 3, 'Remember the invented rule');
  await rig.go({ env, runners: TABLE, curator: createWorkerDeps({ archive: rig.tap.archive, env }).curator });
  return { handed, started: programs.environments() };
}

describe('the folder of Codex on the way from a hook to the program of the lessons', () => {
  it('is the same for the sign-in check and for the model call of Codex', async () => {
    const programs = standIns('claude', 'codex');
    const folder = scratch('codex-home-');
    const tmp = scratch('tmp-');
    mkdirSync(join(folder, 'keep'));

    const { handed, started } = await throughHook(programs, 'codex', {
      PATH: programs.path(), HOME: homedir(), TMPDIR: tmp, [NAMES.codexHomeEnv]: folder,
    });

    expect(handed[NAMES.codexHomeEnv]).toBe(folder);
    const seen = new Map(started.map(([name, env]) => [name, env[NAMES.codexHomeEnv]]));
    expect([seen.get('codex login'), seen.get('codex exec')]).toEqual([folder, folder]);
  });

  it('does not reach the model call of Claude Code', async () => {
    const programs = standIns('claude', 'codex');
    const folder = scratch('codex-home-');

    const { started } = await throughHook(programs, 'claude-code', {
      PATH: programs.path(), HOME: homedir(), TMPDIR: scratch('tmp-'), [NAMES.codexHomeEnv]: folder,
    });

    expect(started.length).toBeGreaterThan(0);
    expect(started.filter(([, env]) => NAMES.codexHomeEnv in env)).toEqual([]);
  });

  it('comes with no key, token or address of the environment of the hook', async () => {
    const programs = standIns('codex');
    const private_ = {
      OPENAI_API_KEY: 'synthetic-key', CODEX_API_KEY: 'synthetic-key', OPENAI_BASE_URL: 'http://synthetic.invalid',
      CODEX_ACCESS_TOKEN: 'synthetic-token', ANTHROPIC_API_KEY: 'synthetic-key',
    };

    const { handed, started } = await throughHook(programs, 'codex', {
      PATH: programs.path(), HOME: homedir(), TMPDIR: scratch('tmp-'), [NAMES.codexHomeEnv]: scratch('codex-home-'),
      ...private_,
    });

    const names = new Set([...Object.keys(handed), ...started.flatMap(([, env]) => Object.keys(env))]);
    expect(Object.keys(private_).filter(name => names.has(name))).toEqual([]);
  });
});
