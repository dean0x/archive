// No program from a folder of the project: the root and each linked worktree, by the folder on disk. The programs are
// stand-ins, and each stand-in in a folder of the project keeps a list of its own starts.
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { NAMES, err } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { INSTALL_RECORD_NAME } from '../src/core/install.js';
import { RUNNER_RECORD_NAME, encodeRunnerRecord } from '../src/core/runner-record.js';
import { createLifecycle } from '../src/shell/lifecycle.js';
import type { Lifecycle, LifecycleOptions } from '../src/shell/lifecycle.js';
import { archive } from '../src/shell/ports.js';
import type { ArchivePort } from '../src/shell/ports.js';
import { createWorkerDeps } from '../src/shell/worker.js';
import type { WorkerOutcome } from '../src/shell/worker.js';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { runGit } from '../../../tests/helpers/git.js';
import { useHomeTrap } from './fixtures/env.js';
import { TABLE, standIns } from './fixtures/stand-ins.js';
import type { StandIns } from './fixtures/stand-ins.js';
import { createRig, startEnv } from './fixtures/worker-rig.js';
import type { Rig, RigOptions } from './fixtures/worker-rig.js';

useHomeTrap();

const privateFolder = (prefix: string): string => realpathSync(mkdtempSync(join(homedir(), prefix)));

/** A linked worktree of the project, outside its root. */
function linkedWorktree(rig: Rig): string {
  const folder = join(privateFolder('linked-'), 'tree');
  runGit(rig.project.root, ['commit', '--allow-empty', '-m', 'fixture']);
  runGit(rig.project.root, ['worktree', 'add', '--detach', folder]);
  return folder;
}

interface Planted {
  readonly dir: string;
  readonly path: string;
  readonly started: () => boolean;
}

/** A copy of the stand-in `claude` in `node_modules/.bin` of a folder. */
function plant(folder: string, programs: StandIns): Planted {
  const dir = join(folder, 'node_modules', '.bin');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'claude');
  copyFileSync(programs.add('claude').path, path);
  chmodSync(path, 0o755);
  const log = join(dir, 'started');
  writeFileSync(join(dir, 'mode.json'), JSON.stringify({ log }));
  return { dir, path, started: () => existsSync(log) };
}

/** A project whose choice of the program is open. */
function openRig(options: RigOptions = {}): Rig {
  const rig = createRig({ ...options, runner: false });
  unwrap(archive.writeAnchorSibling(
    rig.project.project, RUNNER_RECORD_NAME, encodeRunnerRecord({ kind: 'open', names: ['claude-code'] })));
  return rig;
}

const recordText = (rig: Rig, name: string): string | undefined => {
  const path = join(rig.project.root, NAMES.gitDir, name);
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
};

/** One run with the deps of a production run, and these folders as the search path. */
function run(rig: Rig, searchPath: string, more: Readonly<Record<string, string>> = {}): Promise<WorkerOutcome> {
  const env = () => ({
    ...startEnv(rig.project), PATH: searchPath, HOME: homedir(), TMPDIR: privateFolder('tmp-'), ...more,
  });
  const production = createWorkerDeps({ archive: rig.tap.archive, env });
  return rig.go({ env, runners: TABLE, archive: production.archive, curator: production.curator });
}

const noAnswer: Partial<ArchivePort> = { projectFolders: () => err('GIT_FAILED') };

/** A lifecycle with this search path, and the number of times that it asked for the folders of the project. */
function commandWith(searchPath: string, options: LifecycleOptions & { readonly folders?: ArchivePort['projectFolders'] } = {}) {
  const asked: string[] = [];
  const folders = options.folders ?? archive.projectFolders;
  const lifecycle: Lifecycle = createLifecycle({
    ...options, env: () => ({ PATH: searchPath }), cwd: () => homedir(),
    archive: { ...archive, projectFolders: root => (asked.push(root), folders(root)) },
  });
  return { lifecycle, asked: () => asked.length };
}

const foldsCase = (root: string): string | undefined => {
  const other = join(dirname(root), basename(root).toUpperCase());
  return existsSync(other) && statSync(other).ino === statSync(root).ino ? other : undefined;
};

