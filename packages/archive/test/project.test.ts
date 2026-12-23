import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES, ok } from '@internal/contract';
import { expect, it } from 'vitest';
import { emptyRoot, initializedRoot, OTHER_ID, PROJECT_ID, projectBytes, unwrap } from '../../../tests/helpers/archive-project.js';
import { fixtureBatch, OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import { initGitRepo, runGit } from '../../../tests/helpers/git.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { createProject } from '../src/install/data-folder.js';
import { install } from '../src/install/install.js';
import { preflightInit } from '../src/install/preflight.js';
import { checkActiveProject, checkActiveProjectFast, checkInstallRoot, resolveProject } from '../src/project.js';
import { findHeader } from '../src/store/headers.js';
import { writeBatch } from '../src/store/writer.js';

const probe = () => ok(undefined);
const init = (root: string) => createProject(unwrap(preflightInit(root, { probe })));

it('keeps a new Git store complete and outside status, add and clean', () => {
  const root = emptyRoot(true);
  const p = unwrap(init(root));
  const store = join(root, NAMES.gitDir, NAMES.gitStoreDir);
  expect(p).toMatchObject({ storeDir: store });
  const before = snapshot(store);
  expect(Object.hasOwn(before, NAMES.project)).toBe(true);
  expect(runGit(root, ['status', '--porcelain'])).toBe('');
  runGit(root, ['add', '-A']);
  expect(runGit(root, ['ls-files'])).toBe('');
  runGit(root, ['clean', '-fdx']);
  expect(snapshot(store)).toEqual(before);
  expect(checkActiveProject(root)).toEqual(ok(p));
  expect(install(p)).toEqual(ok(undefined));
  expect(existsSync(join(store, NAMES.archiveDir, NAMES.install))).toBe(true);
  expect(existsSync(join(root, NAMES.dataDir))).toBe(false);
});

it('creates a new store under the project root without Git', () => {
  const root = emptyRoot();
  expect(init(root)).toMatchObject({ value: { storeDir: join(root, NAMES.dataDir) } });
  expect(existsSync(join(root, NAMES.dataDir, NAMES.project))).toBe(true);
});

it('keeps an anchored legacy store and its identity', () => {
  const root = initializedRoot(true);
  const legacy = join(root, NAMES.dataDir);
  const before = readFileSync(join(legacy, NAMES.project));
  expect(init(root)).toMatchObject({ value: { storeDir: legacy, projectId: PROJECT_ID } });
  expect(readFileSync(join(legacy, NAMES.project))).toEqual(before);
  const fast = unwrap(checkActiveProjectFast(unwrap(resolveProject(root))));
  const full = unwrap(checkActiveProject(root));
  unwrap(writeBatch(fast, fixtureBatch(SESSION, 0, 1)));
  unwrap(writeBatch(full, fixtureBatch(OTHER_SESSION, 0, 1)));
  expect(findHeader(full, SESSION)).toMatchObject({ value: { session_id: SESSION } });
  expect(findHeader(full, OTHER_SESSION)).toMatchObject({ value: { session_id: OTHER_SESSION } });
  expect(existsSync(join(root, NAMES.gitDir, NAMES.gitStoreDir))).toBe(false);
});

it.each(['store mode', 'marker mode', 'invalid marker', 'missing marker'])(
  'refuses a legacy store with an anchor when the identity cannot be checked: %s', form => {
    const root = initializedRoot(true);
    const legacy = join(root, NAMES.dataDir);
    const marker = join(legacy, NAMES.project);
    if (form === 'store mode') chmodSync(legacy, 0o755);
    if (form === 'marker mode') chmodSync(marker, 0o644);
    if (form === 'invalid marker') writeFileSync(marker, '{}');
    if (form === 'missing marker') unlinkSync(marker);
    const before = snapshot(legacy);
    expect(preflightInit(root, { probe })).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
    expect(snapshot(legacy)).toEqual(before);
    expect(existsSync(join(root, NAMES.gitDir, NAMES.gitStoreDir))).toBe(false);
  },
);

it.each(['no anchor', 'other id', 'other tool without anchor'])('leaves a non-matching .archive intact: %s', form => {
  const root = emptyRoot(true);
  const legacy = join(root, NAMES.dataDir);
  mkdirSync(legacy, { mode: 0o700 });
  writeFileSync(join(legacy, NAMES.project), form === 'other tool without anchor' ? '{}' : projectBytes(), { mode: 0o600 });
  if (form === 'other id') writeFileSync(join(root, NAMES.gitDir, NAMES.anchor), `${OTHER_ID}\n`, { mode: 0o600 });
  runGit(root, ['add', '--', NAMES.dataDir]);
  const before = snapshot(legacy);
  expect(init(root)).toMatchObject({ value: { storeDir: join(root, NAMES.gitDir, NAMES.gitStoreDir) } });
  expect(snapshot(legacy)).toEqual(before);
});

it('prefers an existing common store to a legacy copy with the same identity', () => {
  const root = emptyRoot(true);
  const p = unwrap(init(root));
  const legacy = join(root, NAMES.dataDir);
  mkdirSync(legacy, { mode: 0o700 });
  writeFileSync(join(legacy, NAMES.project), projectBytes(p.projectId), { mode: 0o600 });
  runGit(root, ['add', '--', NAMES.dataDir]);
  expect(checkActiveProject(root)).toMatchObject({ value: { storeDir: join(root, NAMES.gitDir, NAMES.gitStoreDir) } });
});

function expectRefused(root: string, tree: string): void {
  const before = snapshot(tree);
  expect(preflightInit(root, { probe })).toMatchObject({ error: { code: 'NOT_A_PROJECT' } });
  expect(snapshot(tree)).toEqual(before);
}

it('refuses a separate Git folder named .git and changes no file', () => {
  const root = emptyRoot();
  const holder = join(root, 'holder');
  mkdirSync(holder);
  runGit(root, ['init', '--separate-git-dir', join(holder, NAMES.gitDir), '--template=']);
  expectRefused(root, root);
});

it('refuses a submodule with an embedded Git folder and changes no file', () => {
  const root = emptyRoot(true);
  const sub = join(root, 'sub');
  mkdirSync(sub);
  initGitRepo(sub);
  runGit(sub, ['commit', '--allow-empty', '-m', 'fixture']);
  const head = runGit(sub, ['rev-parse', 'HEAD']).trim();
  runGit(root, ['update-index', '--add', '--cacheinfo', `160000,${head},sub`]);
  expect(runGit(sub, ['rev-parse', '--show-superproject-working-tree']).trim()).toBe(root);
  expectRefused(sub, root);
});

it('refuses init in a bare repository and changes no file', () => {
  const root = emptyRoot();
  runGit(root, ['init', '--bare', '--template=']);
  expectRefused(root, root);
});

it('maps a linked worktree and its subfolder to the main root', () => {
  const root = emptyRoot(true);
  const p = unwrap(init(root));
  runGit(root, ['commit', '--allow-empty', '-m', 'fixture']);
  const linked = join(homedir(), 'linked-worktree');
  runGit(root, ['worktree', 'add', '--detach', linked]);
  const sub = join(linked, 'sub');
  mkdirSync(sub);
  expect(resolveProject(sub)).toMatchObject({ value: { root, commonDir: join(root, NAMES.gitDir), storeDir: p.storeDir } });
  expect(checkActiveProject(sub)).toEqual(ok(p));
});

it('finds the nearest non-Git project and rejects a bare repository', () => {
  const root = initializedRoot();
  const sub = join(root, 'sub');
  mkdirSync(sub);
  expect(resolveProject(sub)).toMatchObject({ value: { root, commonDir: null } });
  const bare = mkdtempSync(join(homedir(), 'bare-'));
  runGit(bare, ['init', '--bare', '--template=']);
  expect(resolveProject(bare)).toMatchObject({ error: { code: 'NOT_A_PROJECT' } });
});

it('refuses home and slash for init', () => {
  for (const root of ['/', realpathSync(homedir())]) {
    expect(checkInstallRoot(root)).toMatchObject({ error: { code: 'ROOT_REFUSED' } });
  }
});

it('does not fall back when Git reports an unsupported common directory', () => {
  const root = initializedRoot();
  runGit(root, ['init', '--separate-git-dir', join(homedir(), 'elsewhere'), '--template=']);
  expect(resolveProject(root)).toMatchObject({ error: { code: 'NOT_A_PROJECT' } });
});

it('refuses a Git marker that no longer leads to a repository', () => {
  const root = initializedRoot();
  mkdirSync(join(root, NAMES.gitDir));
  expect(resolveProject(root)).toMatchObject({ error: { code: 'NOT_A_PROJECT' } });
});

it('checks the same anchor in fast and full mode', () => {
  const root = initializedRoot(true);
  const resolved = unwrap(resolveProject(root));
  expect(checkActiveProjectFast(resolved)).toEqual(ok({ root, storeDir: join(root, NAMES.dataDir), projectId: PROJECT_ID }));
  const anchor = join(root, NAMES.gitDir, NAMES.anchor);
  writeFileSync(anchor, OTHER_ID);
  expect(checkActiveProject(root)).toMatchObject({ error: { code: 'NOT_ACTIVE' } });
  unlinkSync(anchor);
  expect(checkActiveProjectFast(resolved)).toMatchObject({ error: { code: 'NOT_ACTIVE' } });
});

it('refuses a project with malformed UTF-8 in a text field', () => {
  const root = initializedRoot();
  const path = join(root, NAMES.dataDir, NAMES.project);
  const bytes = Buffer.from(JSON.stringify({
    schema: 1, project_id: PROJECT_ID, created_at: '2026-12-14T00:00:00Z', remote: 'fixture',
  }));
  bytes[bytes.indexOf('fixture')] = 0xff;
  writeFileSync(path, bytes);
  expect(checkActiveProject(root)).toMatchObject({ error: { code: 'NOT_ACTIVE' } });
});

it('rejects a wrong-mode project file and an untrusted Git anchor', () => {
  const root = initializedRoot(true);
  chmodSync(join(root, NAMES.gitDir, NAMES.anchor), 0o644);
  expect(checkActiveProject(root)).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
  chmodSync(join(root, NAMES.dataDir, NAMES.project), 0o644);
  expect(checkActiveProject(root)).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
});

it('adds the tracked and ignore checks only in full mode', () => {
  const root = initializedRoot(true);
  const resolved = unwrap(resolveProject(root));
  runGit(root, ['add', '-f', '--', join(NAMES.dataDir, NAMES.project)]);
  expect(checkActiveProjectFast(resolved).ok).toBe(true);
  expect(checkActiveProject(root)).toMatchObject({ error: { code: 'TRACKED_FILES' } });
  runGit(root, ['rm', '--cached', '-f', '--', join(NAMES.dataDir, NAMES.project)]);
  unlinkSync(join(root, NAMES.dataDir, NAMES.ignoreFile));
  expect(checkActiveProject(root)).toMatchObject({ error: { code: 'NOT_IGNORED' } });
});

it('does not let tracked settings influence the active project check', () => {
  const root = initializedRoot();
  initGitRepo(root);
  writeFileSync(join(root, NAMES.gitDir, NAMES.anchor), PROJECT_ID, { mode: 0o600 });
  writeFileSync(join(root, NAMES.dataDir, NAMES.ignoreFile), '*\n', { mode: 0o600 });
  mkdirSync(join(root, NAMES.claudeDir));
  const settings = join(NAMES.claudeDir, NAMES.settingsLocal);
  writeFileSync(join(root, settings), '{}');
  runGit(root, ['add', '--', settings]);
  expect(checkActiveProject(root).ok).toBe(true);
});
