import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES, err, ok, parseProject } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot, initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { runGit } from '../../../tests/helpers/git.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { checkAdoptable, readProjectId } from '../src/guards.js';
import { createProject, stripRemote } from '../src/install/data-folder.js';
import type { CreatePoint } from '../src/install/data-folder.js';
import { install, uninstall } from '../src/install/install.js';
import { preflightInit } from '../src/install/preflight.js';
import { purgeData } from '../src/install/purge.js';
import { checkActiveProject, resolveInstallProject } from '../src/project.js';

const crashChild = fileURLToPath(new URL('../../../tests/helpers/install-crash-child.ts', import.meta.url));
const probeOk = () => ok(undefined);
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fresh(git: boolean): string {
  const root = emptyRoot(git);
  roots.push(root);
  return root;
}

const plan = (root: string) => unwrap(preflightInit(root, { probe: probeOk }));
const dataPath = (root: string, ...parts: string[]) => join(root, NAMES.dataDir, ...parts);
const gitPath = (root: string, ...parts: string[]) => join(root, NAMES.gitDir, NAMES.gitStoreDir, ...parts);
const selectedPath = (root: string, git: boolean) => git ? gitPath(root) : dataPath(root);
const leftovers = (root: string) => readdirSync(root).filter(name => name.startsWith(NAMES.dataTempPrefix));
const settingsPath = (root: string) => join(root, NAMES.claudeDir, NAMES.settingsLocal);

it.each([true, false])('creates the data folder whole and returns an active project (Git: %s)', git => {
  const root = fresh(git);
  const p = unwrap(createProject(plan(root)));
  const folder = selectedPath(root, git);
  expect(p.storeDir).toBe(folder);
  expect(readFileSync(join(folder, NAMES.ignoreFile), 'utf8')).toBe('*\n');
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  expect(statSync(join(folder, NAMES.archiveDir)).mode & 0o777).toBe(0o700);
  expect(statSync(join(folder, NAMES.project)).mode & 0o777).toBe(0o600);
  const file = parseProject(JSON.parse(readFileSync(join(folder, NAMES.project), 'utf8')));
  expect(file.ok && file.value.project_id).toBe(p.projectId);
  const anchor = join(root, NAMES.gitDir, NAMES.anchor);
  expect(existsSync(anchor)).toBe(git);
  if (git) expect(readFileSync(anchor, 'utf8')).toBe(`${p.projectId}\n`);
  expect(checkAdoptable(p)).toEqual(ok(undefined));
  expect(leftovers(git ? join(root, NAMES.gitDir) : root)).toEqual([]);
});

it('publishes a new managed store with its sign and consent path', () => {
  const root = fresh(true);
  const consentFile = join(root, 'fixture-consent.json');
  const seen: unknown[] = [];
  const options = { managed: true, consentFile, reached: (point: CreatePoint) => {
    if (point === 'renamed') seen.push(JSON.parse(readFileSync(gitPath(root, NAMES.project), 'utf8')));
  } };
  unwrap(createProject(plan(root), options));
  expect(seen).toEqual([expect.objectContaining({ managed: true, consent_file: consentFile })]);
});

it('adopts its own folder on a second run and changes no byte', () => {
  const root = fresh(true);
  const first = unwrap(createProject(plan(root)));
  const before = snapshot(first.storeDir);
  const second = unwrap(createProject(plan(root)));
  expect(second.projectId).toBe(first.projectId);
  expect(snapshot(second.storeDir)).toEqual(before);
});

it('refuses the home folder and the filesystem root before it creates anything', () => {
  // The test setup points HOME at a temp folder, so homedir() is a real folder that the check must refuse.
  expect(preflightInit(homedir(), { probe: probeOk })).toEqual(err('ROOT_REFUSED'));
  expect(preflightInit('/', { probe: probeOk })).toEqual(err('ROOT_REFUSED'));
});

const POINTS: readonly CreatePoint[] = ['anchor', 'made', 'project', 'ignore', 'archive-dir', 'synced', 'renamed', 'parent-synced'];
// A plain folder has no anchor file to write, so its kill points start at the temp folder.
const PLAIN_POINTS = POINTS.slice(POINTS.indexOf('made'));
const CRASH_CASES: ReadonlyArray<readonly [CreatePoint, boolean]> = [
  ...POINTS.map(point => [point, true] as const),
  ...PLAIN_POINTS.map(point => [point, false] as const),
];

