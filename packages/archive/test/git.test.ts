import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES, ok } from '@internal/contract';
import { expect, it, vi } from 'vitest';
import { initGitRepo, runGit } from '../../../tests/helpers/git.js';
import { gitCommonDir, gitIgnored, gitTracked } from '../src/git.js';

it('distinguishes no repository, an empty tracked set and a tracked path', () => {
  const root = realpathSync(mkdtempSync(join(homedir(), 'git ; ')));
  expect(gitCommonDir(root)).toEqual(ok(null));
  initGitRepo(root);
  expect(gitCommonDir(root)).toEqual(ok(join(root, NAMES.gitDir)));
  expect(gitTracked(root, NAMES.dataDir)).toEqual(ok(false));
  expect(gitIgnored(root, join(NAMES.dataDir, NAMES.archiveDir))).toEqual(ok(false));
  mkdirSync(join(root, NAMES.dataDir));
  writeFileSync(join(root, NAMES.dataDir, NAMES.project), '{}');
  runGit(root, ['add', '--', NAMES.dataDir]);
  expect(gitTracked(root, NAMES.dataDir)).toEqual(ok(true));
});

it('does not let inherited Git routing select another repository', () => {
  const root = realpathSync(mkdtempSync(join(homedir(), 'git-')));
  initGitRepo(root);
  vi.stubEnv('GIT_DIR', '/nonexistent');
  try {
    expect(gitCommonDir(root)).toEqual(ok(join(root, NAMES.gitDir)));
  } finally {
    vi.unstubAllEnvs();
  }
});

it('refuses a path with control characters', () => {
  expect(gitCommonDir('/example\n')).toMatchObject({ error: { code: 'NOT_A_PROJECT' } });
});
