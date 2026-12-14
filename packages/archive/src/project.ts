import { isUtf8 } from 'node:buffer';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { NAMES, err, ok, parseHookPayload, parseJson, parseProject, parseProjectId } from '@internal/contract';
import type { HookPayload, ProjectId, ProjectRef, Result } from '@internal/contract';
import { inspectPrivate, readPrivate, statPath } from './fsx.js';
import { gitCommonDir, gitIgnored, gitTracked } from './git.js';
import { archivePath, checkCommonDirFile, guardPath } from './guards.js';
import type { ProjectLocation } from './guards.js';
import { firstSourceCwd } from './hook-source.js';

const MAX_ANCESTORS = 256;
const PROJECT_MAX_BYTES = 64 * 1024;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const PROJECT_PATH = join(NAMES.dataDir, NAMES.project);

const resolvedProjects = new WeakSet<ProjectLocation>();
const activeProjects = new WeakMap<ProjectRef, ProjectLocation>();

function resolved(root: string, commonDir: string | null): Result<ProjectLocation> {
  const value = Object.freeze({ root, commonDir });
  resolvedProjects.add(value);
  return ok(value);
}

function physicalDir(cwd: string): Result<string> {
  if (typeof cwd !== 'string') return err('BAD_INPUT');
  if (!isAbsolute(cwd) || CONTROL.test(cwd)) return err('NOT_A_PROJECT');
  try {
    const path = realpathSync(cwd);
    const stat = statPath(path);
    return !CONTROL.test(path) && stat.ok && stat.value?.isDirectory() ? ok(path) : err('NOT_A_PROJECT');
  } catch {
    return err('NOT_A_PROJECT');
  }
}

function resolve(cwd: string, fresh: boolean): Result<ProjectLocation> {
  const path = physicalDir(cwd);
  if (!path.ok) return path;
  const git = gitCommonDir(path.value);
  if (!git.ok) return git;
  if (git.value !== null) {
    if (basename(git.value) !== NAMES.gitDir) return err('NOT_A_PROJECT');
    const dir = statPath(git.value);
    const root = physicalDir(dirname(git.value));
    return dir.ok && dir.value?.isDirectory() && root.ok && join(root.value, NAMES.gitDir) === git.value
      ? resolved(root.value, git.value) : err('NOT_A_PROJECT');
  }

  let ancestor = path.value;
  let nearest: string | undefined;
  for (let depth = 0; depth < MAX_ANCESTORS; depth += 1) {
    // A damaged repository marker must not authorize a non-Git project.
    const marker = statPath(join(ancestor, NAMES.gitDir));
    if (!marker.ok || marker.value !== undefined) return err('NOT_A_PROJECT');
    if (nearest === undefined) {
      const guard = guardPath({ root: ancestor }, PROJECT_PATH, 'read');
      if (!guard.ok) return guard;
      const file = inspectPrivate(join(ancestor, PROJECT_PATH), 'file');
      if (!file.ok) return file;
      if (file.value !== undefined) nearest = ancestor;
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) {
      if (nearest !== undefined) return resolved(nearest, null);
      return fresh ? resolved(path.value, null) : err('NOT_A_PROJECT');
    }
    ancestor = parent;
  }
  return err('NOT_A_PROJECT');
}

export function resolveProject(cwd: string): Result<ProjectLocation> {
  return resolve(cwd, false);
}

export function checkInstallRoot(root: string): Result<void> {
  const physical = physicalDir(root);
  if (!physical.ok) return physical;
  const home = physicalDir(homedir());
  if (!home.ok) return err('ROOT_REFUSED');
  return physical.value === dirname(physical.value) || physical.value === home.value ? err('ROOT_REFUSED') : ok(undefined);
}

export function resolveInstallProject(cwd: string): Result<ProjectLocation> {
  const initial = checkInstallRoot(cwd);
  if (!initial.ok) return initial;
  const location = resolve(cwd, true);
  if (!location.ok) return location;
  const root = checkInstallRoot(location.value.root);
  return root.ok ? location : root;
}

