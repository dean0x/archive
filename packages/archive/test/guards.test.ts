import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import { expect, it } from 'vitest';
import { emptyRoot, initializedRoot, projectBytes, unwrap } from '../../../tests/helpers/archive-project.js';
import { runGit } from '../../../tests/helpers/git.js';
import { archivePath, checkAdoptable, checkClaudeDir, checkWriterFiles, guardPath } from '../src/guards.js';
import { checkActiveProject, resolveProject } from '../src/project.js';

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

it.each([NAMES.hookMisses, NAMES.skippedStarts])('knows %s of the store as a file: a folder with its name is not trusted', name => {
  const root = initializedRoot();
  const path = archivePath(name);
  mkdirSync(join(root, path), { mode: 0o700 });
  expect(guardPath({ root }, path, 'read')).toEqual(err('UNTRUSTED_FILE'));
});

it.each(['file', 'link', 'open mode'])('refuses an invalid common store: %s', form => {
  const root = initializedRoot(true);
  const store = join(root, NAMES.gitDir, NAMES.gitStoreDir);
  if (form === 'file') writeFileSync(store, '', { mode: 0o600 });
  else if (form === 'link') symlinkSync(join(root, NAMES.dataDir), store);
  else { mkdirSync(store); chmodSync(store, 0o755); }
  expect(checkActiveProject(root)).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
});

it('checks the owner of the selected common store', () => {
  const root = initializedRoot(true);
  const storeDir = join(root, NAMES.gitDir, NAMES.gitStoreDir);
  mkdirSync(storeDir, { mode: 0o700 });
  expect(guardPath({ root, storeDir }, NAMES.dataDir, 'read')).toEqual(ok(undefined));
  const denied = guardPath({ root, storeDir }, NAMES.dataDir, 'read', path => {
    const stat = lstatSync(path, { bigint: true });
    return path === storeDir ? Object.assign(stat, { uid: stat.uid + 1n }) : stat;
  });
  expect(denied).toEqual(err('UNTRUSTED_FILE'));
});

