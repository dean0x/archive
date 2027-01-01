import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MACHINE_FILE_MAX_BYTES, MACHINE_LIST_MAX, NAMES, err, ok } from '@internal/contract';
import type { MachineEntry, MachineFile, MachineProject, ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OTHER_ID, PROJECT_ID, initializedRoot, projectBytes, unwrap } from '../../../tests/helpers/archive-project.js';
import { makeBarrier, release, waitForReach } from '../../../tests/helpers/barrier.js';
import { initGitRepo, runGit } from '../../../tests/helpers/git.js';
import { spawnReadyChild } from '../../../tests/helpers/spawn.js';
import {
  hasLivingProject, isListed, listProject, readMachineFile, removeEntry, setEntry, unlistProject,
} from '../src/install/machine-file.js';
import { checkActiveProject } from '../src/project.js';

const child = fileURLToPath(new URL('../../../tests/helpers/machine-child.ts', import.meta.url));

let home: string;
const made: string[] = [];
const scratch = (prefix = 'home-'): string => {
  const path = realpathSync(mkdtempSync(join(homedir(), prefix)));
  made.push(path);
  return path;
};
beforeEach(() => { home = scratch(); });
afterEach(() => {
  vi.unstubAllEnvs();
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

const folderOf = (base = home) => join(base, NAMES.machineDir);
const fileOf = (base = home) => join(folderOf(base), NAMES.machineFile);
const stored = (): MachineFile => JSON.parse(readFileSync(fileOf(), 'utf8')) as MachineFile;
const read = () => unwrap(readMachineFile(home));
const listed = (): MachineFile => {
  const current = read();
  if (current.state !== 'valid') throw new Error(current.state);
  return current.file;
};

const project = (git = false): ProjectRef => {
  const root = initializedRoot(git);
  made.push(root);
  return unwrap(checkActiveProject(root));
};
const rowOf = (p: ProjectRef): MachineProject => ({ id: p.projectId, root: p.root, store: p.storeDir });
const giveId = (p: ProjectRef, id: string): void => writeFileSync(join(p.root, NAMES.dataDir, NAMES.project), projectBytes(id));

const entry = (over: Partial<MachineEntry> = {}): MachineEntry => ({
  agent: 'codex', kind: 'mcp', way: 'insert', file: '/invented/settings.json', text: '{"command":"/n/node"}', backup: null, ...over,
});

/** Write the machine file by hand, with the modes of a good one. */
function plant(content: MachineFile | string | Buffer, base = home): void {
  mkdirSync(folderOf(base), { mode: 0o700 });
  const bytes = typeof content === 'string' || Buffer.isBuffer(content) ? content : `${JSON.stringify(content)}\n`;
  writeFileSync(fileOf(base), bytes, { mode: 0o600 });
}
const EMPTY: MachineFile = { v: 1, projects: [], entries: [] };

describe('the read', () => {
  it('gives absent and makes no folder', () => {
    expect(readMachineFile(home)).toEqual(ok({ state: 'absent' }));
    expect(readdirSync(home)).toEqual([]);
    mkdirSync(folderOf(), { mode: 0o700 });
    expect(readMachineFile(home)).toEqual(ok({ state: 'absent' }));
    expect(readdirSync(folderOf())).toEqual([]);
  });

  it('gives the parsed file', () => {
    plant({ ...EMPTY, entries: [entry()] });
    expect(readMachineFile(home)).toEqual(ok({ state: 'valid', file: { ...EMPTY, entries: [entry()] } }));
  });

  it('reads below the home of the process when no home is given', () => {
    plant(EMPTY);
    vi.stubEnv('HOME', home);
    expect(readMachineFile()).toEqual(ok({ state: 'valid', file: EMPTY }));
  });

  const good = `${JSON.stringify(EMPTY)}\n`;
  const elsewhere = (): string => scratch('other-');
  const damaged: ReadonlyArray<readonly [string, () => void]> = [
    ['a linked folder', () => {
      const other = elsewhere();
      plant(good, other);
      symlinkSync(folderOf(other), folderOf());
    }],
    ['a linked file', () => {
      const other = elsewhere();
      plant(good, other);
      mkdirSync(folderOf(), { mode: 0o700 });
      symlinkSync(fileOf(other), fileOf());
    }],
    ['a second hard link', () => { plant(good); linkSync(fileOf(), join(home, 'second')); }],
    ['a folder that others can read', () => { plant(good); chmodSync(folderOf(), 0o755); }],
    ['a folder that others can write', () => { plant(good); chmodSync(folderOf(), 0o722); }],
    ['a file that others can read', () => { plant(good); chmodSync(fileOf(), 0o644); }],
    ['a file that others can write', () => { plant(good); chmodSync(fileOf(), 0o620); }],
    ['a file over 1 MiB', () => plant(`${good}${' '.repeat(MACHINE_FILE_MAX_BYTES)}`)],
    ['bytes that are not UTF-8', () => plant(Buffer.from([0x7b, 0xff, 0x7d]))],
    ['a text that does not parse', () => plant('{"v":1,')],
    ['an unknown field', () => plant('{"v":1,"projects":[],"entries":[],"more":true}')],
    ['another version', () => plant('{"v":2,"projects":[],"entries":[]}')],
  ];

  it.each(damaged)('gives unsafe for %s, and no change writes or repairs it', (_name, damage) => {
    const p = project();
    damage();
    const before = { bytes: readFileSync(fileOf()), mode: statSync(fileOf()).mode, entries: readdirSync(folderOf()) };

    expect(readMachineFile(home)).toEqual(ok({ state: 'unsafe' }));
    expect(listProject(p, home)).toEqual(err('UNTRUSTED_FILE'));
    expect(unlistProject(p, home)).toEqual(err('UNTRUSTED_FILE'));
    expect(setEntry(entry(), home)).toEqual(err('UNTRUSTED_FILE'));
    expect(removeEntry(entry(), home)).toEqual(err('UNTRUSTED_FILE'));

    expect(readFileSync(fileOf()).equals(before.bytes)).toBe(true);
    expect(statSync(fileOf()).mode).toBe(before.mode);
    expect(readdirSync(folderOf())).toEqual(before.entries);
  });

  it.each([['folder', () => folderOf()], ['file', () => fileOf()]])('gives unsafe for a %s of another owner', (_name, target) => {
    plant(EMPTY);
    const other = readMachineFile(home, path => {
      const stat = lstatSync(path, { bigint: true });
      return path === target() ? Object.assign(stat, { uid: stat.uid + 1n }) : stat;
    });
    expect(other).toEqual(ok({ state: 'unsafe' }));
  });
});

describe('the home folder', () => {
  it('resolves a home that is a link', () => {
    const link = join(scratch('links-'), 'home');
    symlinkSync(home, link);
    expect(setEntry(entry(), link)).toEqual(ok('written'));
    expect(stored().entries).toEqual([entry()]);
    expect(unwrap(readMachineFile(link)).state).toBe('valid');
  });

  it.each([['relative', () => 'home'], ['missing', () => join(home, 'none')], ['the root folder', () => '/']])(
    'refuses a home that is %s', (_name, bad) => {
      expect(readMachineFile(bad())).toEqual(err('BAD_INPUT'));
      expect(setEntry(entry(), bad())).toEqual(err('BAD_INPUT'));
    },
  );
});

describe('a change', () => {
  it('makes a private folder and a private file, and leaves no staging file', () => {
    expect(setEntry(entry(), home)).toEqual(ok('written'));
    expect(statSync(folderOf()).mode & 0o777).toBe(0o700);
    expect(statSync(fileOf()).mode & 0o777).toBe(0o600);
    expect(readdirSync(folderOf()).filter(name => name.endsWith(NAMES.stagingSuffix))).toEqual([]);
  });

  it('works when the home folder is a Git repository', () => {
    initGitRepo(home);
    expect(setEntry(entry(), home)).toEqual(ok('written'));
    expect(stored().entries).toEqual([entry()]);
    expect(existsSync(join(home, NAMES.gitDir, NAMES.gitInstallLock))).toBe(false);
  });

  it('writes nothing when the content stays, and makes no folder for a removal of nothing', () => {
    const p = project();
    expect(removeEntry(entry(), home)).toEqual(ok('unchanged'));
    expect(unlistProject(p, home)).toEqual(ok({ removed: false, left: 0 }));
    expect(readdirSync(home)).toEqual([]);

    unwrap(setEntry(entry(), home));
    unwrap(listProject(p, home));
    const before = statSync(fileOf(), { bigint: true });
    expect(setEntry(entry(), home)).toEqual(ok('unchanged'));
    expect(listProject(p, home)).toEqual(ok('unchanged'));
    expect(removeEntry(entry({ kind: 'hook' }), home)).toEqual(ok('unchanged'));
    const after = statSync(fileOf(), { bigint: true });
    expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs]);
  });

  it('refuses a value that the parser does not accept, and writes nothing', () => {
    unwrap(setEntry(entry(), home));
    const before = readFileSync(fileOf(), 'utf8');
    expect(setEntry(entry({ file: 'relative/settings.json' }), home)).toEqual(err('BAD_INPUT'));
    expect(setEntry(entry({ text: '' }), home)).toEqual(err('BAD_INPUT'));
    expect(readFileSync(fileOf(), 'utf8') === before).toBe(true);
  });

  it('refuses a file over 1 MiB, and keeps the old one', () => {
    const big = (index: number) => entry({ file: `/invented/${index}.json`, text: 'x'.repeat(65_536) });
    plant({ ...EMPTY, entries: Array.from({ length: 15 }, (_, index) => big(index)) });
    const before = readFileSync(fileOf());
    expect(setEntry(big(15), home)).toEqual(err('INPUT_TOO_LARGE'));
    expect(readFileSync(fileOf()).equals(before)).toBe(true);
  });
});

