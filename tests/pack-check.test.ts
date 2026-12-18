import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURATION_PACKAGE_NAME, PUBLISHED_PACKAGE_NAME } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { checkPack } from '../scripts/pack-check.ts';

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
