import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { NAMES, err, ok, parseHookPayload } from '@internal/contract';
import type { HookPayload, ProjectFile, ProjectRef, Result } from '@internal/contract';
import { findDirectGit } from './direct-git.js';
import { inspectPrivate, statPath } from './fsx.js';
import { gitCommonDir, gitIgnored, gitTracked, hookGitCall } from './git.js';
import type { GitCall } from './git.js';
import { PROJECT_PATH, archivePath, checkCommonDir, guardPath, readAnchorId, readProjectRecord, storePath } from './guards.js';
import type { ProjectLocation } from './guards.js';
import { firstSourceCwd } from './hook-source.js';
import { system } from './system.js';

const MAX_ANCESTORS = 256;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const resolvedProjects = new WeakSet<ProjectLocation>();
const activeProjects = new WeakMap<ProjectRef, ProjectLocation>();
const managedProjects = new WeakSet<ProjectRef>();
const standaloneWorkers = new WeakSet<ProjectRef>();

/** The mode from the identity check that gave the hook its project reference. */
export const isManagedProject = (p: ProjectRef): boolean => managedProjects.has(p);

/** Read the mode on disk. By default a reference that starts managed stays managed for its lifetime. */
export function isManagedOnDisk(p: ProjectRef, source: 'reference-or-record' | 'record' = 'reference-or-record'): Result<boolean> {
  if (!activeProjects.has(p)) return err('NOT_ACTIVE');
  if (source !== 'reference-or-record' && source !== 'record') return err('BAD_INPUT');
  if (source === 'reference-or-record' && isManagedProject(p)) return ok(true);
  const record = readProjectRecord(p);
  if (!record.ok) return record;
  return record.value.project_id === p.projectId ? ok(record.value.managed === true) : err('NOT_ACTIVE');
}

/** Restrict later identity checks of this reference to a stand-alone store. */
export function standaloneWorkerProject(p: ProjectRef): Result<ProjectRef> {
  const location = activeProjects.get(p);
  if (location === undefined || isManagedProject(p)) return err('NOT_ACTIVE');
  const worker = Object.freeze({ ...p }) as ProjectRef;
  activeProjects.set(worker, location);
  standaloneWorkers.add(worker);
  return ok(worker);
}

function selectGitStore(root: string, commonDir: string): Result<string> {
  const common = checkCommonDir({ root, commonDir });
  if (!common.ok) return common;
  const storeDir = join(common.value, NAMES.gitStoreDir);
  const existing = inspectPrivate(storeDir, 'directory');
  if (!existing.ok) return existing;
  if (existing.value !== undefined) return ok(storeDir);
  const anchor = readAnchorId({ root, commonDir });
  if (!anchor.ok) return anchor;
  if (anchor.value !== null) {
    const legacyDir = storePath({ root }, NAMES.dataDir);
    const legacy = statPath(legacyDir);
    if (!legacy.ok) return legacy;
    if (legacy.value !== undefined) {
      const record = readProjectRecord({ root }, anchor.value);
      if (!record.ok) return record.error.code === 'NOT_ACTIVE' ? err('UNTRUSTED_FILE') : record;
      if (record.value.project_id === anchor.value) return ok(legacyDir);
    }
  }
  return ok(storeDir);
}

/** Report a valid legacy store that the Git project did not select. Read it without any change. */
export function unusedLegacyStoreNote(p: Pick<ProjectRef, 'root' | 'storeDir'>) {
  if (p.storeDir !== join(p.root, NAMES.gitDir, NAMES.gitStoreDir) || !readProjectRecord({ root: p.root }).ok) return undefined;
  return `An older store in ${NAMES.dataDir}/ is not in use. Its sessions stay on disk.` as const;
}

function resolved(root: string, commonDir: string | null): Result<ProjectLocation> {
  const storeDir = commonDir === null ? ok(storePath({ root }, NAMES.dataDir)) : selectGitStore(root, commonDir);
  if (!storeDir.ok) return storeDir;
  const value = Object.freeze({ root, commonDir, storeDir: storeDir.value });
  resolvedProjects.add(value);
  return ok(value);
}

function physicalDir(cwd: string): Result<string> {
  if (typeof cwd !== 'string') return err('BAD_INPUT');
  if (!isAbsolute(cwd) || CONTROL.test(cwd)) return err('NOT_A_PROJECT');
  try {
    const path = system.realPath(cwd);
    const stat = statPath(path);
    return !CONTROL.test(path) && stat.ok && stat.value?.isDirectory() ? ok(path) : err('NOT_A_PROJECT');
  } catch {
    return err('NOT_A_PROJECT');
  }
}