describe('the project list', () => {
  it('lists a project with its root and store, and finds it only by all three', () => {
    const p = project();
    expect(listProject(p, home)).toEqual(ok('written'));
    expect(stored().projects).toEqual([rowOf(p)]);
    const file = listed();
    expect(isListed(file, p)).toBe(true);
    for (const over of [{ id: OTHER_ID }, { root: home }, { store: home }]) {
      expect(isListed({ ...file, projects: [{ ...rowOf(p), ...over } as MachineProject] }, p)).toBe(false);
    }
  });

  it('has one row for two worktrees of one project', () => {
    const main = project(true);
    runGit(main.root, ['commit', '--allow-empty', '-m', 'first']);
    const linked = join(scratch('linked-'), 'tree');
    runGit(main.root, ['worktree', 'add', '--detach', linked]);

    expect(listProject(main, home)).toEqual(ok('written'));
    expect(listProject(unwrap(checkActiveProject(linked)), home)).toEqual(ok('unchanged'));
    expect(stored().projects).toEqual([rowOf(main)]);
  });

  it('keeps the other projects, and takes off only the named one', () => {
    const first = project();
    const second = project();
    giveId(second, OTHER_ID);
    const renewed = unwrap(checkActiveProject(second.root));
    unwrap(listProject(first, home));
    unwrap(listProject(renewed, home));

    expect(unlistProject(first, home)).toEqual(ok({ removed: true, left: 1 }));
    expect(stored().projects).toEqual([rowOf(renewed)]);
    expect(unlistProject(renewed, home)).toEqual(ok({ removed: true, left: 0 }));
    expect(stored().projects).toEqual([]);
  });

  it('drops the rows of projects that are gone, so that only living ones count', () => {
    const kept = project();
    const gone = project();
    giveId(gone, OTHER_ID);
    const renewed = unwrap(checkActiveProject(gone.root));
    unwrap(listProject(kept, home));
    unwrap(listProject(renewed, home));
    expect(hasLivingProject(listed())).toBe(true);

    rmSync(renewed.root, { recursive: true, force: true });
    expect(unlistProject(kept, home)).toEqual(ok({ removed: true, left: 0 }));
    expect(stored().projects).toEqual([]);
    expect(hasLivingProject(listed())).toBe(false);
  });

  it('takes off the row of a root whose store is gone', () => {
    const p = project();
    unwrap(listProject(p, home));
    rmSync(p.storeDir, { recursive: true, force: true });
    expect(hasLivingProject(listed())).toBe(false);
    expect(unlistProject({ root: p.root }, home)).toEqual(ok({ removed: true, left: 0 }));
    expect(stored().projects).toEqual([]);
  });

  it('gives the row of a store that has another id now to the new project', () => {
    const old = project();
    unwrap(listProject(old, home));
    giveId(old, OTHER_ID);
    const renewed = unwrap(checkActiveProject(old.root));
    expect(listProject(renewed, home)).toEqual(ok('written'));
    expect(stored().projects).toEqual([rowOf(renewed)]);
  });

  it('does not list a copy of a listed project while the old one stays', () => {
    const original = project();
    const copy = project();
    unwrap(listProject(original, home));
    const before = readFileSync(fileOf(), 'utf8');
    expect(listProject(copy, home)).toEqual(ok('taken'));
    expect(readFileSync(fileOf(), 'utf8') === before).toBe(true);
  });

  it('moves the row when the old root is gone', () => {
    const original = project();
    unwrap(listProject(original, home));
    const moved = `${original.root}-moved`;
    made.push(moved);
    renameSync(original.root, moved);
    const now = unwrap(checkActiveProject(moved));
    expect(listProject(now, home)).toEqual(ok('written'));
    expect(stored().projects).toEqual([rowOf(now)]);
  });

  it('moves the row when the old store has another id now', () => {
    const original = project();
    const copy = project();
    unwrap(listProject(original, home));
    giveId(original, OTHER_ID);
    expect(listProject(copy, home)).toEqual(ok('written'));
    expect(stored().projects).toEqual([rowOf(copy)]);
  });

  it('gives the root of a row whose store is gone to the new project there', () => {
    const p = project();
    plant({ ...EMPTY, projects: [{ id: OTHER_ID, root: p.root, store: join(p.root, 'old-store') } as MachineProject] });
    expect(listProject(p, home)).toEqual(ok('written'));
    expect(stored().projects).toEqual([rowOf(p)]);
  });

  it('does not take the root of a row whose own store still has its id', () => {
    const p = project();
    const kept = scratch('kept-');
    writeFileSync(join(kept, NAMES.project), projectBytes(OTHER_ID), { mode: 0o600 });
    const row = { id: OTHER_ID, root: p.root, store: kept } as MachineProject;
    plant({ ...EMPTY, projects: [row] });
    expect(listProject(p, home)).toEqual(ok('taken'));
    expect(stored().projects).toEqual([row]);
  });

  it('does not take the row of a store that it can not read while the root stays', () => {
    const original = project();
    const copy = project();
    unwrap(listProject(original, home));
    writeFileSync(join(original.root, NAMES.dataDir, NAMES.project), 'damaged');
    expect(listProject(copy, home)).toEqual(ok('taken'));
    expect(stored().projects).toEqual([rowOf(original)]);
  });

  it('gives the row of a project its present store', () => {
    const p = project();
    const row = { ...rowOf(p), store: join(p.root, 'old-store') };
    plant({ ...EMPTY, projects: [row] });
    expect(listProject(p, home)).toEqual(ok('written'));
    expect(stored().projects).toEqual([rowOf(p)]);
  });

  it('does not list a managed project, and takes a listed one off', () => {
    const p = project();
    unwrap(listProject(p, home));
    const record = { ...JSON.parse(projectBytes(PROJECT_ID)), managed: true, consent_file: join(p.root, 'consent.json') };
    writeFileSync(join(p.root, NAMES.dataDir, NAMES.project), JSON.stringify(record));

    // The reference was made before the change, and then after it.
    for (const reference of [p, unwrap(checkActiveProject(p.root))]) {
      const before = readFileSync(fileOf(), 'utf8');
      expect(listProject(reference, home)).toEqual(ok('managed'));
      expect(readFileSync(fileOf(), 'utf8') === before).toBe(true);
    }
    expect(unlistProject(p, home)).toEqual(ok({ removed: true, left: 0 }));
  });

  it('makes no folder for a managed project', () => {
    const p = project();
    const record = { ...JSON.parse(projectBytes(PROJECT_ID)), managed: true, consent_file: join(p.root, 'consent.json') };
    writeFileSync(join(p.root, NAMES.dataDir, NAMES.project), JSON.stringify(record));
    expect(listProject(p, home)).toEqual(ok('managed'));
    expect(readdirSync(home)).toEqual([]);
  });

  it('gives an error for a full list and drops nothing', () => {
    const p = project();
    const rows = Array.from({ length: MACHINE_LIST_MAX.projects }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      root: `/invented/${index}`, store: `/invented/${index}/s`,
    } as MachineProject));
    // Each invented root is gone, but no row has a root, a store or an id of the new project.
    plant({ ...EMPTY, projects: rows });
    const before = readFileSync(fileOf());
    expect(listProject(p, home)).toEqual(err('INPUT_TOO_LARGE'));
    expect(readFileSync(fileOf()).equals(before)).toBe(true);
  });
});

