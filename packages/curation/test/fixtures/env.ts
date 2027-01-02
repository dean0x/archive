import fs, { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { checkActiveProject } from '@internal/archive';
import { NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach } from 'vitest';
import { PROJECT_ID, initializedRoot, projectBytes, unwrap } from '../../../../tests/helpers/archive-project.js';

export interface TestProject {
  readonly root: string;
  readonly project: ProjectRef;
  readonly curationDir: string;
}

export interface HomeTrap {
  readonly violations: readonly string[];
  assertClean(): void;
  restore(): void;
}

type PathFunction = (...args: unknown[]) => unknown;

const TRAPPED = [
  'accessSync', 'appendFileSync', 'chmodSync', 'copyFileSync', 'existsSync', 'lstatSync', 'mkdirSync',
  'openSync', 'opendirSync', 'readFileSync', 'readdirSync', 'readlinkSync', 'realpathSync', 'renameSync',
  'rmSync', 'statSync', 'truncateSync', 'unlinkSync', 'utimesSync', 'writeFileSync',
] as const;
const TRAPPED_ASYNC = [
  'access', 'appendFile', 'chmod', 'copyFile', 'lstat', 'mkdir', 'open', 'opendir', 'readFile', 'readdir',
  'readlink', 'realpath', 'rename', 'rm', 'stat', 'truncate', 'unlink', 'utimes', 'writeFile',
] as const;

/** The directory that holds the real user's settings. Only the path string is computed. */
export function realSettingsDirs(): readonly string[] {
  return [join(userInfo().homedir, '.claude')];
}

/** The isolated home that the workspace setup file gives every test file. */
export function fakeHome(): string {
  const home = homedir();
  if (home === userInfo().homedir || !basename(home).startsWith('archive-test-home-') ||
    !home.startsWith(resolve(tmpdir()))) {
    throw new Error('The test HOME is not the isolated fake home');
  }
  return home;
}

function pathOf(value: unknown): string | undefined {
  if (typeof value === 'string') return resolve(value);
  if (value instanceof URL && value.protocol === 'file:') return resolve(value.pathname);
  if (Buffer.isBuffer(value)) return resolve(value.toString('utf8'));
  return undefined;
}

function inside(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}${sep}`);
}

/** Record and refuse every filesystem call that names a protected directory. Restore in reverse order. */
export function installHomeTrap(protectedDirs: readonly string[] = realSettingsDirs()): HomeTrap {
  const dirs = protectedDirs.map(dir => resolve(dir));
  const violations: string[] = [];
  const restores: Array<() => void> = [];
  const wrap = (target: Record<string, unknown>, name: string): void => {
    const original = target[name];
    if (typeof original !== 'function') return;
    const guarded: PathFunction = function guarded(this: unknown, ...args: unknown[]): unknown {
      const hit = args.slice(0, 2).map(pathOf).find(path => path !== undefined && dirs.some(dir => inside(path, dir)));
      if (hit !== undefined) {
        violations.push(`${name}:${hit}`);
        throw Object.assign(new Error('Test touched the protected settings directory'), { code: 'EACCES' });
      }
      return Reflect.apply(original, this, args);
    };
    // `realpathSync` has a second form, `native`, which code under test uses too.
    target[name] = Object.assign(guarded, 'native' in original ? { native: original.native } : {});
    restores.push(() => { target[name] = original; });
  };
  const host = fs as unknown as Record<string, unknown>;
  const promises = fs.promises as unknown as Record<string, unknown>;
  for (const name of TRAPPED) wrap(host, name);
  for (const name of TRAPPED_ASYNC) wrap(host, name);
  for (const name of TRAPPED_ASYNC) wrap(promises, name);
  syncBuiltinESMExports();
  return {
    get violations() { return [...violations]; },
    assertClean() {
      if (violations.length > 0) throw new Error(`Test touched the protected settings directory: ${violations.join(', ')}`);
    },
    restore() {
      for (const restore of restores.splice(0).reverse()) restore();
      syncBuiltinESMExports();
    },
  };
}

/** Fail each test in the file that touches the real settings directory, even if the code swallows the error. */
export function useHomeTrap(): void {
  let trap: HomeTrap | undefined;
  beforeEach(() => {
    fakeHome();
    trap = installHomeTrap();
  });
  afterEach(() => {
    const active = trap;
    trap = undefined;
    active?.restore();
    active?.assertClean();
  });
}

/**
 * Create a fresh temporary git project under the fake home and check it with the public archive check.
 * Each project has the workspace helper's fixed identity unless the caller names another one.
 */
export function createTestProject(options: { readonly projectId?: string } = {}): TestProject {
  fakeHome();
  const root = initializedRoot(true);
  const { projectId = PROJECT_ID } = options;
  if (projectId !== PROJECT_ID) {
    writeFileSync(join(root, NAMES.dataDir, NAMES.project), projectBytes(projectId), { mode: 0o600 });
    writeFileSync(join(root, NAMES.gitDir, NAMES.anchor), `${projectId}\n`, { mode: 0o600 });
  }
  const project = unwrap(checkActiveProject(root));
  return { root, project, curationDir: join(root, NAMES.dataDir, NAMES.curationDir) };
}
