import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot, initializedRoot, PROJECT_ID, projectBytes, unwrap } from '../../../tests/helpers/archive-project.js';
import { runGit } from '../../../tests/helpers/git.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { preflightInit } from '../src/install/preflight.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fresh(git: boolean): string {
  const root = emptyRoot(git);
  roots.push(root);
  return root;
}

function initialized(git: boolean): string {
  const root = initializedRoot(git);
  roots.push(root);
  return root;
}

const probeOk = () => ok(undefined);
const probeMissing = () => err('FTS5_MISSING');

function settings(root: string, text: string | undefined): void {
  mkdirSync(join(root, NAMES.claudeDir), { recursive: true });
  if (text !== undefined) writeFileSync(join(root, NAMES.claudeDir, NAMES.settingsLocal), text, { mode: 0o600 });
}

it('returns a plan for a fresh git project, a fresh plain folder and an initialized project', () => {
  for (const root of [fresh(true), fresh(false), initialized(true), initialized(false)]) {
    const plan = unwrap(preflightInit(root, { probe: probeOk }));
    expect(plan.root).toBe(root);
  }
});

it('refuses the home folder and the filesystem root with ROOT_REFUSED, and a bare repository with NOT_A_PROJECT', () => {
  expect(preflightInit(homedir(), { probe: probeOk })).toEqual(err('ROOT_REFUSED'));
  expect(preflightInit('/', { probe: probeOk })).toEqual(err('ROOT_REFUSED'));
  const bare = fresh(false);
  runGit(bare, ['init', '--bare', '--template=', '--initial-branch=main']);
  expect(preflightInit(bare, { probe: probeOk })).toEqual(err('NOT_A_PROJECT'));
});

const REFUSALS = [
  {
    code: 'FTS5_MISSING', git: true, probe: probeMissing,
    arrange: () => undefined,
  },
  {
    code: 'SETTINGS_UNTRUSTED', git: true, probe: probeOk,
    arrange: (root: string) => {
      settings(root, undefined);
      writeFileSync(join(root, 'elsewhere.json'), '{}', { mode: 0o600 });
      symlinkSync(join(root, 'elsewhere.json'), join(root, NAMES.claudeDir, NAMES.settingsLocal));
    },
  },
  { code: 'SETTINGS_UNTRUSTED', git: true, probe: probeOk, arrange: (root: string) => {
    settings(root, '{}');
    runGit(root, ['add', '-f', join(NAMES.claudeDir, NAMES.settingsLocal)]);
  } },
  { code: 'SETTINGS_UNPARSABLE', git: true, probe: probeOk, arrange: (root: string) => settings(root, '{"a":') },
  { code: 'SETTINGS_UNPARSABLE', git: false, probe: probeOk, arrange: (root: string) => settings(root, '[]') },
  {
    code: 'UNTRUSTED_FILE', git: false, probe: probeOk,
    arrange: (root: string) => mkdirSync(join(root, NAMES.dataDir), { mode: 0o700 }),
  },
  {
    code: 'TRACKED_FILES', git: true, probe: probeOk,
    arrange: (root: string) => {
      mkdirSync(join(root, NAMES.dataDir), { mode: 0o700 });
      writeFileSync(join(root, NAMES.dataDir, NAMES.project), projectBytes(), { mode: 0o600 });
      writeFileSync(join(root, NAMES.gitDir, NAMES.anchor), `${PROJECT_ID}\n`, { mode: 0o600 });
      runGit(root, ['add', '-f', join(NAMES.dataDir, NAMES.project)]);
    },
  },
] as const;

it.each(REFUSALS)('refuses with $code and leaves the tree and the settings byte-identical (Git: $git)', ({ code, git, probe, arrange }) => {
  const root = fresh(git);
  arrange(root);
  // The index of Git changes only with Git commands, so a read-only preflight must not touch the whole `.git` either.
  const before = snapshot(root);
  expect(preflightInit(root, { probe })).toEqual(err(code));
  expect(snapshot(root)).toEqual(before);
});