it.each(CRASH_CASES)('survives a kill after the step %s (Git: %s): the data folder appears whole at the rename and the next init completes', (point, git) => {
  const root = fresh(git);
  const crashed = spawnWithStdin(process.execPath, [crashChild, point], { input: '', cwd: root });
  expect(crashed).toMatchObject({ kind: 'failed', signal: 'SIGKILL' });
  // The data folder is absent before the rename and whole from the rename on. Never an empty folder, never one without a valid project file.
  const renamed = POINTS.indexOf(point) >= POINTS.indexOf('renamed');
  expect(existsSync(selectedPath(root, git))).toBe(renamed);
  if (renamed) {
    expect(readProjectId(unwrap(resolveInstallProject(root))).ok).toBe(true);
    expect(checkAdoptable(unwrap(resolveInstallProject(root)))).toEqual(ok(undefined));
  }
  // A plain run completes with no manual step, even when a temp folder or an anchor is left behind.
  const p = unwrap(createProject(plan(root)));
  expect(checkAdoptable(unwrap(resolveInstallProject(root)))).toEqual(ok(undefined));
  const parent = git ? join(root, NAMES.gitDir) : root;
  expect(leftovers(parent)).toHaveLength(git && point === 'made' ? 1 : 0);
  expect(existsSync(join(root, NAMES.gitDir, NAMES.anchor))).toBe(git);
  if (git) expect(readFileSync(join(root, NAMES.gitDir, NAMES.anchor), 'utf8')).toBe(`${p.projectId}\n`);
  expect(unwrap(checkActiveProject(root)).projectId).toBe(p.projectId);
});

it('keeps the project id that an interrupted run wrote to the anchor', () => {
  const root = fresh(true);
  spawnWithStdin(process.execPath, [crashChild, 'anchor'], { input: '', cwd: root });
  const anchor = readFileSync(join(root, NAMES.gitDir, NAMES.anchor), 'utf8');
  expect(existsSync(gitPath(root))).toBe(false);
  expect(`${unwrap(createProject(plan(root))).projectId}\n`).toBe(anchor);
});