describe('the entries', () => {
  it('sets one entry for each agent, kind and file, and takes off only that one', () => {
    const mcp = entry();
    const hook = entry({ kind: 'hook' });
    const other = entry({ file: '/invented/second.json' });
    for (const item of [mcp, hook, other]) expect(setEntry(item, home)).toEqual(ok('written'));
    const newer = entry({ text: '{"command":"/m/node"}', backup: '/invented/settings.json.archive-backup' });
    expect(setEntry(newer, home)).toEqual(ok('written'));
    expect(stored().entries).toEqual([newer, hook, other]);

    expect(removeEntry({ agent: 'codex', kind: 'mcp', file: mcp.file }, home)).toEqual(ok('written'));
    expect(stored().entries).toEqual([hook, other]);
  });

  it('gives an error for a full list and drops nothing', () => {
    const full = Array.from({ length: MACHINE_LIST_MAX.entries }, (_, index) => entry({ file: `/invented/${index}.json` }));
    plant({ ...EMPTY, entries: full });
    const before = readFileSync(fileOf());
    expect(setEntry(entry(), home)).toEqual(err('INPUT_TOO_LARGE'));
    expect(readFileSync(fileOf()).equals(before)).toBe(true);
    expect(setEntry(entry({ file: '/invented/0.json', text: '{}' }), home)).toEqual(ok('written'));
  });
});

