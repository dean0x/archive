import { accessSync, constants, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, normalize } from 'node:path';
import { statPath } from './fsx.js';

interface DeveloperPaths {
  readonly launcher: string;
  readonly selectionLinks: readonly [string, string];
  readonly legacyEntries: readonly [string, string];
  readonly defaultFolders: readonly [string, string];
}

const SYSTEM_PATHS: DeveloperPaths = {
  launcher: '/usr/bin/git',
  selectionLinks: ['/var/select/developer_dir', '/var/db/xcode_select_link'],
  legacyEntries: ['/usr/share/xcode-select/xcode_dir_link', '/usr/share/xcode-select/xcode_dir_path'],
  defaultFolders: ['/Applications/Xcode.app/Contents/Developer', '/Library/Developer/CommandLineTools'],
};
const MAX_PATH_ENTRIES = 256;
const MAX_PROGRAM_FOLDERS = 256;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

type ProgramStat = (path: string) => Pick<Stats, 'uid' | 'mode' | 'isFile' | 'isDirectory'>;

function findsLauncher(path: string, launcher: string): boolean {
  for (const entry of path.split(delimiter, MAX_PATH_ENTRIES)) {
    if (!isAbsolute(entry) || CONTROL.test(entry)) return false;
    // Preserve the spelling of the entry. A symlink can change the meaning of `..`.
    const candidate = `${entry}${entry.endsWith('/') ? '' : '/'}git`;
    const found = statPath(candidate);
    if (!found.ok) return false;
    if (candidate === launcher) {
      if (!found.value?.isFile()) return false;
      accessSync(launcher, constants.X_OK);
      return true;
    }
    if (found.value !== undefined) return false;
  }
  return false;
}

// Search order: xcselect_get_developer_dir_path in /usr/lib/libxcselect.dylib on macOS 27.2 (dyld_info -disassemble).
function developerFolder(paths: DeveloperPaths): string | undefined {
  for (const link of paths.selectionLinks) {
    const found = statPath(link);
    if (!found.ok) return undefined;
    if (found.value === undefined) continue;
    if (!found.value.isSymbolicLink()) return undefined;
    const target = readlinkSync(link);
    if (!isAbsolute(target) || normalize(target) !== target || target.endsWith('/') || CONTROL.test(target)) return undefined;
    return statSync(target).isDirectory() ? target : undefined;
  }
  for (const entry of paths.legacyEntries) {
    const found = statPath(entry);
    if (!found.ok || found.value !== undefined) return undefined;
  }
  for (const folder of paths.defaultFolders) {
    const found = statPath(join(folder, 'usr/lib/libxcrun.dylib'), path => statSync(path, { bigint: true }));
    if (!found.ok) return undefined;
    if (found.value !== undefined) return folder;
  }
  return undefined;
}

function hasRootOwner(stat: Pick<Stats, 'uid' | 'mode'>): boolean {
  return stat.uid === 0 && (stat.mode & 0o002) === 0;
}

function isDirectProgram(program: string, inspect: ProgramStat): boolean {
  if (realpathSync.native(program) !== program) return false;
  const file = inspect(program);
  if (!file.isFile() || !hasRootOwner(file) || (file.mode & 0o111) === 0) return false;
  let folder = dirname(program);
  for (let depth = 0; depth < MAX_PROGRAM_FOLDERS; depth += 1) {
    const stat = inspect(folder);
    if (!stat.isDirectory() || !hasRootOwner(stat)) return false;
    const parent = dirname(folder);
    if (parent === folder) return true;
    folder = parent;
  }
  return false;
}

export function findDirectGit(
  platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env,
  paths: DeveloperPaths = SYSTEM_PATHS, inspect: ProgramStat = lstatSync,
): string | undefined {
  if (platform !== 'darwin' || env.DEVELOPER_DIR !== undefined || env.TOOLCHAINS !== undefined || env.PATH === undefined) return undefined;
  try {
    if (!findsLauncher(env.PATH, paths.launcher)) return undefined;
    const developer = developerFolder(paths);
    if (developer === undefined) return undefined;
    const program = join(developer, 'usr/bin/git');
    if (!isDirectProgram(program, inspect)) return undefined;
    accessSync(program, constants.X_OK);
    return program;
  } catch {
    // If a path check fails, use Git from PATH.
    return undefined;
  }
}
