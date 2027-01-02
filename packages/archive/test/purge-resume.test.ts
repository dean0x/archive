import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { OTHER_ID, PROJECT_ID, emptyRoot, initializedRoot, projectBytes, unwrap } from '../../../tests/helpers/archive-project.js';
import { runGit } from '../../../tests/helpers/git.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { createProject } from '../src/install/data-folder.js';
import { preflightInit } from '../src/install/preflight.js';
import { checkPurgeAllowed, finishPurge, findPurgeLeftover, purgeData } from '../src/install/purge.js';
import type { PurgePoint } from '../src/install/purge.js';

const crashChild = fileURLToPath(new URL('../../../tests/helpers/install-crash-child.ts', import.meta.url));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const dataPath = (root: string, ...parts: string[]) => join(root, NAMES.dataDir, ...parts);
const anchorPath = (root: string) => join(root, NAMES.gitDir, NAMES.anchor);
const tempNames = (root: string) => readdirSync(root).filter(name => name.startsWith(NAMES.dataTempPrefix));
const plan = (root: string) => unwrap(preflightInit(root, { probe: () => ok(undefined) }));
const OWN = `${NAMES.dataTempPrefix}0123456789ab`;

function fresh(git: boolean): string {
  const root = emptyRoot(git);
  roots.push(root);
  return root;
}

/** A project with captured data in the archive folder. */
function installed(git: boolean): ProjectRef {
  const root = initializedRoot(git);
  roots.push(root);
  const p = unwrap(createProject(plan(root)));
  mkdirSync(dataPath(root, NAMES.archiveDir, NAMES.sessionsDir, '2026'), { recursive: true, mode: 0o700 });
  writeFileSync(dataPath(root, NAMES.archiveDir, NAMES.sessionsDir, '2026', 'record.jsonl'), 'captured text', { mode: 0o600 });
  writeFileSync(dataPath(root, NAMES.archiveDir, NAMES.state), '{}', { mode: 0o600 });
  return p;
}

/** Kill the purge of an installed project right after one step. */
function killedAfter(point: PurgePoint, git: boolean): ProjectRef {
  const p = installed(git);
  expect(spawnWithStdin(process.execPath, [crashChild, 'purge', point], { input: '', cwd: p.root }))
    .toMatchObject({ kind: 'failed', signal: 'SIGKILL' });
  return p;
}

/** A folder that a stopped purge could leave: a project file with this id, one data file, and the modes of this tool. */
function leftoverFolder(root: string, name: string, id = PROJECT_ID): string {
  const folder = join(root, name);
  mkdirSync(join(folder, NAMES.archiveDir), { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, NAMES.project), projectBytes(id), { mode: 0o600 });
  writeFileSync(join(folder, NAMES.archiveDir, NAMES.state), '{}', { mode: 0o600 });
  return folder;
}

function gitRootWithAnchor(id = PROJECT_ID): string {
  const root = fresh(true);
  writeFileSync(anchorPath(root), `${id}\n`, { mode: 0o600 });
  return root;
}

const POINTS: readonly PurgePoint[] = ['renamed', 'synced', 'removed', 'anchor-removed'];
const STOPS = POINTS.flatMap(point => [true, false].map(git => [point, git] as const));

it.each(STOPS)('finishes a purge that was killed after the step %s (Git: %s): no data, no anchor, a new id at the next init', (point, git) => {
  const p = killedAfter(point, git);
  // The data folder is gone at once. The temp folder holds the data until the tree is removed.
  expect(existsSync(dataPath(p.root))).toBe(false);
  const folderLeft = point === 'renamed' || point === 'synced';
  expect(tempNames(p.root)).toHaveLength(folderLeft ? 1 : 0);
  expect(existsSync(anchorPath(p.root))).toBe(git && point !== 'anchor-removed');
  const workLeft = folderLeft || (git && point === 'removed');
  expect(finishPurge(p.root)).toEqual(ok(workLeft));
  expect(readdirSync(p.root).filter(name => name !== NAMES.gitDir)).toEqual([]);
  expect(existsSync(anchorPath(p.root))).toBe(false);
  expect(finishPurge(p.root)).toEqual(ok(false));
  expect(unwrap(createProject(plan(p.root))).projectId).not.toBe(p.projectId);
});

it('finds the data and the anchor that a stopped purge left, and nothing after the finish', () => {
  const p = killedAfter('renamed', true);
  expect(findPurgeLeftover(p.root)).toEqual(ok({ root: p.root, folders: 1, anchor: true, removalRefused: false }));
  expect(finishPurge(p.root)).toEqual(ok(true));
  expect(findPurgeLeftover(p.root)).toEqual(ok({ root: p.root, folders: 0, anchor: false, removalRefused: false }));
});