it('says that the file changes, not that it is unsafe, when each look finds it replaced', () => {
  plant(EMPTY);
  const replaced = (path: string) => {
    const real = lstatSync(path, { bigint: true });
    if (!real.isFile()) return real;
    return Object.assign(Object.create(Object.getPrototypeOf(real)) as typeof real, real, { nlink: 0n });
  };
  expect(readMachineFile(home, replaced)).toEqual(err('CONCURRENT_CHANGE'));
});

it('loses no change of two processes that write at the same time', async () => {
  const barrier = makeBarrier();
  made.push(barrier);
  const children = ['first', 'second'].map(name =>
    spawnReadyChild(process.execPath, [child, home, barrier, name], 'ready\n', home, 20_000));
  for (const [index, name] of ['first', 'second'].entries()) {
    expect(await children[index]?.ready).toBe(true);
    await waitForReach(barrier, name);
  }
  release(barrier, 'first');
  release(barrier, 'second');
  const exits = await Promise.all(children.map(running => running.exit));
  // A child that stops writes the code of its failed change.
  expect(children.map((running, index) => [exits[index], running.rest()])).toEqual([[0, ''], [0, '']]);

  const files = listed().entries.map(item => item.file);
  expect(files).toHaveLength(50);
  expect(new Set(files).size).toBe(50);
});
