import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok, parseProjectId } from '@internal/contract';
import type { ProjectId, ProjectRef, Result } from '@internal/contract';
import { atomicWrite, createPrivate, listSourceDir, makePrivateDir, statPath, syncDirectory } from '../fsx.js';
import { gitOriginUrl, gitTracked } from '../git.js';
import { checkAdoptable, checkCommonDirFile, guardPath, readProjectId } from '../guards.js';
import type { ProjectLocation } from '../guards.js';
import { checkActiveProject, resolveInstallProject } from '../project.js';
import { redactText } from '../redact/engine.js';
import { readAnchorId } from './preflight.js';
import type { InitPlan } from './preflight.js';
import { removeTree } from './tree.js';

const IGNORE_ALL = '*\n';
const REMOTE_CAP = 2048;
const MAX_ROOT_ENTRIES = 100_000;
// The folders that `init` builds carry this tail. Nothing else under the temp prefix is ours.
const TEMP_TAIL = /^[0-9a-f]{12}$/;
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/** The steps of the data folder, in order. A test seam reports each one after it is done. */
export type CreatePoint = 'anchor' | 'made' | 'project' | 'ignore' | 'archive-dir' | 'synced' | 'renamed' | 'parent-synced';

export interface CreateOptions {
  /** A test seam, injected only. */
  readonly reached?: (point: CreatePoint) => void;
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

function projectFile(id: ProjectId, remote: string | null): string {
  return `${JSON.stringify({ schema: 1, project_id: id, created_at: new Date().toISOString(), remote })}\n`;
}

/** Remove the folders that a crashed `init` left behind. Only a private folder of this tool with our name shape goes. */
function sweepLeftovers(root: string): void {
  const names = listSourceDir(root, MAX_ROOT_ENTRIES);
  if (!names.ok) return;
  for (const name of names.value) {
    if (name.startsWith(NAMES.dataTempPrefix) && TEMP_TAIL.test(name.slice(NAMES.dataTempPrefix.length))) {
      // A folder that fails its checks stays. The next `init` tries again and never blocks on it.
      removeTree(join(root, name));
    }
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

function notTracked(location: ProjectLocation): Result<void> {
  if (location.commonDir === null) return ok(undefined);
  const tracked = gitTracked(location.root, NAMES.dataDir);
  return tracked.ok && !tracked.value ? ok(undefined) : err('CONCURRENT_CHANGE');
}

/**
 * Build the whole data folder under a temp name, flush it, and rename it to `.archive`. A crash at any point leaves
 * no `.archive` that lacks a valid `project.json`: the folder appears complete or not at all. A leftover temp folder
 * is removed by the next run.
 */
function buildDataFolder(
  location: ProjectLocation, id: ProjectId, reached: (point: CreatePoint) => void,
): Result<void> {
  const { root } = location;
  const data = join(root, NAMES.dataDir);
  const temp = join(root, `${NAMES.dataTempPrefix}${randomBytes(6).toString('hex')}`);
  let made = false;
  try {
    mkdirSync(temp, 0o700);
    made = true;
    reached('made');
    for (const [name, bytes, point] of [
      [NAMES.project, projectFile(id, projectRemote(root, location.commonDir !== null)), 'project'],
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
    // The target must still be absent, and Git must still track nothing there.
    const target = statPath(data);
    if (!target.ok || target.value !== undefined) return err('CONCURRENT_CHANGE');
    const tracked = notTracked(location);
    if (!tracked.ok) return tracked;
    renameSync(temp, data);
    made = false;
    reached('renamed');
    const parent = syncDirectory(root);
    if (!parent.ok) return parent;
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
  const { root } = location;
  const ignore = join(NAMES.dataDir, NAMES.ignoreFile);
  const guarded = unchanged(guardPath({ root }, ignore, 'write'));
  if (!guarded.ok) return guarded;
  const current = statPath(join(root, ignore));
  if (!current.ok) return err('CONCURRENT_CHANGE');
  if (current.value === undefined) {
    const written = createPrivate(join(root, ignore), IGNORE_ALL);
    if (!written.ok) return written;
  }
  return unchanged(makePrivateDir(join(root, NAMES.dataDir, NAMES.archiveDir)));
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
  if (location.root !== plan.root) return err('CONCURRENT_CHANGE');
  sweepLeftovers(location.root);
  const folder = statPath(join(location.root, NAMES.dataDir));
  if (!folder.ok) return err('CONCURRENT_CHANGE');
  const adopting = folder.value !== undefined;
  if (adopting) {
    const adoptable = unchanged(checkAdoptable(location.root));
    if (!adoptable.ok) return adoptable;
  }
  const anchor = readAnchorId(location);
  if (!anchor.ok) return err('CONCURRENT_CHANGE');
  const stored = adopting ? readProjectId(location) : ok(anchor.value ?? undefined);
  if (!stored.ok) return err('CONCURRENT_CHANGE');
  if (adopting && anchor.value !== null && stored.value !== anchor.value) return err('CONCURRENT_CHANGE');
  // A new project keeps the id of an anchor that an earlier, interrupted run wrote.
  const parsed = parseProjectId(stored.value ?? randomUUID());
  if (!parsed.ok) return parsed;
  const tracked = notTracked(location);
  if (!tracked.ok) return tracked;
  if (anchor.value === null) {
    const written = writeAnchor(location, parsed.value);
    if (!written.ok) return written;
    reached('anchor');
  }
  const built = adopting ? completeDataFolder(location) : buildDataFolder(location, parsed.value, reached);
  if (!built.ok) return built;
  return checkActiveProject(location.root);
}
