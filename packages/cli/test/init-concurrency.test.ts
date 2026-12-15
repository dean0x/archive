import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLifecycle } from '@internal/archive';
import { NAMES, ok } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { runInit } from '../src/commands/init.js';
import { registry } from '../src/registry.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const NODE_FLAGS = ['--disable-warning=ExperimentalWarning', bin];
const HANG_LIMIT_MS = 20_000;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fresh(git: boolean): string {
  const root = emptyRoot(git);
  roots.push(root);
  return root;
}

interface Outcome { readonly status: number | null; readonly stdout: string; readonly stderr: string }

/** Start one command and resolve when it ends. A process that does not end within the hang limit is killed. */
function start(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<Outcome> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [...NODE_FLAGS, ...args], { cwd, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    const timer = setTimeout(() => child.kill('SIGKILL'), HANG_LIMIT_MS);
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

const run = (cwd: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env) => {
  const verdict = spawnWithStdin(process.execPath, [...NODE_FLAGS, ...args], { input: '', cwd, env });
  if (verdict.kind === 'harness-error') throw verdict.error;
  return verdict;
};

const settingsPath = (root: string) => join(root, NAMES.claudeDir, NAMES.settingsLocal);
const projectFile = (root: string) => join(root, NAMES.dataDir, NAMES.project);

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
  expect(readFileSync(join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.install), 'utf8'))
    .toBe(readFileSync(join(single, NAMES.dataDir, NAMES.archiveDir, NAMES.install), 'utf8'));
  expect(readdirSync(root).filter(name => name.startsWith(NAMES.dataTempPrefix))).toEqual([]);
  expect(run(root, ['init'])).toMatchObject({ stdout: 'already initialized\n' });
});

const context = (cwd: string) => ({ cwd, node: process.execPath, entry: bin, registry });

it('gives CONCURRENT_CHANGE when a data folder appears after the preflight, writes nothing else, and a rerun completes', async () => {
  const root = fresh(true);
  const result = await runInit({ ...context(root), afterPreflight: () => mkdirSync(join(root, NAMES.dataDir), { mode: 0o700 }) });
  expect(result).toMatchObject({ exitCode: 1, stderr: [expect.stringMatching(/^CONCURRENT_CHANGE: /u)] });
  expect(existsSync(settingsPath(root))).toBe(false);
  expect(existsSync(projectFile(root))).toBe(false);
  rmSync(join(root, NAMES.dataDir), { recursive: true });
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
    const verdict = run(root, ['init'], { ...process.env, TMPDIR: tmpA });
    expect(verdict).toMatchObject({ kind: 'failed', status: 1, stdout: '' });
    expect(verdict.kind === 'failed' && verdict.stderr).toMatch(/^LOCK_BUSY: /u);
    return ok(undefined);
  });
  expect(init).toEqual(ok(undefined));
  const purge = lifecycle.withInstallLock(initialized, () => {
    const verdict = run(initialized, ['uninstall', '--purge'], { ...process.env, TMPDIR: tmpB });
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
});

it('never interleaves a purge and an init that start together: the project ends whole or purged', async () => {
  const root = fresh(false);
  expect(run(root, ['init'])).toMatchObject({ stdout: 'initialized\n' });
  const outcomes = await Promise.all([start(root, ['uninstall', '--purge']), start(root, ['init'])]);
  // The read-only preflight of init can meet the data folder while the purge removes it. It then refuses before any
  // write with CONCURRENT_CHANGE, or with UNTRUSTED_FILE for an entry that vanished during its scan.
  const refusal = /^(LOCK_BUSY|NOT_ACTIVE|NOT_A_PROJECT|CONCURRENT_CHANGE|UNTRUSTED_FILE): /u;
  for (const outcome of outcomes) {
    expect(outcome.stderr === '' || refusal.test(outcome.stderr), outcome.stderr).toBe(true);
  }
  expect(readdirSync(root).filter(name => name.startsWith(NAMES.dataTempPrefix))).toEqual([]);
  // Hook entries exist exactly when the data folder exists. A half state would break this.
  const hooks = existsSync(settingsPath(root)) && readFileSync(settingsPath(root), 'utf8').includes('"hooks"');
  expect(hooks).toBe(existsSync(projectFile(root)));
  if (existsSync(projectFile(root))) expect(run(root, ['doctor'])).toMatchObject({ kind: 'clean' });
});
