import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import { beforeEach, expect, it, vi } from 'vitest';
import { emptyRoot, initializedRoot } from '../../../tests/helpers/archive-project.js';
import { initGitRepo, runGit } from '../../../tests/helpers/git.js';
import { statPath } from '../src/fsx.js';
import { gitCommonDir, gitIgnored, gitTracked, gitWorktrees } from '../src/git.js';
import { resolveHookProject, resolveProject } from '../src/project.js';
import { projectFolders } from '../src/public-guards.js';
import { rulesFor } from '../src/system.js';

vi.mock('node:child_process', { spy: true });
vi.mock('../src/fsx.js', { spy: true });

const gitCalls = vi.mocked(execFileSync);
const SUPERPROJECT = '--show-superproject-working-tree';
beforeEach(() => { gitCalls.mockReset(); });

it('runs one Git command without the superproject option for a plain project', () => {
  const root = emptyRoot(true);
  expect(gitCommonDir(root)).toEqual(ok(join(root, NAMES.gitDir)));
  expect(gitCalls).toHaveBeenCalledTimes(1);
  expect(gitCalls.mock.calls[0]?.[1]).not.toContain(SUPERPROJECT);
});

it('uses the superproject option when a marker stat fails', () => {
  const root = emptyRoot(true);
  vi.mocked(statPath).mockReturnValueOnce(err('UNTRUSTED_FILE'));
  expect(gitCommonDir(root)).toEqual(ok(join(root, NAMES.gitDir)));
  expect(gitCalls).toHaveBeenCalledTimes(1);
  expect(gitCalls.mock.calls[0]?.[1]).toContain(SUPERPROJECT);
});

it('counts a dangling ancestor marker as a second marker', () => {
  const parent = emptyRoot();
  symlinkSync(join(parent, 'absent'), join(parent, 'HEAD'));
  const root = join(parent, 'project');
  mkdirSync(root);
  initGitRepo(root);
  expect(gitCommonDir(root)).toEqual(ok(join(root, NAMES.gitDir)));
  expect(gitCalls).toHaveBeenCalledTimes(1);
  expect(gitCalls.mock.calls[0]?.[1]).toContain(SUPERPROJECT);
});

it('resolves a symlink to a subfolder of a plain project', () => {
  const root = emptyRoot(true);
  const subfolder = join(root, 'subfolder');
  const link = join(emptyRoot(), 'link');
  mkdirSync(subfolder);
  symlinkSync(subfolder, link, 'dir');
  expect(gitCommonDir(link)).toEqual(ok(join(root, NAMES.gitDir)));
  expect(gitCalls).toHaveBeenCalledTimes(1);
  expect(gitCalls.mock.calls[0]?.[1]).not.toContain(SUPERPROJECT);
});

