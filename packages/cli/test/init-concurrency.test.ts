import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLifecycle } from '@internal/archive';
import { NAMES, ok } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { SPAWN_KILL_MS, spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { runInit } from '../src/commands/init.js';
import { registry } from '../src/registry.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const NODE_FLAGS = ['--disable-warning=ExperimentalWarning', bin];
// A normal run of one command takes well under 2 s. A command that runs this long hangs, and the test kills it.
const HANG_LIMIT_MS = 20_000;
// The time limit of a test that starts commands is above the hang limit. The kill then happens first, and the test
// reports the hung command by its own check, before Vitest stops the test and the clean-up starts.
const RACE_TIMEOUT_MS = 3 * HANG_LIMIT_MS;
const KILL_WAIT_MS = 5_000;
// A command that meets a busy lock waits 2 s for it before it refuses. On a slow runner it takes about 3.5 s in total,
// so its kill limit adds one normal kill limit to that wait.
const LOCK_RUN_KILL_MS = 2 * SPAWN_KILL_MS;
// The LOCK_BUSY test runs one normal command and two lock commands, one after the other. The time limit covers each
// command up to its kill, plus one normal kill limit for the setup and the snapshots. A hung command is then killed and
// reported by its own check, before Vitest stops the test.
const LOCK_BUSY_TIMEOUT_MS = SPAWN_KILL_MS + 2 * LOCK_RUN_KILL_MS + SPAWN_KILL_MS;
const roots: string[] = [];
const live = new Set<ChildProcess>();
// The curation install needs a trusted `claude` file on the search path. The tests use the fake one.
useFakeClaude();

/** End a child that still runs and wait, for a bounded time, until it has ended. */
function stopChild(child: ChildProcess): Promise<void> {
  return new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(resolve, KILL_WAIT_MS);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.kill('SIGKILL');
  });
}

