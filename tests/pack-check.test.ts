import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURATION_PACKAGE_NAME, NAMES, PUBLISHED_PACKAGE_NAME } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import archivePackage from '../packages/cli/package.json' with { type: 'json' };
import curationPackage from '../packages/curation/package.json' with { type: 'json' };
import { checkPack } from '../scripts/pack-check.ts';
import { emptyRoot } from './helpers/archive-project.js';
import { useFakeClaude } from './helpers/fake-claude.js';
import { spawnWithStdin } from './helpers/spawn.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const PACK_KILL_MS = 20_000;
const license = Buffer.from('License text\n');
const validPack = {
  dir: 'packages/curation',
  expectedName: CURATION_PACKAGE_NAME,
  files: ['package.json', 'README.md', 'LICENSE', 'dist/index.js', 'dist/bin.js'],
  manifest: {
    name: CURATION_PACKAGE_NAME,
    files: ['dist'],
    bin: { sample: './dist/bin.js' },
    exports: { '.': { '@internal/source': './src/index.ts', default: './dist/index.js' } },
    devDependencies: { '@internal/contract': '0.0.0' },
  },
  license,
  rootLicense: license,
};

function runPack(args: readonly string[], path = process.env.PATH ?? '') {
  return spawnSync(process.execPath, ['scripts/pack-check.ts', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PATH: path, npm_config_cache: join(homedir(), '.npm') },
    timeout: PACK_KILL_MS,
    killSignal: 'SIGKILL',
  });
}