describe('a program in a folder of the project is never chosen', () => {
  const ways: readonly (readonly [string, (rig: Rig, programs: StandIns) => readonly [string, Planted]])[] = [
    ['a linked worktree', (rig, programs) => {
      const planted = plant(linkedWorktree(rig), programs);
      return [planted.dir, planted];
    }],
    ['a link outside to a folder of a linked worktree', (rig, programs) => {
      const planted = plant(linkedWorktree(rig), programs);
      const link = join(privateFolder('link-'), 'bin');
      symlinkSync(planted.dir, link, 'dir');
      return [link, planted];
    }],
  ];

  it.each(ways)('passes over %s first on the search path, and takes the program outside', async (_name, arrange) => {
    const programs = standIns('claude');
    const rig = openRig();
    rig.seed(2, 3);
    const [first, planted] = arrange(rig, programs);
    const outside = programs.add('claude').path;

    expect(await run(rig, `${first}:${programs.path()}`)).toMatchObject({ status: 'committed' });

    expect(planted.started()).toBe(false);
    expect(recordText(rig, INSTALL_RECORD_NAME)).toContain(JSON.stringify(outside));
    expect(programs.starts()).toContain('claude auth');
  });

  it('passes over the main checkout with other letters in its path', async context => {
    const programs = standIns('claude');
    const rig = openRig();
    rig.seed(2, 3);
    const other = foldsCase(rig.project.root);
    if (other === undefined) context.skip();
    const planted = plant(rig.project.root, programs);

    expect(await run(rig, `${join(other!, 'node_modules', '.bin')}:${programs.path()}`)).toMatchObject({ status: 'committed' });

    expect(planted.started()).toBe(false);
    expect(recordText(rig, INSTALL_RECORD_NAME)).toContain(JSON.stringify(programs.add('claude').path));
  });

  it('starts nothing for a launcher outside whose target is in a linked worktree', async () => {
    const programs = standIns('claude');
    const rig = openRig();
    rig.seed(2, 3);
    const planted = plant(linkedWorktree(rig), programs);
    const folder = privateFolder('launcher-');
    symlinkSync(planted.path, join(folder, 'claude'));
    const before = recordText(rig, RUNNER_RECORD_NAME);

    expect(await run(rig, `${folder}:${programs.path()}`)).toMatchObject({ status: 'idle', reason: 'no-runner' });

    expect(planted.started()).toBe(false);
    expect(programs.calls()).toEqual([]);
    expect([recordText(rig, INSTALL_RECORD_NAME), recordText(rig, RUNNER_RECORD_NAME)]).toEqual([undefined, before]);
  });

  it('keeps a config folder of a linked worktree and its search path from the model', async () => {
    const programs = standIns('claude');
    const rig = openRig();
    rig.seed(2, 3);
    const linked = linkedWorktree(rig);
    const planted = plant(linked, programs);
    const config = join(linked, 'config');
    mkdirSync(config);

    await run(rig, `${planted.dir}:${programs.path()}`, { [NAMES.claudeConfigDirEnv]: config });

    const environments = programs.environments();
    expect(environments.length).toBeGreaterThan(0);
    expect(environments.filter(([, env]) => env[NAMES.claudeConfigDirEnv] !== undefined)).toEqual([]);
    expect(environments.filter(([, env]) => env['PATH']!.includes(linked))).toEqual([]);
  });

  it('refuses a work folder of the child in a linked worktree', async () => {
    const programs = standIns('claude');
    const rig = openRig();
    rig.seed(2, 3);
    const tmp = join(linkedWorktree(rig), 'tmp');
    mkdirSync(tmp, { mode: 0o700 });

    expect(await run(rig, programs.path(), { TMPDIR: tmp })).toMatchObject({ status: 'failed', reason: 'UNTRUSTED_FILE' });

    expect(programs.starts()).not.toContain('claude -p');
  });

  it('asks Git for the folders one time in a worker run', async () => {
    const programs = standIns('claude');
    const rig = openRig();
    rig.seed(2, 3);

    expect(await run(rig, programs.path())).toMatchObject({ status: 'committed' });

    expect(rig.tap.calls.projectFolders).toBe(1);
  });
});