it('refuses a guard for a path outside the selected store', () => {
  const root = initializedRoot(true);
  const storeDir = join(root, NAMES.gitDir, NAMES.gitStoreDir);
  mkdirSync(storeDir, { mode: 0o700 });
  expect(guardPath({ root, storeDir }, join(NAMES.gitDir, NAMES.gitStoreDir), 'write'))
    .toEqual(err('UNTRUSTED_FILE'));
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

function snapshot(root: string) {
  return readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(name => {
    const path = join(root, name);
    const stat = lstatSync(path);
    let bytes: Buffer | undefined;
    if (stat.isSymbolicLink()) bytes = readlinkSync(path, { encoding: 'buffer' });
    if (stat.isFile()) bytes = readFileSync(path);
    return { name, mode: stat.mode, bytes };
  });
}

it('has nothing to adopt when no data folder exists', () => {
  expect(checkAdoptable(emptyRoot())).toEqual(ok(undefined));
});

function looseFile(path: string, bytes: string): void {
  writeFileSync(path, bytes);
  chmodSync(path, 0o644);
}

const unmarked: Record<string, (data: string) => void> = {
  'an empty folder': () => undefined,
  'files of another tool': data => writeFileSync(join(data, 'notes.txt'), 'x', { mode: 0o600 }),
  'a project file of another shape': data => writeFileSync(join(data, NAMES.project), '{"name":"other"}', { mode: 0o600 }),
  'a project file with a loose mode': data => looseFile(join(data, NAMES.project), projectBytes()),
};

it.each(Object.entries(unmarked))('refuses a private data folder without this tool\'s project file: %s', (_form, fill) => {
  const root = emptyRoot();
  const data = join(root, NAMES.dataDir);
  mkdirSync(data, { mode: 0o700 });
  fill(data);
  const before = snapshot(root);
  expect(checkAdoptable(root)).toEqual(err('UNTRUSTED_FILE'));
  expect(snapshot(root)).toEqual(before);
});

const foreignEntries: Record<string, (root: string) => readonly string[]> = {
  'a folder with mode 0755 that holds a file': root => {
    const data = join(root, NAMES.dataDir);
    mkdirSync(data);
    chmodSync(data, 0o755);
    writeFileSync(join(data, 'notes.txt'), 'x', { mode: 0o600 });
    return [root];
  },
  'a regular file': root => {
    writeFileSync(join(root, NAMES.dataDir), 'x', { mode: 0o600 });
    return [root];
  },
  'a link to a data folder': root => {
    const other = initializedRoot();
    symlinkSync(join(other, NAMES.dataDir), join(root, NAMES.dataDir));
    return [root, other];
  },
};

it.each(Object.entries(foreignEntries))('refuses a data-folder entry that the tool did not create and leaves the tree intact: %s', (_form, build) => {
  const root = emptyRoot();
  const roots = build(root);
  const before = roots.map(snapshot);
  expect(resolveProject(root)).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
  expect(checkAdoptable(root)).toEqual(err('UNTRUSTED_FILE'));
  expect(roots.map(snapshot)).toEqual(before);
});

it('stops the non-Git parent walk at a data folder that the tool did not create', () => {
  const root = emptyRoot();
  const data = join(root, NAMES.dataDir);
  mkdirSync(data);
  chmodSync(data, 0o755);
  const cwd = join(root, 'sub', 'deeper');
  mkdirSync(cwd, { recursive: true });
  const before = snapshot(root);
  expect(resolveProject(cwd)).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
  expect(snapshot(root)).toEqual(before);
});

it('does not adopt a tracked data folder that a clone created with loose modes', () => {
  const root = emptyRoot(true);
  const data = join(root, NAMES.dataDir);
  mkdirSync(data);
  chmodSync(data, 0o755);
  looseFile(join(data, NAMES.project), projectBytes());
  runGit(root, ['add', '-f', '--', join(NAMES.dataDir, NAMES.project)]);
  const tree = () => snapshot(root).filter(entry => entry.name !== NAMES.gitDir && !entry.name.startsWith(`${NAMES.gitDir}/`));
  const before = tree();
  expect(checkActiveProject(root)).toMatchObject({ error: { code: 'NOT_ACTIVE' } });
  expect(tree()).toEqual(before);
});

it('allows tracked Claude files other than local settings and leaves the tree intact', () => {
  const root = initializedRoot(true);
  const claude = join(root, NAMES.claudeDir);
  const skills = join(NAMES.claudeDir, NAMES.skillsDir);
  mkdirSync(claude);
  mkdirSync(join(root, skills));
  writeFileSync(join(root, skills, 'fixture'), 'none');
  runGit(root, ['add', '--', skills]);
  expect(checkClaudeDir(root)).toEqual(ok(undefined));
  const local = join(NAMES.claudeDir, NAMES.settingsLocal);
  writeFileSync(join(root, local), '{}');
  runGit(root, ['add', '--', local]);
  const before = snapshot(root);
  expect(checkClaudeDir(root)).toEqual(err('SETTINGS_UNTRUSTED'));
  expect(snapshot(root)).toEqual(before);
});

it('refuses a settings directory whose real path differs without changing the tree', () => {
  const root = initializedRoot();
  const alias = `${root}-alias`;
  const claude = join(alias, NAMES.claudeDir);
  symlinkSync(root, alias);
  mkdirSync(claude);
  writeFileSync(join(claude, NAMES.settingsLocal), '{"fixture":true}\n');
  const before = snapshot(root);

  expect(lstatSync(claude).isDirectory()).toBe(true);
  expect(realpathSync(claude)).not.toBe(claude);
  expect(checkClaudeDir(root)).toEqual(ok(undefined));
  expect(checkClaudeDir(alias)).toEqual(err('SETTINGS_UNTRUSTED'));
  expect(snapshot(root)).toEqual(before);
  expect(readlinkSync(alias)).toBe(root);
});

it.each(['', NAMES.skillsDir, NAMES.settingsLocal])('refuses a linked Claude path: %s', name => {
  const root = initializedRoot();
  const dir = join(root, NAMES.claudeDir);
  if (name !== '') mkdirSync(dir);
  const target = name === NAMES.settingsLocal ? join(root, NAMES.dataDir, NAMES.project) : join(root, NAMES.dataDir);
  symlinkSync(target, join(dir, name));
  const before = snapshot(root);
  expect(checkClaudeDir(root)).toEqual(err('SETTINGS_UNTRUSTED'));
  expect(snapshot(root)).toEqual(before);
});
