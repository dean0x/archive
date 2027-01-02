import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { NAMES, err, ok, parseProjectId } from '@internal/contract';
import type { ProjectId, ProjectRef, Result } from '@internal/contract';
import { atomicWrite, createPrivate, inspectPrivate, makePrivateDir, removePrivateDir, statPath, syncDirectory } from '../fsx.js';
import { gitCommonDir, gitOriginUrl } from '../git.js';
import { checkCommonDirFile, guardPath, readAnchorId, readProjectFile, readProjectId, storePath } from '../guards.js';
import type { ProjectLocation } from '../guards.js';
import { checkActiveProject, checkLegacyGitStore, resolveInstallProject } from '../project.js';
import { redactText } from '../redact/engine.js';
import { checkInstallStore } from './preflight.js';
import type { InitPlan } from './preflight.js';
import { checkUntracked, listTempFolders, newTempPath } from './temp-folders.js';
import { checkRemovalFolder, removeTree } from './tree.js';

const IGNORE_ALL = '*\n';
export const REMOTE_CAP = 2048;
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/** The steps of the data folder, in order. A test seam reports each one after it is done. */
export type CreatePoint = 'anchor' | 'made' | 'project' | 'ignore' | 'archive-dir' | 'synced' | 'renamed' | 'parent-synced';

export interface CreateOptions {
  /** Give a new store the sign of managed mode. An adopted store keeps its mode. */
  readonly managed?: boolean;
  readonly consentFile?: string | undefined;
  /** A test seam, injected only. */
  readonly reached?: (point: CreatePoint) => void;
  /** Report a folder that init did not remove. */
  readonly keptFolder?: (path: string) => void;
}