it('finishes a common-store purge beside the store and leaves the unrelated project folder intact', () => {
  const root = fresh(true);
  const p = unwrap(createProject(plan(root)));
  const legacy = leftoverFolder(root, NAMES.dataDir, OTHER_ID);
  const before = snapshot(legacy);
  expect(checkPurgeAllowed(p)).toEqual(ok(undefined));
  expect(spawnWithStdin(process.execPath, [crashChild, 'purge', 'renamed'], { input: '', cwd: root }))
    .toMatchObject({ kind: 'failed', signal: 'SIGKILL' });
  expect(existsSync(p.storeDir)).toBe(false);
  expect(tempNames(join(root, NAMES.gitDir))).toHaveLength(1);
  expect(tempNames(root)).toHaveLength(0);
  expect(findPurgeLeftover(root)).toEqual(ok({ root, folders: 1, anchor: true, removalRefused: false }));
  expect(finishPurge(root)).toEqual(ok(true));
  expect(tempNames(join(root, NAMES.gitDir))).toHaveLength(0);
  expect(existsSync(anchorPath(root))).toBe(false);
  expect(snapshot(legacy)).toEqual(before);
});

it('finds no leftover while the project has its data folder', () => {
  const p = installed(true);
  expect(findPurgeLeftover(p.root)).toEqual(ok({ root: p.root, folders: 0, anchor: false, removalRefused: false }));
  expect(finishPurge(p.root)).toEqual(ok(false));
  expect(existsSync(dataPath(p.root, NAMES.project))).toBe(true);
});

it('finishes a temp folder that a stop left with only project.json, and one with only empty folders', () => {
  for (const emptied of [false, true]) {
    const p = killedAfter('renamed', true);
    const folder = join(p.root, tempNames(p.root)[0] ?? '');
    rmSync(join(folder, NAMES.archiveDir, NAMES.sessionsDir), { recursive: true });
    rmSync(join(folder, NAMES.archiveDir, NAMES.state));
    if (emptied) for (const name of [NAMES.project, NAMES.ignoreFile]) rmSync(join(folder, name));
    expect(finishPurge(p.root)).toEqual(ok(true));
    expect(readdirSync(p.root).filter(name => name !== NAMES.gitDir)).toEqual([]);
    expect(existsSync(anchorPath(p.root))).toBe(false);
  }
});

it('leaves a folder with the temp name that this tool did not write', () => {
  const root = fresh(false);
  const noProject = join(root, `${NAMES.dataTempPrefix}aaaaaaaaaaaa`);
  mkdirSync(noProject, { mode: 0o700 });
  writeFileSync(join(noProject, 'keep.txt'), 'kept', { mode: 0o600 });
  const open = leftoverFolder(root, `${NAMES.dataTempPrefix}bbbbbbbbbbbb`);
  chmodSync(open, 0o755);
  const target = leftoverFolder(root, 'target-folder');
  symlinkSync(target, join(root, `${NAMES.dataTempPrefix}cccccccccccc`));
  const before = snapshot(root);
  expect(finishPurge(root)).toEqual(err('UNTRUSTED_FILE'));
  expect(snapshot(root)).toEqual(before);
});

it('leaves a folder whose project file names another project than the anchor', () => {
  const root = gitRootWithAnchor();
  const foreign = leftoverFolder(root, OWN, OTHER_ID);
  const before = snapshot(foreign);
  finishPurge(root);
  expect(snapshot(foreign)).toEqual(before);
});

it('gives UNTRUSTED_FILE for a folder of this tool with a file of a wide mode, and removes nothing from it', () => {
  const root = fresh(false);
  const folder = leftoverFolder(root, OWN);
  chmodSync(join(folder, NAMES.archiveDir, NAMES.state), 0o644);
  const before = snapshot(root);
  expect(finishPurge(root)).toEqual(err('UNTRUSTED_FILE'));
  expect(snapshot(root)).toEqual(before);
});

it('refuses a folder in which Git tracks a path, in the finish of a purge and in the cleanup of init', () => {
  const root = gitRootWithAnchor();
  const tracked = leftoverFolder(root, OWN);
  runGit(root, ['add', '-f', '--', `${OWN}/${NAMES.archiveDir}/${NAMES.state}`]);
  const before = snapshot(tracked);
  expect(finishPurge(root)).toEqual(err('TRACKED_FILES'));
  expect(snapshot(tracked)).toEqual(before);
  // Init removes its temp folder from the common folder and leaves the tracked folder whole.
  const sibling = leftoverFolder(join(root, NAMES.gitDir), `${NAMES.dataTempPrefix}ba9876543210`);
  unwrap(createProject(plan(root)));
  expect(existsSync(sibling)).toBe(false);
  expect(snapshot(tracked)).toEqual(before);
});