it.each(['normal', 'embedded', 'bare-ancestor'])('refuses a %s submodule that Git reports', form => {
  const root = emptyRoot(form !== 'bare-ancestor');
  if (form === 'bare-ancestor') runGit(root, ['init', '--bare', '--template=']);
  const submodule = join(root, 'submodule');
  if (form === 'normal') {
    const source = emptyRoot(true);
    runGit(source, ['commit', '--allow-empty', '-m', 'fixture']);
    runGit(root, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--', source, 'submodule']);
  } else {
    mkdirSync(submodule);
    initGitRepo(submodule);
    runGit(submodule, ['commit', '--allow-empty', '-m', 'fixture']);
    const head = runGit(submodule, ['rev-parse', 'HEAD']).trim();
    runGit(root, ['update-index', '--add', '--cacheinfo', `160000,${head},submodule`]);
  }
  expect(runGit(submodule, ['rev-parse', SUPERPROJECT]).trim()).toBe(root);
  expect(gitCommonDir(submodule)).toEqual(err('NOT_A_PROJECT'));
  expect(gitCalls).toHaveBeenCalledTimes(1);
  expect(gitCalls.mock.calls[0]?.[1]).toContain(SUPERPROJECT);
});

it('repeats the Git command when the only marker is above the reported top', () => {
  const root = emptyRoot(true);
  const top = join(root, 'work');
  mkdirSync(top);
  runGit(root, ['config', 'core.worktree', top]);
  expect(runGit(top, ['rev-parse', '--show-toplevel']).trim()).toBe(top);
  expect(gitCommonDir(top)).toEqual(err('NOT_A_PROJECT'));
  expect(gitCalls).toHaveBeenCalledTimes(2);
  expect(gitCalls.mock.calls[0]?.[1]).not.toContain(SUPERPROJECT);
  expect(gitCalls.mock.calls[1]?.[1]).toContain(SUPERPROJECT);
});

it('refuses a layout when its Git folder is absent', () => {
  const root = emptyRoot();
  const missing = join(root, NAMES.gitDir);
  gitCalls.mockReturnValueOnce(Buffer.from(`${missing}\n${missing}\n${root}\ntrue\nfalse\n`));

  expect(gitCommonDir(root, {}, rulesFor('win32'))).toEqual(err('NOT_A_PROJECT'));
});

it('leaves a missing worktree out of the list', () => {
  const root = emptyRoot();
  const missing = join(root, 'absent');
  gitCalls.mockReturnValueOnce(Buffer.from(`worktree ${root}\n\nworktree ${missing}\n\n`));

  expect(gitWorktrees(root, rulesFor('win32'))).toEqual(ok([realpathSync.native(root)]));
});

it('resolves a linked worktree within its main checkout', () => {
  const main = emptyRoot(true);
  const linked = join(main, 'linked');
  runGit(main, ['commit', '--allow-empty', '-m', 'fixture']);
  runGit(main, ['worktree', 'add', '--detach', linked]);
  expect(gitCommonDir(linked)).toEqual(ok(join(main, NAMES.gitDir)));
  expect(gitCalls).toHaveBeenCalledTimes(2);
  expect(gitCalls.mock.calls[0]?.[1]).toContain(SUPERPROJECT);
});

function linkedCheckout(relativePaths = false) {
  const main = emptyRoot(true);
  const linked = join(emptyRoot(), 'linked');
  runGit(main, ['commit', '--allow-empty', '-m', 'fixture']);
  if (relativePaths) runGit(main, ['config', 'worktree.useRelativePaths', 'true']);
  runGit(main, ['worktree', 'add', '--detach', linked]);
  const common = join(main, NAMES.gitDir);
  const admin = join(common, NAMES.gitWorktreesDir, 'linked');
  return { admin, common, linked, main };
}

it.each([false, true])('opens a linked worktree through a linked folder (relative: %s)', relativePath => {
  const { admin, common, linked } = linkedCheckout();
  const alias = join(emptyRoot(), 'alias');
  symlinkSync(join(linked, '..'), alias, 'dir');
  const checkout = join(alias, 'linked');
  const marker = join(checkout, NAMES.gitDir);
  writeFileSync(join(admin, 'gitdir'), `${relativePath ? relative(admin, marker) : marker}\n`);

  expect(gitCommonDir(checkout)).toEqual(ok(common));
  expect(gitCalls).toHaveBeenCalledTimes(2);
});

it.each([false, true])('opens a moved worktree only after a repair in the main checkout (relative paths: %s)', relativePaths => {
  const { linked, common, main } = linkedCheckout(relativePaths);
  // Another folder depth makes a relative link of the worktree point to no folder.
  const parent = join(emptyRoot(), 'one', 'two');
  mkdirSync(parent, { recursive: true });
  const moved = join(parent, 'moved');
  renameSync(linked, moved);

  expect.soft(gitCommonDir(moved).ok).toBe(false);
  runGit(main, ['worktree', 'repair', moved]);
  expect(gitCommonDir(moved)).toEqual(ok(common));
});

it('refuses a linked worktree whose marker points to another file', () => {
  const { admin, common, linked } = linkedCheckout();
  const marker = join(linked, NAMES.gitDir);
  const saved = `${marker}.saved`;
  renameSync(marker, saved);
  symlinkSync(saved, marker);
  gitCalls.mockReturnValueOnce(Buffer.from(`${common}\n${admin}\n${linked}\ntrue\nfalse\n`));

  expect(gitCommonDir(linked, {}, rulesFor('win32'))).toEqual(err('NOT_A_PROJECT'));
});

it.each(['absent', 'link'] as const)('refuses a worktree with an %s project record', form => {
  const { admin, linked } = linkedCheckout();
  const file = join(admin, 'gitdir');
  if (form === 'absent') unlinkSync(file);
  else {
    const moved = `${file}.saved`;
    renameSync(file, moved);
    symlinkSync(moved, file);
  }

  expect(gitCommonDir(linked)).toEqual(err('NOT_A_PROJECT'));
});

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

it('says in one call whether Git tracks any of the files that it is asked about', () => {
  const root = emptyRoot(true);
  writeFileSync(join(root, 'kept'), 'x');
  runGit(root, ['add', '--', 'kept']);
  gitCalls.mockClear();

  expect([gitTracked(root, 'one', 'kept'), gitTracked(root, 'one', 'two')]).toEqual([ok(true), ok(false)]);
  expect(gitCalls).toHaveBeenCalledTimes(2);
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

it.each(['ENOENT', 'EACCES'])('retries once with PATH Git after direct start fails with %s', code => {
  const root = emptyRoot(true);
  const direct = join(root, 'direct-git');
  if (code === 'EACCES') writeFileSync(direct, '', { mode: 0o600 });
  expect(gitCommonDir(root, { directGit: direct })).toEqual(ok(join(root, NAMES.gitDir)));
  expect(gitCalls.mock.calls.map(([program]) => program)).toEqual([direct, 'git']);
});

it('does not retry if both starts fail', () => {
  const root = emptyRoot();
  const direct = join(root, 'direct-git');
  const fail = () => { throw Object.assign(new Error(), { code: 'ENOENT', status: null }); };
  gitCalls.mockImplementationOnce(fail).mockImplementationOnce(fail);
  expect(gitCommonDir(root, { directGit: direct })).toEqual(err('GIT_FAILED'));
  expect(gitCalls.mock.calls.map(([program]) => program)).toEqual([direct, 'git']);
});

it.each([
  { cause: { code: 'ETIMEDOUT', status: null }, code: 'GIT_FAILED' as const },
  { cause: { code: 'ENOENT', status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }, code: 'NOT_A_PROJECT' as const },
])('does not retry a direct call with $cause', ({ cause, code }) => {
  const root = emptyRoot();
  const direct = join(root, 'direct-git');
  gitCalls.mockImplementationOnce(() => { throw Object.assign(new Error(), cause); });
  expect(gitCommonDir(root, { directGit: direct })).toEqual(err(code));
  expect(gitCalls.mock.calls.map(([program]) => program)).toEqual([direct]);
});

/** Git that needs `ms` for each answer, without the real wait: a caller with a shorter limit stops it. */
async function gitAnswersAfter(ms: number): Promise<void> {
  const actual = await vi.importActual<{ execFileSync: typeof execFileSync }>('node:child_process');
  gitCalls.mockImplementation(((...call: Parameters<typeof execFileSync>) => {
    const limit = (call[2] as { timeout?: number }).timeout ?? Number.POSITIVE_INFINITY;
    if (limit < ms) throw Object.assign(new Error(), { code: 'ETIMEDOUT', status: null });
    return actual.execFileSync(...call);
  }) as typeof execFileSync);
}

it('waits for a late Git in a command, but not in a hook', async () => {
  const root = initializedRoot(true);
  await gitAnswersAfter(5_000);
  expect(resolveProject(root)).toMatchObject({ ok: true, value: { root } });
  expect(resolveHookProject(root)).toEqual(err('GIT_FAILED'));
});

it.each([
  ['SessionStart', 2_500, true], ['SessionStart', 3_500, false], ['Stop', 2_500, false], [undefined, 2_500, false],
] as const)('at the hook event %s, a Git that needs %i ms gives a project: %s', async (event, ms, found) => {
  const root = initializedRoot(true);
  await gitAnswersAfter(ms);
  expect(resolveHookProject(root, undefined, undefined, event).ok).toBe(found);
});

it('gives all Git calls of one session start three seconds together', async () => {
  const root = initializedRoot(true);
  runGit(root, ['commit', '--allow-empty', '-m', 'first']);
  const linked = `${root}-linked`;
  runGit(root, ['worktree', 'add', linked]);
  expect(resolveHookProject(linked, undefined, undefined, 'SessionStart')).toMatchObject({ ok: true, value: { root } });
  expect(gitCalls.mock.calls.length).toBeGreaterThan(1);

  gitCalls.mockClear();
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    await gitAnswersAfter(2_000);
    const answer = gitCalls.getMockImplementation()!;
    gitCalls.mockImplementation(((...call: Parameters<typeof execFileSync>) => {
      now += 2_000;
      return answer(...call);
    }) as typeof execFileSync);
    expect(resolveHookProject(linked, undefined, undefined, 'SessionStart')).toEqual(err('GIT_FAILED'));
  } finally {
    clock.mockRestore();
  }
  expect(gitCalls.mock.calls.map(call => (call[2] as { timeout?: number }).timeout)).toEqual([3_000, 1_000]);
});

it('says that Git gave no answer, not that the folder is no project', async () => {
  const root = initializedRoot(true);
  await gitAnswersAfter(60_000);
  expect(resolveProject(root)).toEqual(err('GIT_FAILED'));
  expect(gitTracked(root, 'file')).toEqual(err('GIT_FAILED'));
  expect(gitIgnored(root, 'file')).toEqual(err('GIT_FAILED'));
});

it('refuses a path with control characters', () => {
  expect(gitCommonDir('/example\n')).toMatchObject({ error: { code: 'NOT_A_PROJECT' } });
});

it('gives the root and each linked worktree as the folders of a project', () => {
  const root = emptyRoot(true);
  runGit(root, ['commit', '--allow-empty', '-m', 'fixture']);
  const linked = join(emptyRoot(), 'linked');
  runGit(root, ['worktree', 'add', '--detach', linked]);

  expect(projectFolders(root)).toEqual(ok([root, linked]));
});

it('asks Git nothing for the folders of a project with no Git folder, also inside a repository', () => {
  const above = emptyRoot(true);
  const root = join(above, 'project');
  mkdirSync(root);
  gitCalls.mockClear();

  expect(projectFolders(root)).toEqual(ok([root]));
  expect(gitCalls).not.toHaveBeenCalled();
});

it('gives no folders when Git gives no answer', async () => {
  const root = emptyRoot(true);
  await gitAnswersAfter(60_000);

  expect(projectFolders(root)).toEqual(err('GIT_FAILED'));
});

it.each([['a relative path', 'project'], ['control characters', '/example\n'], ['no text', 5]])(
  'refuses %s as a root of a project', (_name, root) => {
    expect(projectFolders(root as string)).toEqual(err('BAD_INPUT'));
  });
