import { chmodSync, mkdirSync, mkdtempSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES, ok } from '@internal/contract';
import { expect, it } from 'vitest';
import { initializedRoot, OTHER_ID, PROJECT_ID, unwrap } from '../../../tests/helpers/archive-project.js';
import { initGitRepo, runGit } from '../../../tests/helpers/git.js';
import { checkActiveProject, checkActiveProjectFast, checkInstallRoot, resolveProject } from '../src/project.js';

it('maps a linked worktree and its subfolder to the main root', () => {
  const root = initializedRoot(true);
  runGit(root, ['commit', '--allow-empty', '-m', 'fixture']);
  const linked = join(homedir(), 'linked-worktree');
  runGit(root, ['worktree', 'add', '--detach', linked]);
  const sub = join(linked, 'sub');
  mkdirSync(sub);
  expect(resolveProject(sub)).toMatchObject({ value: { root, commonDir: join(root, NAMES.gitDir) } });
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
  expect(checkActiveProjectFast(resolved)).toEqual(ok({ root, projectId: PROJECT_ID }));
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
