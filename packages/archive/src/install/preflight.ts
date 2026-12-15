import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { NAMES, err, ok, parseProjectId } from '@internal/contract';
import type { ProjectId, Result } from '@internal/contract';
import { readPrivate, readUserFile, statPath } from '../fsx.js';
import { gitCommonDir, gitTracked } from '../git.js';
import { PROJECT_PATH, archivePath, checkAdoptable, checkCommonDirFile, readProjectId } from '../guards.js';
import type { ProjectLocation } from '../guards.js';
import { resolveInstallProject } from '../project.js';
import { probeFts5 } from './fts5.js';
import { readSettings } from './settings-file.js';

const ID_BYTES = 64;
const FILE_BYTES = 4 * 1024 * 1024;

/** What the read-only preflight found. `createProject` checks the same facts again at its write step. */
export interface InitPlan {
  readonly root: string;
}

export interface PreflightOptions {
  /** The node binary that runs `init` and the hooks. */
  readonly node?: string;
  /** A test seam for the FTS5 probe, injected only. */
  readonly probe?: (node: string) => Result<void>;
}

/** The id that the git anchor holds, or null when there is no anchor. An anchor that fails its checks gives `UNTRUSTED_FILE`. */
export function readAnchorId(location: ProjectLocation): Result<ProjectId | null> {
  if (location.commonDir === null) return ok(null);
  const guard = checkCommonDirFile(location, NAMES.anchor);
  if (!guard.ok) return guard;
  const bytes = readPrivate(join(location.commonDir, NAMES.anchor), ID_BYTES);
  if (!bytes.ok) return bytes.error.code === 'NOT_FOUND' ? ok(null) : bytes;
  const text = bytes.value.toString('utf8');
  const id = parseProjectId(text.endsWith('\n') ? text.slice(0, -1) : text);
  return id.ok ? id : err('UNTRUSTED_FILE');
}

/** A digest of the files that `init` writes. A run that changes nothing leaves it equal. */
export function installFingerprint(root: string): Result<string> {
  const git = gitCommonDir(root);
  if (!git.ok) return git;
  const commonDir = git.value;
  const hash = createHash('sha256');
  const paths = [
    join(root, NAMES.claudeDir, NAMES.settingsLocal), join(root, PROJECT_PATH),
    join(root, NAMES.dataDir, NAMES.ignoreFile), join(root, archivePath(NAMES.install)),
    ...(commonDir === null ? [] : [join(commonDir, NAMES.anchor)]),
  ];
  for (const path of paths) {
    const file = readUserFile(path, FILE_BYTES);
    hash.update(path).update(file.ok && file.value !== undefined ? file.value.bytes : '-');
  }
  return ok(hash.digest('hex'));
}

function checkAnchor(location: ProjectLocation, data: 'absent' | 'adopt'): Result<void> {
  const anchor = readAnchorId(location);
  if (!anchor.ok) return anchor;
  if (data === 'absent' || anchor.value === null) return ok(undefined);
  const id = readProjectId(location);
  return id.ok && id.value === anchor.value ? ok(undefined) : err('UNTRUSTED_FILE');
}

/**
 * The read-only first step of `init` (contract 9.1). It changes no file. The first failure stops with its code, in
 * this order: ROOT_REFUSED, NOT_A_PROJECT, FTS5_MISSING, SETTINGS_UNTRUSTED, SETTINGS_UNPARSABLE, UNTRUSTED_FILE,
 * TRACKED_FILES.
 */
export function preflightInit(cwd: string, options: PreflightOptions = {}): Result<InitPlan> {
  const node = options.node ?? process.execPath;
  const probe = options.probe ?? probeFts5;
  const located = resolveInstallProject(cwd);
  if (!located.ok) {
    // An untrusted marker comes after the FTS5 code in the order, so the probe still runs.
    if (located.error.code === 'UNTRUSTED_FILE') {
      const fts5 = probe(node);
      if (!fts5.ok) return fts5;
    }
    return located;
  }
  const location = located.value;
  const fts5 = probe(node);
  if (!fts5.ok) return fts5;
  // The read checks the claude folder first, then parses the settings.
  const settings = readSettings(location.root);
  if (!settings.ok) return settings;
  const adoptable = checkAdoptable(location.root);
  if (!adoptable.ok) return adoptable;
  const folder = statPath(join(location.root, NAMES.dataDir));
  if (!folder.ok) return err('UNTRUSTED_FILE');
  const data = folder.value === undefined ? 'absent' : 'adopt';
  const anchor = checkAnchor(location, data);
  if (!anchor.ok) return anchor;
  if (location.commonDir !== null) {
    const tracked = gitTracked(location.root, NAMES.dataDir);
    if (!tracked.ok) return tracked;
    if (tracked.value) return err('TRACKED_FILES');
  }
  return ok({ root: location.root });
}
