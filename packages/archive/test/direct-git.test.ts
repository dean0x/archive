import { spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { emptyRoot } from '../../../tests/helpers/archive-project.js';
import { runGit } from '../../../tests/helpers/git.js';
import { findDirectGit } from '../src/direct-git.js';

function fixture() {
  const root = emptyRoot();
  const paths = {
    launcher: join(root, 'apple/bin/git'),
    selectionLinks: [join(root, 'select/developer_dir'), join(root, 'db/xcode_select_link')] as const,
    legacyEntries: [join(root, 'old/xcode_dir_link'), join(root, 'old/xcode_dir_path')] as const,
    defaultFolders: [join(root, 'Xcode.app/Contents/Developer'), join(root, 'CommandLineTools')] as const,
  };
  const earlier = join(root, 'earlier');
  mkdirSync(earlier);
  file(paths.launcher, 0o755);
  const env = { PATH: `${earlier}${delimiter}${dirname(paths.launcher)}` };
  const rootStatus = (path: string) => {
    const stat = lstatSync(path);
    // Simulate root ownership. Leave test modes intact below the fixture root.
    const mode = path.startsWith(`${root}/`) ? stat.mode : stat.mode & ~0o002;
    return { mode, uid: 0, isFile: () => stat.isFile(), isDirectory: () => stat.isDirectory() };
  };
  const lookup = (platform: NodeJS.Platform, inputEnv: NodeJS.ProcessEnv = env, stat = rootStatus) =>
    findDirectGit(platform, inputEnv, paths, stat);
  return { root, earlier, paths, env, lookup, rootStatus };
}

function file(path: string, mode = 0o644): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '', { mode });
  return path;
}

function developer(folder: string): string {
  file(join(folder, 'usr/lib/libxcrun.dylib'));
  return file(join(folder, 'usr/bin/git'), 0o755);
}

function link(target: string, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
}

it('uses PATH Git on another platform', () => {
  const { paths, lookup } = fixture();
  developer(paths.defaultFolders[0]);
  expect(lookup('linux')).toBeUndefined();
});

it.each(['DEVELOPER_DIR', 'TOOLCHAINS'])('uses PATH Git when %s is set, even to an empty value', key => {
  const { paths, env, lookup } = fixture();
  developer(paths.defaultFolders[0]);
  expect(lookup('darwin', { ...env, [key]: '' })).toBeUndefined();
});

it.each(['file', 'dangling link', 'directory'])('uses PATH Git for an earlier git entry: %s', kind => {
  const { paths, lookup, earlier } = fixture();
  developer(paths.defaultFolders[0]);
  const prior = join(earlier, 'git');
  if (kind === 'file') file(prior);
  else if (kind === 'directory') mkdirSync(prior);
  else symlinkSync(join(earlier, 'absent'), prior);
  expect(lookup('darwin')).toBeUndefined();
});

it.each(['', '.', 'relative/bin'])('uses PATH Git for an earlier empty or relative PATH entry: %j', prior => {
  const { paths, env, lookup } = fixture();
  developer(paths.defaultFolders[0]);
  expect(lookup('darwin', { PATH: `${prior}${delimiter}${env.PATH}` })).toBeUndefined();
});

it('uses PATH Git when PATH is absent', () => {
  const { paths, lookup } = fixture();
  developer(paths.defaultFolders[0]);
  expect(lookup('darwin', {})).toBeUndefined();
});

it('uses PATH Git when the launcher is not executable', () => {
  const { paths, lookup } = fixture();
  developer(paths.defaultFolders[0]);
  chmodSync(paths.launcher, 0o644);
  expect(lookup('darwin')).toBeUndefined();
});

it.each([0, 1] as const)('uses default developer folder %s when the earlier choices are absent', index => {
  const { paths, lookup } = fixture();
  const expected = developer(paths.defaultFolders[index]);
  if (index === 0) developer(paths.defaultFolders[1]);
  expect(lookup('darwin')).toBe(expected);
});

it.each([0, 1] as const)('uses developer selection link %s ahead of later choices', index => {
  const { paths, lookup, root } = fixture();
  const selected = join(root, 'Selected Tools');
  const expected = file(join(selected, 'usr/bin/git'), 0o755);
  link(selected, paths.selectionLinks[index]);
  if (index === 0) link(paths.defaultFolders[0], paths.selectionLinks[1]);
  developer(paths.defaultFolders[0]);
  expect(lookup('darwin')).toBe(expected);
});

it.each([
  'broken', 'relative', 'file', 'not a symlink', 'non-normalized', 'control',
] as const)('uses PATH Git for a %s selection link', kind => {
  const { root, paths, lookup } = fixture();
  const [first, second] = paths.selectionLinks;
  const fallback = paths.defaultFolders[0];
  developer(fallback);
  link(fallback, second);
  if (kind === 'not a symlink') file(first);
  else {
    const targets = {
      broken: join(root, 'absent'), relative: '../Xcode.app/Contents/Developer',
      file: file(join(root, 'not-a-folder')), control: `${fallback}\n`, 'non-normalized': `${fallback}/../Developer`,
    };
    link(targets[kind], first);
  }
  expect(lookup('darwin')).toBeUndefined();
});

it.each([0, 1] as const)('uses PATH Git when old selection entry %s exists', index => {
  const { root, paths, lookup } = fixture();
  developer(paths.defaultFolders[0]);
  link(join(root, 'absent'), paths.legacyEntries[index]);
  expect(lookup('darwin')).toBeUndefined();
});

it('uses PATH Git when only Xcode beta is available', () => {
  const { root, lookup } = fixture();
  developer(join(root, 'Xcode-beta.app/Contents/Developer'));
  expect(lookup('darwin')).toBeUndefined();
});