function resolve(cwd: string, fresh: boolean, gitCall?: () => GitCall): Result<ProjectLocation> {
  const path = physicalDir(cwd);
  if (!path.ok) return path;
  const git = gitCommonDir(path.value, gitCall?.());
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
      const file = inspectPrivate(storePath({ root: ancestor }, PROJECT_PATH), 'file');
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

function checkIdentity(location: ProjectLocation): Result<ProjectFile> {
  if (location.commonDir === null) {
    const record = readProjectRecord(location);
    if (!record.ok) return record;
    const gitMarker = statPath(join(location.root, NAMES.gitDir));
    return gitMarker.ok && gitMarker.value === undefined ? record : err('NOT_ACTIVE');
  }
  const anchor = readAnchorId(location);
  if (!anchor.ok) return anchor;
  const record = readProjectRecord(location, anchor.value ?? undefined);
  if (!record.ok) return record;
  return anchor.value === record.value.project_id ? record : err('NOT_ACTIVE');
}

function active(location: ProjectLocation, record: ProjectFile): Result<ProjectRef> {
  const ref = Object.freeze({ root: location.root, storeDir: location.storeDir, projectId: record.project_id }) as ProjectRef;
  activeProjects.set(ref, location);
  if (record.managed === true) managedProjects.add(ref);
  return ok(ref);
}

export function checkActiveProjectFast(location: ProjectLocation): Result<ProjectRef> {
  if (!resolvedProjects.has(location)) return err('NOT_ACTIVE');
  const id = checkIdentity(location);
  return id.ok ? active(location, id.value) : id;
}

/** `event` is the event of the hook. At the start of a session Git gets more time. */
export function resolveHookProject(
  dir: string | undefined, payload?: HookPayload, configDir?: string, event?: string,
): Result<ProjectRef> {
  if (configDir !== undefined && typeof configDir !== 'string') return err('BAD_INPUT');
  const parsed = payload === undefined ? ok(undefined) : parseHookPayload(payload);
  if (!parsed.ok) return parsed;
  const cwd = dir === undefined ? parsed.value && firstSourceCwd(parsed.value, configDir) : ok(dir);
  if (cwd === undefined) return err('NOT_A_PROJECT');
  if (!cwd.ok) return cwd;
  const location = resolve(cwd.value, false, () => hookGitCall(event, findDirectGit()));
  return location.ok ? checkActiveProjectFast(location.value) : location;
}

export function checkLegacyGitStore(location: ProjectLocation, mode: 'active' | 'install' = 'active'): Result<void> {
  if (location.commonDir === null || location.storeDir !== storePath({ root: location.root }, NAMES.dataDir)) return ok(undefined);
  const tracked = gitTracked(location.root, NAMES.dataDir);
  if (!tracked.ok) return tracked;
  if (tracked.value) return err('TRACKED_FILES');
  const relative = join(NAMES.dataDir, NAMES.ignoreFile);
  const safe = guardPath(location, relative, 'read');
  if (!safe.ok) return safe;
  if (mode === 'install') {
    const file = inspectPrivate(storePath(location, relative), 'file');
    if (!file.ok) return file;
    if (file.value === undefined) return ok(undefined);
  }
  const ignored = gitIgnored(location.root, archivePath(''));
  if (!ignored.ok) return ignored;
  return ignored.value ? ok(undefined) : err('NOT_IGNORED');
}

type NotesProject = { readonly project: ProjectRef; readonly consentPath: string | undefined };
export function checkActiveProject(root: string, purpose: 'notes'): Result<NotesProject>;
export function checkActiveProject(root: string): Result<ProjectRef>;
export function checkActiveProject(root: string, purpose?: 'notes'): Result<ProjectRef | NotesProject> {
  const location = resolveProject(root);
  if (!location.ok) return location;
  const id = checkIdentity(location.value);
  if (!id.ok && purpose === 'notes' && id.error.code === 'NOT_ACTIVE') {
    const safe = guardPath(location.value, PROJECT_PATH, 'read');
    const file = safe.ok ? statPath(storePath(location.value, PROJECT_PATH)) : safe;
    if (!file.ok || file.value !== undefined) return err('BAD_INPUT');
  }
  if (!id.ok) return id;
  const legacy = checkLegacyGitStore(location.value);
  const project = legacy.ok ? active(location.value, id.value) : legacy;
  if (!project.ok || purpose !== 'notes') return project;
  return ok({ project: project.value, consentPath: id.value.managed ? id.value.consent_file ?? '' : undefined });
}

/** The real Git common folder of a checked project. */
export function commonDirOf(p: ProjectRef): string | null {
  return activeProjects.get(p)?.commonDir ?? null;
}

/** Recheck the identity on disk without invoking Git. */
export function recheckProject(p: ProjectRef): Result<ProjectLocation> {
  const location = activeProjects.get(p);
  if (location === undefined) return err('NOT_ACTIVE');
  const physical = physicalDir(location.root);
  if (!physical.ok || physical.value !== location.root) return err('NOT_ACTIVE');
  const id = checkIdentity(location);
  if (!id.ok) return id;
  if (id.value.project_id !== p.projectId || (standaloneWorkers.has(p) && id.value.managed === true)) return err('NOT_ACTIVE');
  return ok(location);
}
