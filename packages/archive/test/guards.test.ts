import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import { expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { runGit } from '../../../tests/helpers/git.js';
import { archivePath, checkAdoptable, checkClaudeDir, checkWriterFiles, guardPath } from '../src/guards.js';
import { checkActiveProject } from '../src/project.js';

it('refuses wrong modes, links, foreign owners and traversal', () => {
  const root = initializedRoot();
  const p = unwrap(checkActiveProject(root));
  const path = archivePath(NAMES.state);
  writeFileSync(join(root, path), '{}', { mode: 0o644 });
  chmodSync(join(root, path), 0o644);
  expect(guardPath(p, path, 'read')).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
  chmodSync(join(root, path), 0o600);
  expect(guardPath(p, path, 'read', file => {
    const stat = lstatSync(file, { bigint: true });
    return Object.assign(stat, { uid: stat.uid + 1n });
  })).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
  const queue = archivePath(NAMES.queueDir);
  symlinkSync(join(root, NAMES.dataDir), join(root, queue));
  expect(guardPath(p, join(queue, NAMES.queueOverflow), 'write')).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
  expect(guardPath(p, `${NAMES.dataDir}/../other`, 'write')).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
});

it('blocks all writers on an untrusted writer file but not an index file', () => {
  const root = initializedRoot();
  const p = unwrap(checkActiveProject(root));
  const index = `${NAMES.indexPrefix}1${NAMES.databaseSuffix}`;
  for (const suffix of ['', NAMES.journalSuffix, NAMES.walSuffix, NAMES.shmSuffix]) {
    const indexPath = archivePath(index + suffix);
    symlinkSync(join(root, NAMES.dataDir, NAMES.project), join(root, indexPath));
    expect(guardPath(p, indexPath, 'read')).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
  }
  expect(checkWriterFiles(p)).toEqual(ok(undefined));
  for (const name of [NAMES.state, NAMES.lock, `${NAMES.lock}${NAMES.journalSuffix}`, NAMES.queueDir]) {
    const path = join(root, archivePath(name));
    symlinkSync(join(root, NAMES.dataDir), path);
    expect(checkWriterFiles(p)).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
    unlinkSync(path);
  }
  mkdirSync(join(root, archivePath(NAMES.lock)), { mode: 0o700 });
  expect(checkWriterFiles(p)).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
});

it('checks every existing folder during adoption', () => {
  const root = initializedRoot();
  const curation = join(root, NAMES.dataDir, NAMES.curationDir);
  mkdirSync(curation, { mode: 0o700 });
  expect(checkAdoptable(root)).toEqual(ok(undefined));
  symlinkSync(root, join(curation, 'linked'));
  expect(checkAdoptable(root)).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
});

it('allows tracked Claude files other than local settings', () => {
  const root = initializedRoot(true);
  const claude = join(root, NAMES.claudeDir);
  const skills = join(NAMES.claudeDir, NAMES.claudeSkillsDir);
  mkdirSync(claude);
  mkdirSync(join(root, skills));
  writeFileSync(join(root, skills, 'fixture'), 'none');
  runGit(root, ['add', '--', skills]);
  expect(checkClaudeDir(root)).toEqual(ok(undefined));
  const local = join(NAMES.claudeDir, NAMES.settingsLocal);
  writeFileSync(join(root, local), '{}');
  runGit(root, ['add', '--', local]);
  expect(checkClaudeDir(root)).toMatchObject({ error: { code: 'SETTINGS_UNTRUSTED' } });
});

it('refuses a settings directory whose real path differs without changing the tree', () => {
  const root = initializedRoot();
  const alias = `${root}-alias`;
  const claude = join(alias, NAMES.claudeDir);
  symlinkSync(root, alias);
  mkdirSync(claude);
  writeFileSync(join(claude, NAMES.settingsLocal), '{"fixture":true}\n');
  const snapshot = () => readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(name => {
    const path = join(root, name);
    return [name, lstatSync(path).isDirectory() ? null : readFileSync(path)];
  });
  const before = snapshot();

  expect(lstatSync(claude).isDirectory()).toBe(true);
  expect(realpathSync(claude)).not.toBe(claude);
  expect(checkClaudeDir(root)).toEqual(ok(undefined));
  expect(checkClaudeDir(alias)).toEqual(err('SETTINGS_UNTRUSTED'));
  expect(snapshot()).toEqual(before);
});

it.each(['', NAMES.claudeSkillsDir, NAMES.settingsLocal])('refuses a linked Claude path: %s', name => {
  const root = initializedRoot();
  const dir = join(root, NAMES.claudeDir);
  if (name !== '') mkdirSync(dir);
  const target = name === NAMES.settingsLocal ? join(root, NAMES.dataDir, NAMES.project) : join(root, NAMES.dataDir);
  symlinkSync(target, join(dir, name));
  expect(checkClaudeDir(root)).toMatchObject({ error: { code: 'SETTINGS_UNTRUSTED' } });
});