it.each(['707', '777'])('refuses a purge when other users can write the project folder, mode %s, and removes nothing', mode => {
  const p = installed(true);
  chmodSync(p.root, parseInt(mode, 8));
  const before = snapshot(p.root);
  expect(purgeData(p)).toEqual(err('UNTRUSTED_FILE'));
  expect(snapshot(p.root)).toEqual(before);
  chmodSync(p.root, 0o700);
  expect(purgeData(p)).toEqual(ok(undefined));
  expect(existsSync(dataPath(p.root))).toBe(false);
});

it.each(['770', '775'])('purges in a project folder that only the group can write (mode %s)', mode => {
  const p = installed(true);
  chmodSync(p.root, parseInt(mode, 8));
  expect(purgeData(p)).toEqual(ok(undefined));
  expect(existsSync(dataPath(p.root))).toBe(false);
  expect(existsSync(anchorPath(p.root))).toBe(false);
});

it.each([['the project folder', ''], ['the git folder', NAMES.gitDir]])(
  'checks ahead that a purge refuses when other users can write %s, with no change to any file', (_label, folder) => {
    const p = installed(true);
    expect(checkPurgeAllowed(p)).toEqual(ok(undefined));
    chmodSync(join(p.root, folder), 0o777);
    const before = snapshot(p.root);
    expect(checkPurgeAllowed(p)).toEqual(err('UNTRUSTED_FILE'));
    expect(snapshot(p.root)).toEqual(before);
    chmodSync(join(p.root, folder), 0o775);
    expect(checkPurgeAllowed(p)).toEqual(ok(undefined));
    chmodSync(join(p.root, folder), 0o1777);
    expect(checkPurgeAllowed(p)).toEqual(ok(undefined));
  },
);

it('checks ahead that the project is still the active one', () => {
  const p = installed(false);
  writeFileSync(dataPath(p.root, NAMES.project), projectBytes(OTHER_ID), { mode: 0o600 });
  expect(checkPurgeAllowed(p)).toEqual(err('NOT_ACTIVE'));
});

it.each([['the project folder', ''], ['the git folder', NAMES.gitDir]])(
  'purges when other users can write %s and it has the sticky bit (mode 1777)', (_label, folder) => {
    const p = installed(true);
    chmodSync(join(p.root, folder), 0o1777);
    expect(purgeData(p)).toEqual(ok(undefined));
    expect(existsSync(dataPath(p.root))).toBe(false);
    expect(existsSync(anchorPath(p.root))).toBe(false);
  },
);

it('refuses a purge when other users can write the git folder, and removes nothing', () => {
  const p = installed(true);
  chmodSync(join(p.root, NAMES.gitDir), 0o777);
  const before = snapshot(p.root);
  expect(purgeData(p)).toEqual(err('UNTRUSTED_FILE'));
  expect(snapshot(p.root)).toEqual(before);
});

it('purges when only the group can write the git folder (mode 775)', () => {
  const p = installed(true);
  chmodSync(join(p.root, NAMES.gitDir), 0o775);
  expect(purgeData(p)).toEqual(ok(undefined));
  expect(existsSync(dataPath(p.root))).toBe(false);
  expect(existsSync(anchorPath(p.root))).toBe(false);
});

it('refuses a purge when a folder of the tree can be written by the group, and removes nothing', () => {
  const p = installed(true);
  chmodSync(dataPath(p.root, NAMES.archiveDir), 0o770);
  const before = snapshot(p.root);
  expect(purgeData(p)).toEqual(err('UNTRUSTED_FILE'));
  expect(snapshot(p.root)).toEqual(before);
});

it('refuses to finish a purge in a project folder that other users can write, says so, and finishes after the mode is fixed', () => {
  const p = killedAfter('renamed', true);
  chmodSync(p.root, 0o777);
  expect(findPurgeLeftover(p.root)).toEqual(ok({ root: p.root, folders: 1, anchor: true, removalRefused: true }));
  const before = snapshot(p.root);
  expect(finishPurge(p.root)).toEqual(err('UNTRUSTED_FILE'));
  expect(snapshot(p.root)).toEqual(before);
  chmodSync(p.root, 0o775);
  expect(findPurgeLeftover(p.root)).toEqual(ok({ root: p.root, folders: 1, anchor: true, removalRefused: false }));
  expect(finishPurge(p.root)).toEqual(ok(true));
});

it('keeps a leftover folder in a project folder that other users can write when init runs, and removes it after the mode is fixed', () => {
  const root = fresh(false);
  const folder = leftoverFolder(root, OWN);
  chmodSync(root, 0o777);
  const before = snapshot(folder);
  unwrap(createProject(plan(root)));
  expect(snapshot(folder)).toEqual(before);
  chmodSync(root, 0o700);
  unwrap(createProject(plan(root)));
  expect(existsSync(folder)).toBe(false);
});

it('removes a leftover folder when init runs in a project folder that only the group can write (mode 775)', () => {
  const root = fresh(false);
  const folder = leftoverFolder(root, OWN);
  chmodSync(root, 0o775);
  unwrap(createProject(plan(root)));
  expect(existsSync(folder)).toBe(false);
});