// No child runs when its folder goes: the clean-up ends each live child first.
afterEach(async () => {
  await Promise.all([...live].map(stopChild));
  live.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fresh(git: boolean): string {
  const root = emptyRoot(git);
  roots.push(root);
  return root;
}

interface Outcome {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Start one command and resolve when it ends. A process that does not end within the hang limit is killed. */
function start(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<Outcome> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [...NODE_FLAGS, ...args], { cwd, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    live.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    const timer = setTimeout(() => child.kill('SIGKILL'), HANG_LIMIT_MS);
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      live.delete(child);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

const run = (cwd: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env, killAfterMs = SPAWN_KILL_MS) => {
  const verdict = spawnWithStdin(process.execPath, [...NODE_FLAGS, ...args], { input: '', cwd, env, killAfterMs });
  if (verdict.kind === 'harness-error') throw verdict.error;
  return verdict;
};

const settingsPath = (root: string) => join(root, NAMES.claudeDir, NAMES.settingsLocal);
const projectFile = (root: string) => join(root, NAMES.dataDir, NAMES.project);
const commonStore = (root: string, ...parts: string[]) => join(root, NAMES.gitDir, NAMES.gitStoreDir, ...parts);

/** A command succeeds with status 0 and no stderr, or refuses with status 1 and one code of its own set. A signal or any other status fails. */
function expectSuccessOrRefusal(outcome: Outcome, refusal: RegExp): void {
  const succeeded = outcome.status === 0 && outcome.stderr === '';
  const refused = outcome.status === 1 && refusal.test(outcome.stderr);
  expect(succeeded || refused, `status ${outcome.status}, signal ${outcome.signal}, stderr ${outcome.stderr}`).toBe(true);
}

function tmpFolder(root: string, name: string): string {
  const folder = join(root, name);
  mkdirSync(folder);
  return folder;
}

it('serializes two concurrent inits: one initializes, the other waits or reports the state, and the settings equal a single run', async () => {
  const root = fresh(true);
  const single = fresh(true);
  expect(run(single, ['init'])).toMatchObject({ stdout: 'initialized\n' });
  const outcomes = await Promise.all([start(root, ['init']), start(root, ['init'])]);
  const texts = outcomes.map(outcome => outcome.stdout.trim() || outcome.stderr.trim().split(':')[0]);
  expect(texts.filter(text => text === 'initialized')).toHaveLength(1);
  expect(texts.filter(text => text !== 'initialized').every(text => text === 'already initialized' || text === 'LOCK_BUSY')).toBe(true);
  expect(readFileSync(settingsPath(root), 'utf8')).toBe(readFileSync(settingsPath(single), 'utf8'));
  expect(readFileSync(commonStore(root, NAMES.archiveDir, NAMES.install), 'utf8'))
    .toBe(readFileSync(commonStore(single, NAMES.archiveDir, NAMES.install), 'utf8'));
  expect(readdirSync(join(root, NAMES.gitDir)).filter(name => name.startsWith(NAMES.dataTempPrefix))).toEqual([]);
  expect(run(root, ['init'])).toMatchObject({ stdout: 'already initialized\n' });
}, RACE_TIMEOUT_MS);

const context = (cwd: string) => ({ cwd, node: process.execPath, entry: bin, registry });

it('gives CONCURRENT_CHANGE when a data folder appears after the preflight, writes nothing else, and a rerun completes', async () => {
  const root = fresh(true);
  const result = await runInit({ ...context(root), afterPreflight: () => mkdirSync(commonStore(root), { mode: 0o700 }) });
  expect(result).toMatchObject({ exitCode: 1, stderr: [expect.stringMatching(/^CONCURRENT_CHANGE: /u)] });
  expect(existsSync(settingsPath(root))).toBe(false);
  expect(existsSync(commonStore(root, NAMES.project))).toBe(false);
  rmSync(commonStore(root), { recursive: true });
  expect(await runInit(context(root))).toMatchObject({ exitCode: 0, stdout: ['initialized'] });
});

it('gives CONCURRENT_CHANGE for a link planted at the install record after the preflight, keeps the earlier steps and completes on a rerun', async () => {
  const root = fresh(false);
  expect(await runInit(context(root))).toMatchObject({ stdout: ['initialized'] });
  const record = join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.install);
  rmSync(record);
  rmSync(settingsPath(root));
  const before = readFileSync(projectFile(root), 'utf8');
  writeFileSync(join(root, 'elsewhere'), '{}', { mode: 0o600 });
  const planted = await runInit({ ...context(root), afterPreflight: () => symlinkSync(join(root, 'elsewhere'), record) });
  expect(planted).toMatchObject({ exitCode: 1, stderr: [expect.stringMatching(/^CONCURRENT_CHANGE: /u)] });
  expect(existsSync(settingsPath(root))).toBe(false);
  expect(readFileSync(projectFile(root), 'utf8')).toBe(before);
  rmSync(record);
  expect(await runInit(context(root))).toMatchObject({ exitCode: 0, stdout: ['initialized'] });
});

it('gives LOCK_BUSY to init and to purge when another process holds the install lock, with another TMPDIR for each', async () => {
  const lifecycle = unwrap(await loadLifecycle());
  const root = fresh(false);
  const initialized = fresh(false);
  expect(run(initialized, ['init'])).toMatchObject({ stdout: 'initialized\n' });
  const tmpA = tmpFolder(root, 'tmp-a');
  const tmpB = tmpFolder(initialized, 'tmp-b');
  const skip = [NAMES.nonGitInstallLock, 'tmp-a', 'tmp-b'];
  const beforeInit = snapshot(root, skip);
  const beforePurge = snapshot(initialized, skip);
  // The test holds the lock of each project in turn and runs the other command while it does.
  const init = lifecycle.withInstallLock(root, () => {
    const verdict = run(root, ['init'], { ...process.env, TMPDIR: tmpA }, LOCK_RUN_KILL_MS);
    expect(verdict).toMatchObject({ kind: 'failed', status: 1, stdout: '' });
    expect(verdict.kind === 'failed' && verdict.stderr).toMatch(/^LOCK_BUSY: /u);
    return ok(undefined);
  });
  expect(init).toEqual(ok(undefined));
  const purge = lifecycle.withInstallLock(initialized, () => {
    const verdict = run(initialized, ['uninstall', '--purge'], { ...process.env, TMPDIR: tmpB }, LOCK_RUN_KILL_MS);
    expect(verdict).toMatchObject({ kind: 'failed', status: 1, stdout: '' });
    expect(verdict.kind === 'failed' && verdict.stderr).toMatch(/^LOCK_BUSY: /u);
    return ok(undefined);
  });
  expect(purge).toEqual(ok(undefined));
  // Both commands used the lock file in the project, none used a file in its own TMPDIR.
  expect(readdirSync(tmpA)).toEqual([]);
  expect(readdirSync(tmpB)).toEqual([]);
  expect(existsSync(join(root, NAMES.nonGitInstallLock))).toBe(true);
  // A command that gives LOCK_BUSY changes nothing else.
  expect(snapshot(root, skip)).toEqual(beforeInit);
  expect(snapshot(initialized, skip)).toEqual(beforePurge);
}, LOCK_BUSY_TIMEOUT_MS);

it('never interleaves a purge and an init that start together: the project ends whole or purged', async () => {
  const root = fresh(false);
  expect(run(root, ['init'])).toMatchObject({ stdout: 'initialized\n' });
  const [purge, init] = await Promise.all([start(root, ['uninstall', '--purge']), start(root, ['init'])]);
  // A purge waits for the install lock and re-checks the project under it, so it can only refuse for a busy lock or
  // for a project that is no longer active. The read-only preflight of init can meet the data folder while the purge
  // removes it. It then refuses before any write with CONCURRENT_CHANGE, or with UNTRUSTED_FILE for an entry that
  // vanished during its scan.
  expectSuccessOrRefusal(purge, /^(LOCK_BUSY|NOT_ACTIVE): /u);
  expectSuccessOrRefusal(init, /^(LOCK_BUSY|NOT_ACTIVE|NOT_A_PROJECT|CONCURRENT_CHANGE|UNTRUSTED_FILE): /u);
  expect(readdirSync(root).filter(name => name.startsWith(NAMES.dataTempPrefix))).toEqual([]);
  // Hook entries exist exactly when the data folder exists. A half state would break this.
  const hooks = existsSync(settingsPath(root)) && readFileSync(settingsPath(root), 'utf8').includes('"hooks"');
  expect(hooks).toBe(existsSync(projectFile(root)));
  if (existsSync(projectFile(root))) expect(run(root, ['doctor'])).toMatchObject({ kind: 'clean' });
}, RACE_TIMEOUT_MS);
