import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURATION_PACKAGE_NAME, PUBLISHED_PACKAGE_NAME } from '@internal/contract';

const requiredFiles = ['package.json', 'README.md', 'LICENSE'];
const distFile = /^dist\/[A-Za-z0-9_-]+\.js$/;
const forbiddenScripts = [
  'preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'prepublishOnly', 'prepack', 'postpack',
];
const publishConfigKeys = new Set(['access', 'provenance']);
const forbiddenFields = [
  'private', 'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta',
  'bundleDependencies', 'bundledDependencies', 'overrides', 'author', 'contributors', 'maintainers',
];
const tarballName = /^[a-z0-9-]+-[0-9A-Za-z.-]+\.tgz$/;

function nameFor(dir: string | undefined): string | undefined {
  switch (dir) {
    case 'packages/cli': return PUBLISHED_PACKAGE_NAME;
    case 'packages/curation': return CURATION_PACKAGE_NAME;
    default: return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAllowed(path: string): boolean {
  return requiredFiles.includes(path) || distFile.test(path);
}

function hasDistTarget(target: unknown, listed: ReadonlySet<string>): boolean {
  if (typeof target !== 'string') return false;
  const path = target.startsWith('./') ? target.slice(2) : target;
  return path.startsWith('dist/') && listed.has(path);
}

function exportsAreListed(target: unknown, listed: ReadonlySet<string>, depth = 0): boolean {
  if (depth === 16) return false;
  if (target === null) return true;
  if (typeof target === 'string') return target.startsWith('./') && hasDistTarget(target, listed);
  if (Array.isArray(target)) return target.every((entry: unknown) => exportsAreListed(entry, listed, depth + 1));
  return isRecord(target) && Object.entries(target).every(([key, entry]) =>
    key === '@internal/source' || exportsAreListed(entry, listed, depth + 1),
  );
}

type PackInput = {
  readonly dir: string;
  readonly expectedName: string;
  readonly files: readonly string[];
  readonly manifest: unknown;
  readonly license: Buffer;
  readonly rootLicense: Buffer;
};

type Failure = { readonly ok: false; readonly error: string };
type PackResult = { readonly ok: true } | Failure;

export function checkPack({ dir, expectedName, files, manifest, license, rootLicense }: PackInput): PackResult {
  if (nameFor(dir) !== expectedName) return { ok: false, error: 'Unknown package folder.' };
  if (!isRecord(manifest) || manifest.name !== expectedName ||
      forbiddenFields.some((field) => Object.hasOwn(manifest, field)) ||
      !Array.isArray(manifest.files) || manifest.files.length !== 1 || manifest.files[0] !== 'dist') {
    return { ok: false, error: 'Invalid package manifest.' };
  }
  const { scripts, publishConfig } = manifest;
  if (scripts !== undefined && (!isRecord(scripts) || forbiddenScripts.some((script) => Object.hasOwn(scripts, script)))) {
    return { ok: false, error: 'Invalid package scripts.' };
  }
  if (publishConfig !== undefined && (!isRecord(publishConfig) ||
      Object.keys(publishConfig).some((key) => !publishConfigKeys.has(key)))) {
    return { ok: false, error: 'Invalid package publish config.' };
  }
  const listed = new Set(files);
  if (!requiredFiles.every((path) => listed.has(path)) || !files.every(isAllowed)) {
    return { ok: false, error: 'Invalid package file list.' };
  }
  if (manifest.bin !== undefined) {
    const targets = isRecord(manifest.bin) ? Object.values(manifest.bin) : [manifest.bin];
    if (!targets.every((target) => hasDistTarget(target, listed))) {
      return { ok: false, error: 'Invalid package bin target.' };
    }
  }
  if (manifest.exports !== undefined && !exportsAreListed(manifest.exports, listed)) {
    return { ok: false, error: 'Invalid package export target.' };
  }
  if (!license.equals(rootLicense)) return { ok: false, error: 'Package LICENSE differs from root LICENSE.' };
  return { ok: true };
}

type PackReport = { readonly filename: string; readonly files: readonly string[] };

function parsePackReport(stdout: string): PackReport | undefined {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(value) || value.length !== 1) return undefined;
  const report: unknown = value[0];
  if (!isRecord(report) || typeof report.filename !== 'string' || !tarballName.test(report.filename) ||
      !Array.isArray(report.files)) return undefined;
  const files: string[] = [];
  for (const entry of report.files as unknown[]) {
    if (!isRecord(entry) || typeof entry.path !== 'string') return undefined;
    files.push(entry.path);
  }
  return { filename: report.filename, files };
}

function runPack(args: readonly string[]): { readonly ok: true; readonly tarball: string } | Failure {
  const [dir, flag, folder] = args;
  const expectedName = nameFor(dir);
  if (dir === undefined || expectedName === undefined) return { ok: false, error: 'Unknown package folder.' };
  if (args.length !== 1 && (args.length !== 3 || flag !== '--out' || !folder)) {
    return { ok: false, error: 'Expected a package folder and optional --out folder.' };
  }

  const root = fileURLToPath(new URL('../', import.meta.url));
  const out = folder === undefined ? undefined : resolve(folder);
  if (out !== undefined) {
    try {
      mkdirSync(out, { recursive: true });
    } catch {
      return { ok: false, error: 'Cannot create pack output folder.' };
    }
  }
  const pack = spawnSync('npm', ['pack', '--json', '--ignore-scripts', '--workspace', dir,
    out === undefined ? '--dry-run' : `--pack-destination=${out}`], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (pack.error || pack.status !== 0) return { ok: false, error: 'npm pack failed.' };
  const report = parsePackReport(pack.stdout);
  if (report === undefined) return { ok: false, error: 'Invalid npm pack report.' };

  let input: PackInput;
  try {
    input = {
      dir, expectedName, files: report.files,
      manifest: JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')),
      license: readFileSync(join(root, dir, 'LICENSE')),
      rootLicense: readFileSync(join(root, 'LICENSE')),
    };
    if (out !== undefined && !statSync(join(out, report.filename)).isFile()) {
      return { ok: false, error: 'Missing package tarball.' };
    }
  } catch {
    return { ok: false, error: 'Cannot read package manifest, LICENSE, or tarball.' };
  }
  const result = checkPack(input);
  if (!result.ok) return result;
  return { ok: true, tarball: report.filename };
}

if (import.meta.main) {
  const result = runPack(process.argv.slice(2));
  if (result.ok) {
    process.stdout.write(`${result.tarball}\n`);
  } else {
    process.stderr.write(`${result.error}\n`);
    process.exitCode = 1;
  }
}