it('uses PATH Git after a status error other than ENOENT', () => {
  const { paths, lookup } = fixture();
  file(paths.defaultFolders[0]);
  developer(paths.defaultFolders[1]);
  expect(lookup('darwin')).toBeUndefined();
});

it.each(['absent', 'not executable', 'link', 'writable file', 'writable folder'])('uses PATH Git when direct Git is %s', kind => {
  const { paths, lookup } = fixture();
  const [first, second] = paths.defaultFolders;
  const later = developer(second);
  file(join(first, 'usr/lib/libxcrun.dylib'));
  const path = join(first, 'usr/bin/git');
  if (kind === 'link') link(later, path);
  else if (kind !== 'absent') {
    file(path, kind === 'not executable' ? 0o644 : 0o755);
    if (kind === 'writable file') chmodSync(path, 0o757);
    if (kind === 'writable folder') chmodSync(dirname(path), 0o757);
  }
  expect(lookup('darwin')).toBeUndefined();
});

it.each(['git', 'usr'])('uses PATH Git when %s is not owned by root', name => {
  const { paths, rootStatus, lookup } = fixture();
  const folder = paths.defaultFolders[0];
  const git = developer(folder);
  const notRoot = name === 'git' ? git : join(folder, name);
  expect(lookup('darwin', undefined, path => ({ ...rootStatus(path), uid: path === notRoot ? 501 : 0 }))).toBeUndefined();
});

it('uses PATH Git when a folder above the Git folder is writable by all users', () => {
  const { paths, lookup } = fixture();
  const folder = paths.defaultFolders[0];
  developer(folder);
  chmodSync(join(folder, 'usr'), 0o757);
  expect(lookup('darwin')).toBeUndefined();
});

it('uses PATH Git when a folder above the Git folder is a symlink', () => {
  const { root, paths, lookup } = fixture();
  const actual = join(root, 'actual');
  developer(actual);
  link(join(actual, 'usr'), join(paths.defaultFolders[0], 'usr'));
  expect(lookup('darwin')).toBeUndefined();
});

const TRACKED = 'tracked.txt';
const IGNORED = 'user-ignore.txt';
const LAYOUT = [
  'rev-parse', '--path-format=absolute', '--git-common-dir', '--absolute-git-dir', '--show-toplevel',
  '--is-inside-work-tree', '--is-bare-repository',
];

function commitFixture(root: string): void {
  writeFileSync(join(root, TRACKED), 'fixture\n');
  runGit(root, ['add', '--', TRACKED]);
  runGit(root, ['commit', '-m', 'fixture']);
}

function hasRootPath(path: string): boolean {
  const parts = path.split('/').map((_, n, all) => all.slice(0, n + 1).join('/') || '/');
  return realpathSync.native(path) === path && parts.every(part => {
    const { uid, mode } = lstatSync(part);
    return uid === 0 && (mode & 0o002) === 0;
  });
}

it.skipIf(process.platform !== 'darwin')('matches Apple Git and xcrun on macOS', ({ skip }) => {
  const home = emptyRoot();
  const temp = join(home, 'tmp');
  mkdirSync(temp);
  const env = {
    PATH: '/usr/bin:/bin', HOME: home, TMPDIR: temp, LC_ALL: 'C',
    GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_DISCOVERY_ACROSS_FILESYSTEM: '1',
  };
  const run = (program: string, args: readonly string[], cwd: string) => {
    const { error, status, stdout, stderr } = spawnSync(program, args, { cwd, env, timeout: 20_000, killSignal: 'SIGKILL' });
    expect(error).toBeUndefined();
    return { status, stdout, stderr };
  };
  const deps = run('/usr/bin/dyld_info', ['-dependents', '/usr/bin/git'], home);
  expect(deps.status).toBe(0);
  if (!deps.stdout.toString().includes('/usr/lib/libxcselect.dylib')) skip();
  const xcrun = run('/usr/bin/xcrun', ['-f', 'git'], home);
  expect(xcrun.status).toBe(0);
  const xcrunGit = xcrun.stdout.toString().trim();
  // Some Macs keep Xcode behind a symlink or give it to a user. The hook then uses the launcher.
  expect(findDirectGit(process.platform, env)).toBe(hasRootPath(xcrunGit) ? xcrunGit : undefined);

  const main = emptyRoot(true);
  const source = emptyRoot(true);
  commitFixture(main);
  commitFixture(source);
  const worktree = join(emptyRoot(), 'linked');
  const submodule = join(main, 'submodule');
  runGit(main, ['worktree', 'add', '--detach', worktree]);
  runGit(main, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--', source, 'submodule']);
  writeFileSync(join(home, '.gitconfig'), '[core]\n\texcludesFile = ~/global-ignore\n');
  writeFileSync(join(home, 'global-ignore'), `${IGNORED}\n`);
  const tracked = ['--literal-pathspecs', 'ls-files', '-z', '--', TRACKED];
  const ignored = ['check-ignore', '-q', '--', IGNORED];
  const outside = emptyRoot();
  for (const cwd of [main, worktree, submodule, outside]) {
    for (const args of [LAYOUT, [...LAYOUT, '--show-superproject-working-tree'], tracked, ignored]) {
      const launcher = run('/usr/bin/git', args, cwd);
      expect(run(xcrunGit, args, cwd)).toEqual(launcher);
      expect(launcher.status).toBe(cwd === outside ? 128 : 0);
      if (cwd !== outside && args === tracked) expect(launcher.stdout.toString()).toBe(`${TRACKED}\0`);
    }
  }
}, 120_000);
