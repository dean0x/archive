import { isUtf8 } from 'node:buffer';
import { realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, sep } from 'node:path';
import {
  NAMES, err, ok, parseAnchorSiblingName, parseIndexName, parseJson, parseProject, parseStagingName,
} from '@internal/contract';
import type { ProjectId, ProjectRef, Result } from '@internal/contract';
import { inspectPrivate, listPrivateDir, readPrivate, statPath } from './fsx.js';
import type { PathKind, PathStat } from './fsx.js';
import { gitCommonDir, gitTracked } from './git.js';

const MAX_DEPTH = 256;
const MAX_ADOPT_ENTRIES = 100_000;
const PROJECT_MAX_BYTES = 64 * 1024;
const BAD_COMPONENT = /[\\\u0000-\u001f\u007f-\u009f]/;
const ARCHIVE_FILES: ReadonlySet<string> = new Set([
  NAMES.state, NAMES.config, NAMES.install, NAMES.feedback, NAMES.tombstones, NAMES.lock,
  NAMES.maintenanceLock, NAMES.workerPid, NAMES.errorLog,
]);
const SIDECARS = [NAMES.journalSuffix, NAMES.walSuffix, NAMES.shmSuffix];

export type GuardMode = 'read' | 'write';
export type ProjectLocation = { readonly root: string; readonly commonDir: string | null };

export const PROJECT_PATH = join(NAMES.dataDir, NAMES.project);

export function archivePath(name: string): string {
  return join(NAMES.dataDir, NAMES.archiveDir, name);
}

function component(part: string): boolean {
  return part.length > 0 && part !== '.' && part !== '..' && Buffer.byteLength(part) <= 255 && !BAD_COMPONENT.test(part);
}

function archiveKind(parts: readonly string[]): PathKind | undefined {
  const name = parts[2];
  if (name === undefined) return 'directory';
  if (name === NAMES.queueDir) return parts.length === 3 ? 'directory' : 'file';
  if (name === NAMES.sessionsDir) return parts.length <= 5 ? 'directory' : 'file';
  const suffix = SIDECARS.find(s => name.endsWith(s));
  const base = suffix === undefined ? name : name.slice(0, -suffix.length);
  if (ARCHIVE_FILES.has(base) || parseIndexName(base).ok || parseStagingName(base).ok) return 'file';
  return undefined;
}

function leafKind(parts: readonly string[]): PathKind | undefined {
  if (parts.length === 1) return 'directory';
  switch (parts[1]) {
    case NAMES.project: case NAMES.ignoreFile: return 'file';
    case NAMES.curationDir: return parts.length === 2 ? 'directory' : undefined;
    case NAMES.archiveDir: return archiveKind(parts);
    default: return undefined;
  }
}

/** Check a root-relative path. Absence is safe; the operation decides whether a file must exist. */
export function guardPath(p: Pick<ProjectRef, 'root'>, relPath: string, mode: GuardMode, stat?: PathStat): Result<void> {
  const parts = relPath.split(sep);
  if ((mode !== 'read' && mode !== 'write') || !isAbsolute(p.root) || normalize(p.root) !== p.root ||
    parts.length > MAX_DEPTH || !parts.every(component)) return err('UNTRUSTED_FILE');
  if (parts.length === 1 && relPath === NAMES.nonGitInstallLock) {
    const lock = inspectPrivate(join(p.root, relPath), 'file', stat);
    return lock.ok ? ok(undefined) : lock;
  }
  if (parts[0] !== NAMES.dataDir) return err('UNTRUSTED_FILE');
  let path = p.root;
  for (const [i, part] of parts.entries()) {
    path = join(path, part);
    const prefixKind = leafKind(parts.slice(0, i + 1));
    if (i < parts.length - 1 && prefixKind === 'file') return err('UNTRUSTED_FILE');
    const kind = i === parts.length - 1 ? prefixKind : 'directory';
    const current = inspectPrivate(path, kind, stat);
    if (!current.ok) return current;
    if (current.value === undefined) return ok(undefined);
  }
  return ok(undefined);
}

export function checkWriterFiles(p: ProjectRef, stat?: PathStat): Result<void> {
  for (const name of [NAMES.lock, `${NAMES.lock}${NAMES.journalSuffix}`, NAMES.state, NAMES.queueDir]) {
    const safe = guardPath(p, archivePath(name), 'write', stat);
    if (!safe.ok) return safe;
  }
  return ok(undefined);
}

/**
 * Read the project id from a `project.json` at a path that the caller has checked: a private file of this user. The
 * file is the only marker of this tool's data folder, wherever that folder is now.
 */
