import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES } from '@internal/contract';
import { afterAll, expect, it } from 'vitest';
import { emptyRoot, initializedRoot, PROJECT_ID } from '../../../tests/helpers/archive-project.js';
import { recordWorkersUrl, workersEnded } from '../../../tests/helpers/built-bin.js';
import { transcriptPath } from '../../../tests/helpers/claude-payload.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const CLEAN = { kind: 'clean', status: 0, stdout: '', stderr: '' };

// The test home, with every project of this file, goes after the last test.
afterAll(workersEnded);

function setup() {
  const root = initializedRoot(true);
  const home = emptyRoot();
  const setupDir = join(home, '.devflow', 'archive');
  const consent = join(setupDir, 'consent.json');
  const cache = join(setupDir, 'compile-cache');
  const store = join(root, NAMES.dataDir, NAMES.archiveDir);
  mkdirSync(setupDir, { recursive: true, mode: 0o700 });
  const writeConsent = (path = consent) => {
    writeFileSync(path, JSON.stringify({ v: 1, all: true, bundle: '1.0.0', projects: {} }), { mode: 0o600 });
  };
  // The hook runs with its own home, so the session file of its payload is in the config folder of that home.
  const payload = JSON.stringify({
    hook_event_name: 'SessionStart', session_id: PROJECT_ID, source: 'startup',
    transcript_path: transcriptPath(PROJECT_ID, join(home, NAMES.claudeDir)),
  });
  const invoke = (args: readonly string[], path: string | null = consent) => spawnWithStdin(process.execPath, ['--import', recordWorkersUrl(), BIN, ...args], {
    cwd: root, input: payload, env: {
      ...process.env, HOME: home, NODE_COMPILE_CACHE: undefined, NODE_DISABLE_COMPILE_CACHE: undefined,
      [NAMES.claudeProjectDirEnv]: root, [NAMES.consentFileEnv]: path ?? undefined,
    },
  });
  const hook = (path?: string | null) => invoke(['hook', 'SessionStart'], path);
  return { root, home, setupDir, consent, cache, store, writeConsent, invoke, hook };
}

function cacheFiles(cache: string): string[] {
  return readdirSync(cache, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
}

it('writes a private compile cache on exit and reuses it without project consent', () => {
  const { writeConsent, cache, store, hook } = setup();
  writeConsent();
  expect(hook()).toMatchObject(CLEAN);
  expect(existsSync(cache)).toBe(true);
  expect(lstatSync(cache).mode & 0o777).toBe(0o700);
  const files = cacheFiles(cache);
  expect(files.length).toBeGreaterThan(0);
  expect(hook()).toMatchObject(CLEAN);
  expect(cacheFiles(cache).sort()).toEqual(files.sort());
  expect(readdirSync(store)).toEqual([]);
});

it('does not enable the cache for a stand-alone hook', () => {
  const { hook, writeConsent, cache } = setup();
  writeConsent();
  expect(hook(null)).toMatchObject({ kind: 'clean', status: 0 });
  expect(existsSync(cache)).toBe(false);
});

// The consent file has no yes for this project, so `notes` gives the reason.
const NO_CONSENT = 'Notes need a readable consent file with current project consent.\n';
it.each([
  ['notes', NO_CONSENT], [NAMES.captureWorkerCommand, ''], [NAMES.curationWorkerCommand, ''],
])('does not enable the cache for %s', (command, stderr) => {
  const { invoke, writeConsent, cache } = setup();
  writeConsent();
  expect(invoke([command])).toMatchObject({ kind: 'clean', status: 0, stderr });
  expect(existsSync(cache)).toBe(false);
});

it('does not restore a deleted setup folder', () => {
  const { setupDir, hook } = setup();
  rmdirSync(setupDir);
  expect(hook()).toMatchObject(CLEAN);
  expect(existsSync(setupDir)).toBe(false);
});

it.each(['relative', 'non-normal', 'control', 'symlink', 'directory', 'project', 'bundle'])('does not enable the cache for a %s consent path', kind => {
  const { root, setupDir, consent, cache, hook, writeConsent, store } = setup();
  writeConsent();
  let path = consent;
  switch (kind) {
    case 'relative': path = 'consent.json'; writeConsent(join(root, path)); break;
    case 'non-normal': path = `${setupDir}/./consent.json`; break;
    case 'control': path = `${consent}\n`; writeConsent(path); break;
    case 'symlink': path = `${consent}.link`; symlinkSync(consent, path); break;
    case 'directory': path = `${consent}.dir`; mkdirSync(path); break;
    case 'project': path = join(root, 'consent.json'); writeConsent(path); break;
    case 'bundle': path = join(setupDir, '1.0.0', 'consent.json'); mkdirSync(dirname(path)); writeConsent(path); break;
  }
  expect(hook(path)).toMatchObject(CLEAN);
  expect(existsSync(cache)).toBe(false);
  expect(existsSync(join(root, 'compile-cache'))).toBe(false);
  expect(existsSync(join(setupDir, '1.0.0', 'compile-cache'))).toBe(false);
  expect(readdirSync(store)).toEqual([]);
});

it('does not use the managed path if the home folder is a project', () => {
  const { home, hook, cache, writeConsent } = setup();
  mkdirSync(join(home, NAMES.gitDir));
  writeConsent();
  expect(hook()).toMatchObject(CLEAN);
  expect(existsSync(cache)).toBe(false);
});

it('does not write to a cache folder through a symlink', () => {
  const { cache, hook, writeConsent } = setup();
  const outside = emptyRoot();
  writeConsent();
  symlinkSync(outside, cache, 'dir');
  expect(hook()).toMatchObject(CLEAN);
  expect(readdirSync(outside)).toEqual([]);
});

it.each([0o500, 0o720, 0o702])('gives the same result with unusable cache mode %s', mode => {
  const { cache, hook, writeConsent } = setup();
  writeConsent();
  mkdirSync(cache);
  chmodSync(cache, mode);
  try {
    expect(hook()).toMatchObject(CLEAN);
    expect(readdirSync(cache)).toEqual([]);
  } finally {
    chmodSync(cache, 0o700);
  }
});

it('gives the same result with damaged cache files', () => {
  const { cache, hook, writeConsent } = setup();
  writeConsent();
  expect(hook()).toMatchObject(CLEAN);
  expect(existsSync(cache)).toBe(true);
  const files = cacheFiles(cache);
  expect(files.length).toBeGreaterThan(0);
  for (const path of files) writeFileSync(path, 'not a cache file');
  expect(hook()).toMatchObject(CLEAN);
});
