import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { readUserFile, statPath } from '../fsx.js';
import { PROJECT_PATH, archivePath, checkAdoptable, guardPath, readAnchorId, readProjectId, storePath } from '../guards.js';
import type { ProjectLocation } from '../guards.js';
import { checkLegacyGitStore, resolveInstallProject } from '../project.js';
import { checkAccess, checkFoldersAbove, wrongInside } from '../access.js';
import { system } from '../system.js';
import { ensureSettingsIgnored } from './exclude.js';
import { probeFts5 } from './fts5.js';
import { readSettings } from './settings-file.js';

const FILE_BYTES = 4 * 1024 * 1024;

/** The root and store that passed preflight. */
export interface InitPlan {
  readonly root: string;
  readonly storeDir: string;
  readonly commonDir: string | null;
}

export interface PreflightOptions {
  readonly deferSettingsIgnore?: boolean;
  /** The node binary that runs `init` and the hooks. */
  readonly node?: string;
  /** A test seam for the FTS5 probe, injected only. */
  readonly probe?: (node: string) => Result<void>;
}

/** A digest of the files that `init` writes. A run that changes nothing leaves it equal. */
export function installFingerprint(root: string): Result<string> {
  const location = resolveInstallProject(root);
  if (!location.ok) return location;
  const { commonDir } = location.value;
  const hash = createHash('sha256');
  const paths = [join(root, NAMES.claudeDir, NAMES.settingsLocal)];
  for (const rel of [PROJECT_PATH, join(NAMES.dataDir, NAMES.ignoreFile), archivePath(NAMES.install)]) {
    const path = storePath(location.value, rel);
    const safe = guardPath(location.value, rel, 'read');
    if (!safe.ok) return err('CONCURRENT_CHANGE');
    paths.push(path);
  }
  if (commonDir !== null) paths.push(join(commonDir, NAMES.anchor));
  for (const path of paths) {
    const file = readUserFile(path, FILE_BYTES);
    hash.update(path).update(file.ok && file.value !== undefined ? file.value.bytes : '-');
  }
  return ok(hash.digest('hex'));
}

/** Check the selected store before the install writes any file. */
export function checkInstallStore(location: ProjectLocation): Result<void> {
  const adoptable = checkAdoptable(location);
  if (!adoptable.ok) return adoptable;
  const anchor = readAnchorId(location);
  if (!anchor.ok) return anchor;
  if (location.commonDir !== null) {
    const folder = statPath(location.storeDir);
    if (!folder.ok) return folder;
    if (folder.value !== undefined) {
      const id = readProjectId(location);
      if (!id.ok || id.value !== anchor.value) return err('UNTRUSTED_FILE');
    }
  }
  return checkLegacyGitStore(location, 'install');
}

/** An existing store is adopted only if each name in it has the list of the store. */
function checkTree(store: string): Result<void> {
  const folder = statPath(store);
  if (!folder.ok || folder.value === undefined || !system.hasAccessList) return folder.ok ? ok(undefined) : folder;
  const top = checkAccess(store);
  if (!top.ok) return top;
  try {
    return wrongInside(store).length === 0 ? ok(undefined) : err('UNTRUSTED_FILE');
  } catch {
    return err('UNTRUSTED_FILE');
  }
}

/**
 * The preflight of `init` (contract 9.1). Check the store before Git excludes the local settings. Fail in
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
      const settings = readSettings(cwd);
      if (!settings.ok) return settings;
    }
    return located;
  }
  const location = located.value;
  const above = checkFoldersAbove(location.storeDir, true);
  if (!above.ok) return above;
  const fts5 = probe(node);
  if (!fts5.ok) return fts5;
  const settings = readSettings(location.root);
  if (!settings.ok) return settings;
  const store = checkInstallStore(location);
  if (!store.ok) return store;
  const tree = checkTree(location.storeDir);
  if (!tree.ok) return tree;
  if (options.deferSettingsIgnore === true) return ok(location);
  const ignored = ensureSettingsIgnored(location);
  return ignored.ok ? ok(location) : ignored;
}