export function readProjectFile(path: string): Result<ProjectId> {
  const bytes = readPrivate(path, PROJECT_MAX_BYTES);
  if (!bytes.ok) return bytes.error.code === 'UNTRUSTED_FILE' ? bytes : err('NOT_ACTIVE');
  if (!isUtf8(bytes.value)) return err('NOT_ACTIVE');
  const json = parseJson(bytes.value.toString('utf8'));
  if (!json.ok) return err('NOT_ACTIVE');
  const parsed = parseProject(json.value);
  return parsed.ok ? ok(parsed.value.project_id) : err('NOT_ACTIVE');
}

/** Read the project id from `project.json` after the path guard. */
export function readProjectId(p: Pick<ProjectRef, 'root'>): Result<ProjectId> {
  const guard = guardPath(p, PROJECT_PATH, 'read');
  return guard.ok ? readProjectFile(join(p.root, PROJECT_PATH)) : guard;
}

/**
 * Check an existing data folder before `init` adopts it. A folder that has no valid `project.json` belongs to
 * another tool or to nobody, so it is refused; a later purge must never remove files that this tool did not write.
 */
export function checkAdoptable(root: string, stat?: PathStat): Result<void> {
  const data = inspectPrivate(join(root, NAMES.dataDir), 'directory', stat);
  if (!data.ok) return data;
  if (data.value === undefined) return ok(undefined);
  if (!readProjectId({ root }).ok) return err('UNTRUSTED_FILE');
  const paths: string[] = [NAMES.dataDir];
  for (let scanned = 0; scanned < MAX_ADOPT_ENTRIES; scanned += 1) {
    const relPath = paths.pop();
    if (relPath === undefined) return ok(undefined);
    const guarded = guardPath({ root }, relPath, 'read', stat);
    if (!guarded.ok) return guarded;
    const path = join(root, relPath);
    const item = inspectPrivate(path, undefined, stat);
    if (!item.ok) return item;
    if (item.value === undefined && relPath !== NAMES.dataDir) return err('UNTRUSTED_FILE');
    if (!item.value?.isDirectory()) continue;
    const children = listPrivateDir(path, MAX_ADOPT_ENTRIES - scanned - paths.length - 1);
    if (!children.ok) return err('UNTRUSTED_FILE');
    for (const name of children.value) {
      if (!component(name)) return err('UNTRUSTED_FILE');
      paths.push(join(relPath, name));
    }
  }
  return paths.length === 0 ? ok(undefined) : err('UNTRUSTED_FILE');
}

function ownerPath(path: string, kind: PathKind, stat?: PathStat): Result<boolean> {
  const item = statPath(path, stat);
  if (!item.ok) return item;
  if (item.value === undefined) return ok(false);
  const rightType = kind === 'file' ? item.value.isFile() && item.value.nlink === 1n : item.value.isDirectory();
  return rightType && item.value.uid === BigInt(process.getuid?.() ?? -1) ? ok(true) : err('UNTRUSTED_FILE');
}

export function checkCommonDirFile(p: ProjectLocation, name: string, stat?: PathStat): Result<void> {
  if (p.commonDir === null) return err('NO_ANCHOR');
  if (name !== NAMES.anchor && name !== NAMES.gitInstallLock && !parseAnchorSiblingName(name).ok) return err('BAD_INPUT');
  if (p.commonDir !== join(p.root, NAMES.gitDir)) return err('UNTRUSTED_FILE');
  const dir = ownerPath(p.commonDir, 'directory', stat);
  if (!dir.ok || !dir.value) return err('UNTRUSTED_FILE');
  const file = inspectPrivate(join(p.commonDir, name), 'file', stat);
  return file.ok ? ok(undefined) : file;
}

export function checkClaudeDir(root: string, stat?: PathStat): Result<void> {
  const failure = err('SETTINGS_UNTRUSTED');
  const claude = join(root, NAMES.claudeDir);
  const dir = ownerPath(claude, 'directory', stat);
  if (!dir.ok) return failure;
  if (dir.value) {
    try {
      if (realpathSync(claude) !== claude) return failure;
    } catch {
      return failure;
    }
    const skills = ownerPath(join(claude, NAMES.claudeSkillsDir), 'directory', stat);
    const local = ownerPath(join(claude, NAMES.settingsLocal), 'file', stat);
    if (!skills.ok || !local.ok) return failure;
  }
  const git = gitCommonDir(root);
  if (!git.ok) return failure;
  if (git.value !== null) {
    const tracked = gitTracked(root, join(NAMES.claudeDir, NAMES.settingsLocal));
    if (!tracked.ok || tracked.value) return failure;
  }
  return ok(undefined);
}