it('removes the leftover temp folder of a crash only when this tool wrote it', () => {
  const root = fresh(false);
  const own = join(root, `${NAMES.dataTempPrefix}0123456789ab`);
  const withFile = join(root, `${NAMES.dataTempPrefix}ba9876543210`);
  const wideOpen = join(root, `${NAMES.dataTempPrefix}aaaaaaaaaaaa`);
  const other = join(root, `${NAMES.dataTempPrefix}not-ours`);
  const link = join(root, `${NAMES.dataTempPrefix}bbbbbbbbbbbb`);
  const target = join(root, 'target-folder');
  for (const folder of [own, withFile, wideOpen, other, target]) mkdirSync(folder, { mode: 0o700 });
  writeFileSync(join(withFile, NAMES.project), '{"partial', { mode: 0o600 });
  writeFileSync(join(target, 'keep.txt'), 'kept', { mode: 0o600 });
  writeFileSync(join(other, 'keep.txt'), 'kept', { mode: 0o600 });
  chmodSync(wideOpen, 0o755);
  symlinkSync(target, link);
  unwrap(createProject(plan(root)));
  expect(existsSync(own)).toBe(false);
  expect(existsSync(withFile)).toBe(false);
  // A folder with open permissions, another name and a link are not ours. They stay, and init still completes.
  expect(existsSync(wideOpen)).toBe(true);
  expect(readFileSync(join(other, 'keep.txt'), 'utf8')).toBe('kept');
  expect(readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('kept');
  expect(existsSync(link)).toBe(true);
  expect(checkAdoptable(root)).toEqual(ok(undefined));
});

it('gives CONCURRENT_CHANGE and no data folder when a folder appears after the preflight, and a rerun completes', () => {
  const root = fresh(true);
  const made = plan(root);
  mkdirSync(gitPath(root), { mode: 0o700 });
  expect(createProject(made)).toEqual(err('CONCURRENT_CHANGE'));
  // The check of the adopted folder comes first, so nothing was written.
  expect(existsSync(join(root, NAMES.gitDir, NAMES.anchor))).toBe(false);
  expect(existsSync(gitPath(root, NAMES.project))).toBe(false);
  rmSync(gitPath(root), { recursive: true });
  expect(unwrap(createProject(plan(root))).root).toBe(root);
});

it('gives CONCURRENT_CHANGE and removes its temp folder when the target appears before the rename', () => {
  const root = fresh(true);
  const result = createProject(plan(root), {
    reached: point => { if (point === 'synced') mkdirSync(gitPath(root), { mode: 0o700 }); },
  });
  expect(result).toEqual(err('CONCURRENT_CHANGE'));
  expect(leftovers(join(root, NAMES.gitDir))).toEqual([]);
  expect(readdirSync(gitPath(root))).toEqual([]);
  // The anchor of the step before stays valid, and the rerun builds the folder with the same project id.
  const anchor = readFileSync(join(root, NAMES.gitDir, NAMES.anchor), 'utf8');
  rmSync(gitPath(root), { recursive: true });
  expect(`${unwrap(createProject(plan(root))).projectId}\n`).toBe(anchor);
});

it('gives CONCURRENT_CHANGE when Git starts to track the selected legacy store', () => {
  const root = initializedRoot(true);
  roots.push(root);
  const before = plan(root);
  runGit(root, ['add', '-f', join(NAMES.dataDir, NAMES.project)]);
  expect(createProject(before)).toEqual(err('CONCURRENT_CHANGE'));
  expect(existsSync(gitPath(root))).toBe(false);
});

it('gives CONCURRENT_CHANGE for a file planted into an adopted folder, and keeps the work done before', () => {
  const root = fresh(false);
  unwrap(createProject(plan(root)));
  const again = plan(root);
  writeFileSync(dataPath(root, NAMES.archiveDir, 'planted.txt'), 'x', { mode: 0o644 });
  chmodSync(dataPath(root, NAMES.archiveDir, 'planted.txt'), 0o644);
  expect(createProject(again)).toEqual(err('CONCURRENT_CHANGE'));
  expect(existsSync(dataPath(root, NAMES.project))).toBe(true);
});

it('stores the origin URL with no userinfo, query or fragment, and redacts a secret that is left in it', () => {
  const root = fresh(true);
  runGit(root, ['remote', 'add', 'origin', 'https://user:pass@example.com/org/repo.git?token=1#frag']);
  unwrap(createProject(plan(root)));
  const file = JSON.parse(readFileSync(gitPath(root, NAMES.project), 'utf8')) as { remote: string };
  expect(file.remote).toBe('https://example.com/org/repo.git');
  expect(stripRemote('git@github.com:org/repo.git?x=1#y')).toBe('github.com:org/repo.git');
  expect(stripRemote('ssh://git@example.com:2222/org/repo.git')).toBe('ssh://example.com:2222/org/repo.git');
  expect(stripRemote('')).toBeNull();
  const second = fresh(true);
  // A path that holds a token of a known shape. The stored text holds no part of the token.
  const token = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;
  runGit(second, ['remote', 'add', 'origin', `https://example.com/${token}/repo.git`]);
  unwrap(createProject(plan(second)));
  expect(readFileSync(gitPath(second, NAMES.project), 'utf8')).not.toContain(token);
});

it('stores a null remote for a non-git project and for a git project with no origin', () => {
  for (const git of [false, true]) {
    const root = fresh(git);
    unwrap(createProject(plan(root)));
    expect((JSON.parse(readFileSync(join(selectedPath(root, git), NAMES.project), 'utf8')) as { remote: unknown }).remote).toBeNull();
  }
});

function installed(git = false): ProjectRef {
  return unwrap(createProject(plan(fresh(git))));
}

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

it('leaves the user settings intact on install and uninstall, and saves no memory values', () => {
  const p = installed();
  mkdirSync(join(p.root, NAMES.claudeDir));
  const settings = '{"autoMemoryEnabled":true,"autoDreamEnabled":false,"keep":1}';
  writeFileSync(settingsPath(p.root), settings, { mode: 0o600 });
  expect(install(p)).toEqual(ok(undefined));
  const record = readJson(dataPath(p.root, NAMES.archiveDir, NAMES.install));
  expect(record).not.toHaveProperty('autoMemoryEnabled');
  expect(record).not.toHaveProperty('autoDreamEnabled');
  expect(readFileSync(settingsPath(p.root), 'utf8')).toBe(settings);
  expect(uninstall(p)).toEqual(ok(undefined));
  expect(readFileSync(settingsPath(p.root), 'utf8')).toBe(settings);
});

it('leaves older saved values and the current settings intact on install', () => {
  const p = installed();
  mkdirSync(join(p.root, NAMES.claudeDir));
  writeFileSync(settingsPath(p.root), '{"autoMemoryEnabled":true,"autoDreamEnabled":true}', { mode: 0o600 });
  writeFileSync(dataPath(p.root, NAMES.archiveDir, NAMES.install), '{"autoMemoryEnabled":false}\n', { mode: 0o600 });
  const before = snapshot(p.root);
  expect(install(p)).toEqual(ok(undefined));
  expect(snapshot(p.root)).toEqual(before);
});

it('gives CONCURRENT_CHANGE when the install record fails its guard at the write step', () => {
  const p = installed();
  symlinkSync(settingsPath(p.root), dataPath(p.root, NAMES.archiveDir, NAMES.install));
  expect(install(p)).toEqual(err('CONCURRENT_CHANGE'));
  expect(existsSync(settingsPath(p.root))).toBe(false);
});

it('restores old values, deletes keys that were absent and keeps every other key', () => {
  const p = installed();
  mkdirSync(join(p.root, NAMES.claudeDir));
  const foreign = { permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } };
  writeFileSync(settingsPath(p.root), JSON.stringify({ ...foreign, autoMemoryEnabled: false, autoDreamEnabled: false }), { mode: 0o600 });
  writeFileSync(dataPath(p.root, NAMES.archiveDir, NAMES.install), '{"autoMemoryEnabled":true}\n', { mode: 0o600 });
  expect(uninstall(p)).toEqual(ok(undefined));
  expect(readJson(settingsPath(p.root))).toEqual({ ...foreign, autoMemoryEnabled: true });
  expect(existsSync(dataPath(p.root, NAMES.archiveDir, NAMES.install))).toBe(false);
  expect(uninstall(p)).toEqual(ok(undefined));
});