function withTempDir(test: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'archive-pack-test-'));
  try {
    test(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('checkPack', () => {
  it('accepts the listed distribution files and the workspace source condition', () => {
    expect(checkPack(validPack)).toEqual({ ok: true });
  });

  it.each(['package.json', 'README.md', 'LICENSE'])('rejects a pack without %s', (missing) => {
    expect(checkPack({ ...validPack, files: validPack.files.filter((path) => path !== missing) }).ok).toBe(false);
  });

  it.each([
    'src/unlisted.js', 'CHANGELOG.md', 'dist/src/index.js', 'dist/test/case.js',
    'dist/tests/case.js', 'dist/.devflow/plan.md', 'dist/tsconfig.release.json',
    'dist/.env.local', 'dist/.npmrc', 'dist/cert.pem', 'dist/cert.key', 'dist/cert.p12',
    'dist/cert.pfx', 'dist/id_rsa', 'dist/id_ed25519', 'dist/id_ecdsa', 'dist/id_dsa',
    'dist/session.jsonl', 'dist/a.test.js', 'dist/__tests__/a.js', 'dist/a.js.map',
    'dist/../elsewhere.js', 'dist/sub\\item.js',
  ])('rejects the path %s even when the required files are present', (path) => {
    expect(checkPack({ ...validPack, files: [...validPack.files, path] }).ok).toBe(false);
  });

  it.each([
    'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta',
    'bundleDependencies', 'bundledDependencies', 'overrides', 'author', 'contributors', 'maintainers',
  ])('rejects the manifest field %s even when it is empty', (field) => {
    expect(checkPack({ ...validPack, manifest: { ...validPack.manifest, [field]: null } }).ok).toBe(false);
  });

  it.each([
    'preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'prepublishOnly', 'prepack', 'postpack',
  ])('rejects the package script %s', (script) => {
    const manifest = { ...validPack.manifest, scripts: { [script]: 'echo example' } };
    expect(checkPack({ ...validPack, manifest }).ok).toBe(false);
  });

  it.each([
    ['another package name', { name: PUBLISHED_PACKAGE_NAME }],
    ['a private field', { private: false }],
    ['a different files list', { files: ['dist', 'src'] }],
    ['a custom publish registry', { publishConfig: { access: 'public', registry: 'https://example.invalid' } }],
    ['a missing bin target', { bin: { sample: './dist/missing.js' } }],
    ['a missing conditional export target', { exports: { '.': { default: ['./dist/index.js', './dist/missing.js'] } } }],
    ['an invalid export target', { exports: { '.': false } }],
  ])('rejects %s', (_label, fields) => {
    expect(checkPack({ ...validPack, manifest: { ...validPack.manifest, ...fields } }).ok).toBe(false);
  });

  it('rejects the pack when its LICENSE differs from the root LICENSE', () => {
    expect(checkPack({ ...validPack, license: Buffer.from('Other license text\n') }).ok).toBe(false);
  });
});

describe('pack-check command', () => {
  it('rejects a folder outside the two public workspaces', () => {
    const result = runPack(['packages/contract']);
    expect(result).toMatchObject({ status: 1, stdout: '', stderr: 'Unknown package folder.\n' });
  });

  it.each([
    ['exits with an error', 'printf "npm fault\\n" >&2; exit 2', 'npm pack failed.\n'],
    ['prints text instead of JSON', 'printf "not JSON\\n"', 'Invalid npm pack report.\n'],
    ['prints a file entry without a path', 'printf \'[{"filename":"dean0x-archive-0.0.0.tgz","files":[{}]}]\' ', 'Invalid npm pack report.\n'],
  ])('fails without npm output when npm %s', (_label, command, stderr) => {
    withTempDir((dir) => {
      writeFileSync(join(dir, 'npm'), `#!/bin/sh\n${command}\n`, { mode: 0o700 });
      const result = runPack(['packages/cli'], `${dir}${delimiter}${process.env.PATH ?? ''}`);
      expect(result).toMatchObject({ status: 1, stdout: '', stderr });
    });
  });

  it.each(['packages/cli', 'packages/curation'])('packs the public workspace %s', (dir) => {
    withTempDir((out) => {
      const dryRun = runPack([dir]);
      expect(dryRun.stderr).toBe('');
      expect(dryRun.status).toBe(0);
      expect(dryRun.stdout).toMatch(/^dean0x-(archive|curation)-[0-9A-Za-z.-]+\.tgz\n$/);

      const pack = runPack([dir, '--out', out]);
      expect(pack).toMatchObject({ status: 0, stdout: dryRun.stdout, stderr: '' });
      expect(readdirSync(out)).toEqual([pack.stdout.trimEnd()]);
    });
  }, 3 * PACK_KILL_MS);
});

const useClaude = useFakeClaude();
const consumer = fileURLToPath(new URL('./consumer-fixture/packed.mjs', import.meta.url));

function installPacks(out: string): string {
  const packs = ['packages/cli', 'packages/curation'].map(dir => {
    const pack = runPack([dir, '--out', out]);
    expect(pack).toMatchObject({ status: 0, stderr: '' });
    return join(out, pack.stdout.trimEnd());
  });
  const install = spawnWithStdin('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', ...packs], {
    cwd: out, input: '', env: { ...process.env, npm_config_cache: join(homedir(), '.npm') },
  });
  expect(install).toMatchObject({ kind: 'clean' });
  copyFileSync(consumer, join(out, 'packed.mjs'));
  return join(out, 'node_modules', PUBLISHED_PACKAGE_NAME, 'dist', 'bin.js');
}

function initPacked(bin: string, cwd: string, managed: boolean): void {
  const env = { ...useClaude().env };
  if (managed) {
    const consent = join(cwd, 'consent.json');
    writeFileSync(consent, JSON.stringify({ v: 1, all: true, bundle: 'fixture', projects: {
      [join(cwd, NAMES.gitDir)]: { state: 'on', id: 'abcdefghijklmnop', at: '2000-01-01T00:00:00.000Z' },
    } }), { mode: 0o600 });
    env[NAMES.consentFileEnv] = consent;
  }
  expect(spawnWithStdin(process.execPath, [bin, 'init'], { cwd, env, input: '' })).toMatchObject({
    kind: 'clean', stdout: 'initialized\n', stderr: '',
  });
}

function packedResult(out: string, cwd: string): unknown {
  const result = spawnWithStdin(process.execPath, [join(out, 'packed.mjs')], { cwd, input: '' });
  if (result.kind !== 'clean') throw new Error(result.kind === 'harness-error' ? result.error.message : result.stderr);
  return JSON.parse(result.stdout);
}

it('uses the packed curation API in stand-alone and managed projects from the packed archive', () => {
  withTempDir(out => {
    const bin = installPacks(out);
    for (const managed of [false, true]) {
      const cwd = emptyRoot(true);
      initPacked(bin, cwd, managed);
      mkdirSync(join(cwd, '.devflow', 'curation'), { recursive: true });
      writeFileSync(join(cwd, '.devflow', 'curation', 'decisions.md'), '## ADR-001: Inspect seedlings\n');
      expect.soft(packedResult(out, cwd), `managed: ${managed}`).toMatchObject({
        status: { exitCode: 0, stdout: [expect.stringContaining('curation: enabled')], stderr: [] },
        notes: { ok: true, value: expect.stringContaining('ADR-001') },
        reports: [],
      });
    }
  });
}, 4 * PACK_KILL_MS);

it('reports an unknown project record form without calling an inactive project incompatible', () => {
  withTempDir(out => {
    const bin = installPacks(out);
    const cwd = emptyRoot(true);
    expect(packedResult(out, cwd)).toMatchObject({ status: { exitCode: 1, stderr: ['NOT_ACTIVE: The project is not active.'] } });
    initPacked(bin, cwd, false);
    const path = join(cwd, NAMES.gitDir, NAMES.gitStoreDir, NAMES.project);
    const record = readFileSync(path, 'utf8');
    for (const [field, schema, form] of [
      [{ schema: 99 }, 99, 'schema 99'],
      [{ future: true }, 1, 'schema 1 with unsupported fields'],
    ] as const) {
      writeFileSync(path, JSON.stringify({ ...JSON.parse(record), ...field }));
      const diagnosis = `does not support project.json (${form}). The record does not name its archive version.`;
      const advice = 'For archive 0.2.3 projects, install @dean0x/curation@0.2.0. For this record, use curation from the archive that made it.';
      const libraryMessage = `${CURATION_PACKAGE_NAME} ${curationPackage.version} ${diagnosis} ${advice}`;
      expect.soft(packedResult(out, cwd)).toMatchObject({
        status: { exitCode: 1, stdout: [], stderr: [`UNSUPPORTED_PROJECT_RECORD: ${libraryMessage}`] },
        notes: { ok: false, error: { code: 'UNSUPPORTED_PROJECT_RECORD', schema } },
        reports: [libraryMessage],
      });
      const cliMessage = `Curation in ${PUBLISHED_PACKAGE_NAME} ${archivePackage.version} ${diagnosis} ${advice}`;
      expect.soft(spawnWithStdin(process.execPath, [bin, 'curation', 'status'], { cwd, input: '' })).toMatchObject({
        kind: 'failed', status: 1, stdout: '', stderr: `UNSUPPORTED_PROJECT_RECORD: ${cliMessage}\n`,
      });
    }
    writeFileSync(join(cwd, NAMES.gitDir, NAMES.anchor), '12345678-1234-4234-8234-123456789abc\n');
    expect(packedResult(out, cwd)).toMatchObject({ status: { exitCode: 1, stderr: ['NOT_ACTIVE: The project is not active.'] } });
  });
}, 4 * PACK_KILL_MS);