it('reports the first failure in the order of the contract when several fail', () => {
  const root = fresh(true);
  settings(root, '{"a":');
  mkdirSync(join(root, NAMES.gitDir, NAMES.gitStoreDir), { mode: 0o700 });
  expect(preflightInit(root, { probe: probeMissing })).toEqual(err('FTS5_MISSING'));
  expect(preflightInit(root, { probe: probeOk })).toEqual(err('SETTINGS_UNPARSABLE'));
  settings(root, '{}');
  expect(preflightInit(root, { probe: probeOk })).toEqual(err('UNTRUSTED_FILE'));
});

it('puts an untrusted marker file after the FTS5 code, as the order says', () => {
  const root = fresh(false);
  mkdirSync(join(root, NAMES.dataDir), { mode: 0o700 });
  writeFileSync(join(root, NAMES.dataDir, NAMES.project), projectBytes(), { mode: 0o644 });
  chmodSync(join(root, NAMES.dataDir, NAMES.project), 0o644);
  expect(preflightInit(root, { probe: probeMissing })).toEqual(err('FTS5_MISSING'));
  expect(preflightInit(root, { probe: probeOk })).toEqual(err('UNTRUSTED_FILE'));
});

it('adopts an existing non-git data folder only when every file passes the guards', () => {
  const root = initialized(false);
  expect(preflightInit(root, { probe: probeOk }).ok).toBe(true);
  writeFileSync(join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.state), '{}');
  chmodSync(join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.state), 0o644);
  expect(preflightInit(root, { probe: probeOk })).toEqual(err('UNTRUSTED_FILE'));
  rmSync(join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.state));
  symlinkSync(join(root, NAMES.dataDir, NAMES.project), join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.state));
  expect(preflightInit(root, { probe: probeOk })).toEqual(err('UNTRUSTED_FILE'));
});

const localSettings = join(NAMES.claudeDir, NAMES.settingsLocal);
const excludePath = (root: string) => join(root, NAMES.gitDir, 'info', 'exclude');

it.each([false, true])('adds the local exclude once and keeps its prior bytes (existing file: %s)', existing => {
  const root = fresh(true);
  const path = excludePath(root);
  const prior = Buffer.from([0x23, 0x20, 0xff]);
  if (existing) {
    mkdirSync(join(root, NAMES.gitDir, 'info'), { recursive: true });
    writeFileSync(path, prior);
  } else {
    rmSync(join(root, NAMES.gitDir, 'info'), { recursive: true, force: true });
  }
  settings(root, '{"autoMemoryEnabled":true}');
  expect(preflightInit(root, { probe: probeOk }).ok).toBe(true);
  expect(runGit(root, ['check-ignore', '--', localSettings]).trim()).toBe(localSettings);
  const expected = Buffer.concat([existing ? Buffer.concat([prior, Buffer.from('\n')]) : Buffer.alloc(0), Buffer.from(`/${localSettings}\n`)]);
  expect(readFileSync(path).equals(expected)).toBe(true);
  expect(preflightInit(root, { probe: probeOk }).ok).toBe(true);
  expect(readFileSync(path).equals(expected)).toBe(true);
});

it.each(['negated', 'file link', 'folder link'])('changes nothing when the local exclude is %s', kind => {
  const root = fresh(true);
  const info = join(root, NAMES.gitDir, 'info');
  const path = excludePath(root);
  settings(root, '{"autoMemoryEnabled":true,"autoDreamEnabled":false}');
  rmSync(info, { recursive: true, force: true });
  if (kind === 'negated') {
    writeFileSync(join(root, NAMES.ignoreFile), `!/${localSettings}\n`);
  } else if (kind === 'file link') {
    mkdirSync(info);
    writeFileSync(join(root, 'outside'), '# keep');
    symlinkSync(join(root, 'outside'), path);
  } else {
    mkdirSync(join(root, 'outside'));
    symlinkSync(join(root, 'outside'), info);
  }
  const before = snapshot(root);
  expect(preflightInit(root, { probe: probeOk })).toEqual(err('SETTINGS_UNTRUSTED'));
  expect(snapshot(root)).toEqual(before);
});

it('finds the project root from a subfolder', () => {
  const root = initialized(false);
  const child = join(root, 'src', 'deep');
  mkdirSync(child, { recursive: true });
  expect(unwrap(preflightInit(child, { probe: probeOk })).root).toBe(root);
});