it('keeps the data folder on uninstall and leaves a file with no old values alone', () => {
  const p = installed();
  unwrap(uninstall(p));
  expect(existsSync(dataPath(p.root, NAMES.project))).toBe(true);
  expect(existsSync(settingsPath(p.root))).toBe(false);
});

it('purges the whole data folder and the anchor, and keeps the install lock file', () => {
  const root = initializedRoot(true);
  roots.push(root);
  const p = unwrap(createProject(plan(root)));
  const lock = join(p.root, NAMES.gitDir, NAMES.gitInstallLock);
  writeFileSync(lock, '', { mode: 0o600 });
  mkdirSync(dataPath(p.root, NAMES.archiveDir, NAMES.sessionsDir, '2026'), { recursive: true, mode: 0o700 });
  writeFileSync(dataPath(p.root, NAMES.archiveDir, NAMES.state), '{}', { mode: 0o600 });
  expect(purgeData(p)).toEqual(ok(undefined));
  expect(existsSync(dataPath(p.root))).toBe(false);
  expect(leftovers(p.root)).toEqual([]);
  expect(existsSync(join(p.root, NAMES.gitDir, NAMES.anchor))).toBe(false);
  expect(existsSync(lock)).toBe(true);
  // The next init starts a new project.
  expect(unwrap(createProject(plan(p.root))).projectId).not.toBe(p.projectId);
});

it('refuses a purge when any part is a link, a foreign mode or a plain file of another tool, and deletes nothing', () => {
  const p = installed(false);
  const outside = join(p.root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'kept', { mode: 0o600 });
  symlinkSync(outside, dataPath(p.root, NAMES.archiveDir, 'linked'));
  const before = snapshot(p.root);
  expect(purgeData(p)).toEqual(err('UNTRUSTED_FILE'));
  expect(snapshot(p.root)).toEqual(before);
  unlinkSync(dataPath(p.root, NAMES.archiveDir, 'linked'));
  writeFileSync(dataPath(p.root, NAMES.archiveDir, 'wide.txt'), 'x', { mode: 0o600 });
  chmodSync(dataPath(p.root, NAMES.archiveDir, 'wide.txt'), 0o644);
  expect(purgeData(p)).toEqual(err('UNTRUSTED_FILE'));
  expect(existsSync(dataPath(p.root, NAMES.project))).toBe(true);
  expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('kept');
});

it('does not purge a folder of another tool or an inactive project', () => {
  const p = installed(false);
  writeFileSync(dataPath(p.root, NAMES.project), '{"other":true}', { mode: 0o600 });
  expect(purgeData(p)).toEqual(err('NOT_ACTIVE'));
  expect(existsSync(dataPath(p.root, NAMES.archiveDir))).toBe(true);
});
