import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, sep } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { expect, it } from 'vitest';
import { emptyRoot, initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { runGit } from '../../../tests/helpers/git.js';
import { acceptedSourceFolders } from '../src/capture/backfill.js';
import { findSession, locateSession } from '../src/capture/session-source.js';
import { encodeFolderName } from '../src/capture/source-root.js';
import { gitCommonDir } from '../src/git.js';
import { checkActiveProject } from '../src/project.js';
import { rulesFor } from '../src/system.js';

function source(root: string, folder: string, entry: object): string {
  mkdirSync(join(root, folder));
  const path = join(root, folder, `${SESSION}${NAMES.jsonlSuffix}`);
  writeFileSync(path, `${JSON.stringify(entry)}\n`);
  return path;
}

it('finds a session under another name for its project folder', () => {
  const p = unwrap(checkActiveProject(initializedRoot()));
  const root = emptyRoot();
  const main = source(root, 'other-name', { cwd: p.root });
  const folders = [encodeFolderName(p.root)];

  expect(findSession(p, root, folders, SESSION, undefined, {}, rulesFor('win32'))).toEqual(ok({
    folder: 'other-name', main: { key: 'main', path: main }, subagents: [],
  }));
  for (const host of ['darwin', 'linux'] as const) {
    expect(findSession(p, root, folders, SESSION, undefined, {}, rulesFor(host))).toEqual(err('NOT_FOUND'));
  }
});

it('keeps the Git error when only the second search finds a source', () => {
  const p = unwrap(checkActiveProject(initializedRoot()));
  const root = emptyRoot();
  source(root, 'other-name', { cwd: p.root });
  const cache = new Map([[p.root, err('GIT_FAILED')]]);

  expect(findSession(p, root, [encodeFolderName(p.root)], SESSION, cache, {}, rulesFor('win32')))
    .toEqual(err('GIT_FAILED'));
});

it('reports a source folder that it cannot list', () => {
  const p = unwrap(checkActiveProject(initializedRoot()));
  const file = source(emptyRoot(), 'other-name', { cwd: p.root });

  expect(findSession(p, file, [], SESSION, undefined, {}, rulesFor('win32'))).toEqual(err('UNTRUSTED_FILE'));
});

it('does not take a session from another project', () => {
  const p = unwrap(checkActiveProject(initializedRoot()));
  const root = emptyRoot();
  source(root, 'other-name', { cwd: initializedRoot() });

  expect(findSession(p, root, [], SESSION, undefined, {}, rulesFor('win32'))).toEqual(err('NOT_A_PROJECT'));
});

it('keeps the usual source when its first entry has no project folder yet', () => {
  const p = unwrap(checkActiveProject(initializedRoot()));
  const root = emptyRoot();
  const folder = encodeFolderName(p.root);
  source(root, folder, {});
  source(root, 'other-name', { cwd: p.root });

  expect(findSession(p, root, [folder], SESSION, undefined, {}, rulesFor('win32'))).toEqual(ok('no-cwd-yet'));
});

it('does not read a session through a linked source folder', () => {
  const p = unwrap(checkActiveProject(initializedRoot()));
  const root = emptyRoot();
  const other = emptyRoot();
  source(other, 'linked', { cwd: p.root });
  symlinkSync(join(other, 'linked'), join(root, 'linked'), 'junction');

  expect(findSession(p, root, [], SESSION, undefined, {}, rulesFor('win32'))).toEqual(err('NOT_FOUND'));
});

const windows = rulesFor('win32');

function gitProject(): ProjectRef {
  return unwrap(checkActiveProject(initializedRoot(true)));
}

function expectProjectAndSource(p: ProjectRef, cwd: string): void {
  const root = emptyRoot();
  const main = source(root, encodeFolderName(cwd), { cwd });
  const folders = unwrap(acceptedSourceFolders(p, root));

  expect(gitCommonDir(cwd, {}, windows)).toEqual(ok(join(p.root, NAMES.gitDir)));
  const found = unwrap(locateSession(p, root, folders, SESSION, undefined, {}, windows));
  expect(realpathSync.native(found.main.path)).toBe(realpathSync.native(main));
}

it('uses the main project and finds the source of a linked worktree', () => {
  const p = gitProject();
  const linked = join(emptyRoot(), 'linked');
  runGit(p.root, ['commit', '--allow-empty', '-m', 'fixture']);
  runGit(p.root, ['worktree', 'add', '--detach', linked]);
  const record = join(p.root, NAMES.gitDir, NAMES.gitWorktreesDir, 'linked', 'gitdir');
  writeFileSync(record, `${join(linked, NAMES.gitDir).split(sep).join('/')}\n`);

  expectProjectAndSource(p, linked);
});

it('uses the same project and source with another letter case', ({ skip }) => {
  if (sep !== '\\') skip('This host does not use Windows paths');
  const p = gitProject();
  const alias = p.root.replace(/[A-Za-z]/gu, letter => letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase());

  expectProjectAndSource(p, alias);
});

it('uses the same project and source with a short folder name', ({ skip }) => {
  if (sep !== '\\') skip('This host does not have Windows short names');
  const p = gitProject();
  const cwd = emptyRoot();
  const file = 'short-folder.cmd';
  writeFileSync(join(cwd, file), '@echo off\r\nsetlocal DisableDelayedExpansion\r\nfor %%I in ("%ARCHIVE_TEST_FOLDER%") do @echo %%~sI\r\n');
  const run = spawnSync('cmd.exe', ['/d', '/c', file], {
    cwd, encoding: 'utf8', timeout: 5_000, env: { ...process.env, ARCHIVE_TEST_FOLDER: p.root },
  });
  expect(run.status).toBe(0);
  const alias = run.stdout.trim();
  if (basename(alias).length > 8) skip('This volume does not give the project folder a short name');
  expect(isAbsolute(alias)).toBe(true);

  expectProjectAndSource(p, alias);
});

it('uses the same project and source from a substituted drive', ({ skip }) => {
  if (sep !== '\\') skip('This host does not have the subst command');
  const p = gitProject();
  const drive = ['Z:', 'Y:', 'X:'].find(name => !existsSync(`${name}\\`));
  if (drive === undefined) return skip('No test drive letter is free');
  const subst = (args: string[]) => spawnSync('subst.exe', args, { timeout: 5_000 });
  if (subst([drive, p.root]).status !== 0) return skip('The system did not create a substituted drive');
  try {
    expectProjectAndSource(p, `${drive}\\`);
  } finally {
    expect(subst([drive, '/d']).status).toBe(0);
  }
});