function readProjectId(location: ProjectLocation): Result<ProjectId> {
  const guard = guardPath(location, PROJECT_PATH, 'read');
  if (!guard.ok) return guard;
  const bytes = readPrivate(join(location.root, PROJECT_PATH), PROJECT_MAX_BYTES);
  if (!bytes.ok) return bytes.error.code === 'UNTRUSTED_FILE' ? bytes : err('NOT_ACTIVE');
  if (!isUtf8(bytes.value)) return err('NOT_ACTIVE');
  const json = parseJson(bytes.value.toString('utf8'));
  if (!json.ok) return err('NOT_ACTIVE');
  const parsed = parseProject(json.value);
  return parsed.ok ? ok(parsed.value.project_id) : err('NOT_ACTIVE');
}

function checkIdentity(location: ProjectLocation): Result<ProjectId> {
  const id = readProjectId(location);
  if (!id.ok) return id;
  if (location.commonDir === null) {
    const gitMarker = statPath(join(location.root, NAMES.gitDir));
    return gitMarker.ok && gitMarker.value === undefined ? id : err('NOT_ACTIVE');
  }
  const guard = checkCommonDirFile(location, NAMES.anchor);
  if (!guard.ok) return guard;
  const bytes = readPrivate(join(location.commonDir, NAMES.anchor), 64);
  if (!bytes.ok) return bytes.error.code === 'UNTRUSTED_FILE' ? bytes : err('NOT_ACTIVE');
  const text = bytes.value.toString('utf8');
  const parsed = parseProjectId(text.endsWith('\n') ? text.slice(0, -1) : text);
  return parsed.ok && parsed.value === id.value ? id : err('NOT_ACTIVE');
}

function active(location: ProjectLocation, projectId: ProjectId): Result<ProjectRef> {
  const ref = Object.freeze({ root: location.root, projectId }) as ProjectRef;
  activeProjects.set(ref, location);
  return ok(ref);
}

export function checkActiveProjectFast(location: ProjectLocation): Result<ProjectRef> {
  if (!resolvedProjects.has(location)) return err('NOT_ACTIVE');
  const id = checkIdentity(location);
  return id.ok ? active(location, id.value) : id;
}

export function resolveHookProject(dir: string | undefined, payload?: HookPayload, configDir?: string): Result<ProjectRef> {
  if (configDir !== undefined && typeof configDir !== 'string') return err('BAD_INPUT');
  const parsed = payload === undefined ? ok(undefined) : parseHookPayload(payload);
  if (!parsed.ok) return parsed;
  const cwd = dir === undefined ? parsed.value && firstSourceCwd(parsed.value, configDir) : ok(dir);
  if (cwd === undefined) return err('NOT_A_PROJECT');
  if (!cwd.ok) return cwd;
  const location = resolveProject(cwd.value);
  return location.ok ? checkActiveProjectFast(location.value) : location;
}

export function checkActiveProject(root: string): Result<ProjectRef> {
  const location = resolveProject(root);
  if (!location.ok) return location;
  const id = checkIdentity(location.value);
  if (!id.ok) return id;
  if (location.value.commonDir !== null) {
    const tracked = gitTracked(location.value.root, NAMES.dataDir);
    if (!tracked.ok) return tracked;
    if (tracked.value) return err('TRACKED_FILES');
    const ignoreFile = guardPath(location.value, join(NAMES.dataDir, NAMES.ignoreFile), 'read');
    if (!ignoreFile.ok) return ignoreFile;
    const ignored = gitIgnored(location.value.root, archivePath(''));
    if (!ignored.ok) return ignored;
    if (!ignored.value) return err('NOT_IGNORED');
  }
  return active(location.value, id.value);
}

/** Recheck the identity on disk without invoking Git. */
export function recheckProject(p: ProjectRef): Result<ProjectLocation> {
  const location = activeProjects.get(p);
  if (location === undefined) return err('NOT_ACTIVE');
  const physical = physicalDir(location.root);
  if (!physical.ok || physical.value !== location.root) return err('NOT_ACTIVE');
  const id = checkIdentity(location);
  if (!id.ok) return id;
  return id.value === p.projectId ? ok(location) : err('NOT_ACTIVE');
}