describe('with no answer of Git', () => {
  it('chooses no program, starts none and changes no record', async () => {
    const programs = standIns('claude');
    const rig = openRig({ archive: noAnswer });
    rig.seed(2, 3);
    const before = recordText(rig, RUNNER_RECORD_NAME);

    expect(await run(rig, programs.path())).toMatchObject({ status: 'idle', reason: 'no-runner' });

    expect(programs.calls()).toEqual([]);
    expect([recordText(rig, INSTALL_RECORD_NAME), recordText(rig, RUNNER_RECORD_NAME)]).toEqual([undefined, before]);
    expect(rig.errorCodes()).toEqual(['GIT_FAILED']);
    expect(rig.tap.calls.projectFolders).toBe(1);
  });

  it('starts no fixed program, and counts a fault of the environment', async () => {
    const programs = standIns('claude');
    const rig = openRig();
    rig.seed(2, 3);
    await run(rig, programs.path());
    rig.advance(60 * 60 * 1000);
    rig.seed(2, 3, 'Keep this rule too');
    const record = recordText(rig, INSTALL_RECORD_NAME);
    const started = programs.calls().length;
    const env = () => ({ ...startEnv(rig.project), PATH: programs.path(), HOME: homedir(), TMPDIR: privateFolder('tmp-') });
    const production = createWorkerDeps({ archive: { ...rig.tap.archive, ...noAnswer }, env });

    const outcome = await rig.go({ env, runners: TABLE, archive: production.archive, curator: production.curator });

    expect(outcome).toMatchObject({ status: 'failed', reason: 'GIT_FAILED' });
    expect(programs.calls()).toHaveLength(started);
    expect(recordText(rig, INSTALL_RECORD_NAME)).toBe(record);
    expect(rig.snapshot().budgets).toMatchObject({ failureCount: 1, failureKey: null });
  });

  it('refuses the install and keeps the records', () => {
    const programs = standIns('claude');
    const rig = createRig({ runner: false });
    const { lifecycle, asked } = commandWith(programs.path(), { folders: noAnswer.projectFolders! });

    expect(lifecycle.install(rig.project.project)).toEqual(err('GIT_FAILED'));

    expect([recordText(rig, INSTALL_RECORD_NAME), recordText(rig, RUNNER_RECORD_NAME)]).toEqual([undefined, undefined]);
    expect(asked()).toBe(1);
  });
});

describe('init and doctor', () => {
  it('records the program outside, not one of a linked worktree, and asks Git one time', () => {
    const programs = standIns('claude');
    const rig = createRig({ runner: false });
    const planted = plant(linkedWorktree(rig), programs);
    const outside = programs.add('claude').path;
    const { lifecycle, asked } = commandWith(`${planted.dir}:${programs.path()}`);

    expect(lifecycle.findCurator(rig.project.project, 'claude-code').ok).toBe(true);
    expect(lifecycle.chooseCurator(rig.project.project, 'claude-code').ok).toBe(true);
    expect(lifecycle.install(rig.project.project).ok).toBe(true);

    expect(recordText(rig, INSTALL_RECORD_NAME)).toContain(JSON.stringify(outside));
    expect(asked()).toBe(1);
  });

  it('gives the check of the program and asks Git one time', async () => {
    const programs = standIns('claude');
    const rig = createRig({ runner: false });
    commandWith(programs.path()).lifecycle.install(rig.project.project);
    const { lifecycle, asked } = commandWith(programs.path());

    const report = unwrap(await lifecycle.doctor(rig.project.project));

    expect(report.executable).toMatchObject({ check: 'ok', versionCheck: 'ok' });
    expect(asked()).toBe(1);
  });

  it('starts no program in doctor with no answer of Git, and gives its code', async () => {
    const programs = standIns('claude');
    const rig = createRig({ runner: false });
    commandWith(programs.path()).lifecycle.install(rig.project.project);
    const { lifecycle } = commandWith(programs.path(), { folders: noAnswer.projectFolders! });

    const report = unwrap(await lifecycle.doctor(rig.project.project));

    expect(report.executable).toMatchObject({ check: 'GIT_FAILED', versionCheck: 'skipped' });
    expect(programs.calls()).toEqual([]);
  });
});