/** The origin URL with no userinfo, no query and no fragment (contract 2.2). */
export function stripRemote(url: string): string | null {
  const cut = (text: string): string => text.split(/[?#]/u, 1)[0] ?? '';
  let stripped: string;
  if (URL_SCHEME.test(url)) {
    try {
      const parsed = new URL(url);
      parsed.username = '';
      parsed.password = '';
      parsed.search = '';
      parsed.hash = '';
      stripped = parsed.toString();
    } catch {
      return null;
    }
  } else {
    // A form such as `user@host:path`. The userinfo ends at the first at sign before any slash or colon.
    stripped = cut(url).replace(/^[^@/:]*@/u, '');
  }
  return stripped.length === 0 ? null : stripped;
}

function projectRemote(root: string, git: boolean): string | null {
  if (!git) return null;
  const origin = gitOriginUrl(root);
  const stripped = origin.ok && origin.value !== null ? stripRemote(origin.value) : null;
  if (stripped === null) return null;
  // Fail closed: a remote that cannot pass redaction is not stored.
  const redacted = redactText(stripped, REMOTE_CAP);
  return redacted.ok && !redacted.value.truncated ? redacted.value.text : null;
}

function projectFile(id: ProjectId, remote: string | null, { managed, consentFile }: CreateOptions): string {
  return `${JSON.stringify({
    schema: 1, project_id: id, created_at: new Date().toISOString(), remote, ...(managed === true ? { managed, consent_file: consentFile } : {}),
  })}\n`;
}

/** Remove only proven temp folders. In Git, the identity must match the anchor. */
function sweepLeftovers(location: ProjectLocation, anchor: ProjectId | null, kept?: CreateOptions['keptFolder']): void {
  const parent = dirname(location.storeDir);
  if (!checkRemovalFolder(parent).ok) return;
  const names = listTempFolders(parent);
  if (!names.ok) return;
  for (const name of names.value) {
    const folder = join(parent, name);
    const entry = inspectPrivate(folder, 'directory');
    if (entry.ok && entry.value === undefined) continue;
    if (!entry.ok) {
      kept?.(folder);
      continue;
    }
    const markerPath = join(folder, NAMES.project);
    const marker = readProjectFile(markerPath);
    const proven = marker.ok && (location.commonDir === null || marker.value === anchor);
    if ((location.commonDir !== null && !proven) || !checkUntracked(location, name, parent).ok) {
      kept?.(folder);
      continue;
    }
    const removed = proven ? removeTree(folder, markerPath) : removePrivateDir(folder);
    if (!removed.ok) kept?.(folder);
  }
}

/** A check that passed in the preflight and fails now means the project changed in between. */
function unchanged(check: Result<unknown>): Result<void> {
  return check.ok ? ok(undefined) : err('CONCURRENT_CHANGE');
}

function writeAnchor(location: ProjectLocation, id: ProjectId): Result<void> {
  if (location.commonDir === null) return ok(undefined);
  const guard = checkCommonDirFile(location, NAMES.anchor);
  if (!guard.ok) return err('CONCURRENT_CHANGE');
  return atomicWrite(join(location.commonDir, NAMES.anchor), `${id}\n`);
}

/** Publish the complete store by renaming a temp folder in the same parent. */
function buildDataFolder(
  location: ProjectLocation, id: ProjectId, newAnchor: boolean, options: CreateOptions, reached: (point: CreatePoint) => void,
): Result<void> {
  const { root } = location;
  const data = storePath(location, NAMES.dataDir);
  const parent = dirname(data);
  const temp = newTempPath(parent);
  let made = false;
  try {
    mkdirSync(temp, 0o700);
    made = true;
    reached('made');
    for (const [name, bytes, point] of [
      [NAMES.project, projectFile(id, projectRemote(root, location.commonDir !== null), options), 'project'],
      [NAMES.ignoreFile, IGNORE_ALL, 'ignore'],
    ] as const) {
      const written = createPrivate(join(temp, name), bytes);
      if (!written.ok) return written;
      reached(point);
    }
    const archive = makePrivateDir(join(temp, NAMES.archiveDir));
    if (!archive.ok) return archive;
    reached('archive-dir');
    for (const folder of [join(temp, NAMES.archiveDir), temp]) {
      const synced = syncDirectory(folder);
      if (!synced.ok) return synced;
    }
    reached('synced');
    // The target must still be absent.
    const target = statPath(data);
    if (!target.ok || target.value !== undefined) return err('CONCURRENT_CHANGE');
    if (newAnchor) {
      // This run chose the common store before it wrote the anchor. Keep that choice and check the new anchor.
      const common = gitCommonDir(root);
      const anchor = readAnchorId(location);
      if (!common.ok || common.value !== location.commonDir || !anchor.ok || anchor.value !== id) return err('CONCURRENT_CHANGE');
    } else {
      const current = resolveInstallProject(root);
      if (!current.ok || current.value.root !== root || current.value.storeDir !== data) return err('CONCURRENT_CHANGE');
    }
    renameSync(temp, data);
    made = false;
    reached('renamed');
    const flushed = syncDirectory(parent);
    if (!flushed.ok) return flushed;
    reached('parent-synced');
    return ok(undefined);
  } catch {
    return err('IO_ERROR');
  } finally {
    if (made) removeTree(temp);
  }
}

/** An adopted folder from an earlier run can lack a part. Add the missing part under the guards. */
function completeDataFolder(location: ProjectLocation): Result<void> {
  const ignore = join(NAMES.dataDir, NAMES.ignoreFile);
  const path = storePath(location, ignore);
  const guarded = unchanged(guardPath(location, ignore, 'write'));
  if (!guarded.ok) return guarded;
  const current = statPath(path);
  if (!current.ok) return err('CONCURRENT_CHANGE');
  if (current.value === undefined) {
    const written = createPrivate(path, IGNORE_ALL);
    if (!written.ok) return written;
  }
  const archive = join(NAMES.dataDir, NAMES.archiveDir);
  const archivePath = storePath(location, archive);
  const safe = unchanged(guardPath(location, archive, 'write'));
  return safe.ok ? unchanged(makePrivateDir(archivePath)) : safe;
}

/**
 * Step 2 of `init` up to the checked project: the trust anchor and the data folder with `project.json` and
 * `.gitignore`. The caller holds the install lock. Each step checks its target again; a change since the preflight
 * gives `CONCURRENT_CHANGE` and the steps already done stay valid for a retry.
 */
export function createProject(plan: InitPlan, options: CreateOptions = {}): Result<ProjectRef> {
  const reached = options.reached ?? (() => undefined);
  const located = resolveInstallProject(plan.root);
  if (!located.ok) return located;
  const location = located.value;
  if (location.root !== plan.root || location.storeDir !== plan.storeDir) return err('CONCURRENT_CHANGE');
  const adoptable = unchanged(checkInstallStore(location));
  if (!adoptable.ok) return adoptable;
  const folder = statPath(location.storeDir);
  if (!folder.ok) return err('CONCURRENT_CHANGE');
  const adopting = folder.value !== undefined;
  const anchor = readAnchorId(location);
  if (!anchor.ok) return err('CONCURRENT_CHANGE');
  const stored = adopting ? readProjectId(location) : ok(anchor.value ?? undefined);
  if (!stored.ok) return err('CONCURRENT_CHANGE');
  if (adopting && location.commonDir !== null && stored.value !== anchor.value) return err('CONCURRENT_CHANGE');
  // Keep the identity if an earlier install stopped after the anchor write.
  const parsed = parseProjectId(stored.value ?? randomUUID());
  if (!parsed.ok) return parsed;
  const legacy = unchanged(checkLegacyGitStore(location, 'install'));
  if (!legacy.ok) return legacy;
  sweepLeftovers(location, anchor.value, options.keptFolder);
  const newAnchor = anchor.value === null && location.commonDir !== null;
  if (newAnchor) {
    const written = writeAnchor(location, parsed.value);
    if (!written.ok) return written;
    reached('anchor');
  }
  const built = adopting ? completeDataFolder(location)
    : buildDataFolder(location, parsed.value, newAnchor, options, reached);
  if (!built.ok) return built;
  return checkActiveProject(location.root);
}
