import { join } from 'node:path';
import { NAMES, err, ok, parseSessionId } from '@internal/contract';
import type { BackfillFolderProgress, BackfillProgress, ProjectRef, Result, SessionId } from '@internal/contract';
import { listPrivateDir, listSourceDir, statPath } from '../fsx.js';
import { archivePath, guardPath, storePath } from '../guards.js';
import { gitWorktrees } from '../git.js';
import { recheckProject } from '../project.js';
import { encodeFolderName, sourceOwner } from './source-root.js';
import type { RootCache } from './source-root.js';

/** One run takes at most this many files and bytes. The progress keeps the rest for the next run. */
export interface BackfillLimits {
  readonly files: number;
  readonly bytes: number;
}

export const BACKFILL_LIMITS: BackfillLimits = Object.freeze({ files: 25, bytes: 256 * 1024 * 1024 });
const MAX_FOLDER_ENTRIES = 100_000;
const MAX_FOLDERS = 1_000;

export interface FolderOptions {
  /** The `git worktree list` call. A test passes a fake. */
  readonly worktrees?: (root: string) => Result<readonly string[]>;
}

/**
 * The source folders that belong to this project (contract 9.1b), as names under the source root: the folder of the
 * project root, every folder of a checkout that `git worktree list` reports (git projects only), and every sibling
 * folder whose name starts with the encoded root. Backfill and the path computation of the worker share this set.
 */
export function acceptedSourceFolders(p: ProjectRef, root: string, options: FolderOptions = {}): Result<readonly string[]> {
  const location = recheckProject(p);
  if (!location.ok) return location;
  const own = encodeFolderName(p.root);
  const folders = new Set<string>([own]);
  if (location.value.commonDir !== null) {
    const list = (options.worktrees ?? gitWorktrees)(p.root);
    if (!list.ok) return list;
    for (const path of list.value) folders.add(encodeFolderName(path));
  }
  const names = listSourceDir(root, MAX_FOLDER_ENTRIES);
  if (!names.ok) return names;
  for (const name of names.value.toSorted()) {
    if (name.startsWith(own)) folders.add(name);
    if (folders.size > MAX_FOLDERS) return err('INPUT_TOO_LARGE');
  }
  return ok([...folders]);
}

export interface Candidate {
  readonly sessionId: SessionId;
  readonly folder: string;
  readonly path: string;
  readonly mtimeMs: number;
  readonly size: number;
}

export type CaptureVerdict = 'captured' | 'skipped';

export interface BackfillContext {
  readonly managed?: boolean;
  readonly p: ProjectRef;
  readonly root: string;
  readonly folders: readonly string[];
  readonly tombstoned: ReadonlySet<string>;
  readonly cache?: RootCache;
  /** Capture one session. A session that cannot be captured gives `skipped`. A failure of the store gives an error. */
  readonly capture: (candidate: Candidate) => Promise<Result<CaptureVerdict>>;
}

export interface BackfillCounts {
  readonly captured: number;
  /** Links, files of another project, and sessions that failed their checks. */
  readonly skipped: number;
  readonly tombstoned: number;
}

export interface BackfillStep {
  readonly progress: BackfillProgress;
  /** True once every folder of the set has been read to its end. */
  readonly complete: boolean;
  readonly counts: BackfillCounts;
}

interface Listing {
  readonly candidates: readonly Candidate[];
  readonly skipped: number;
}

/** List the transcripts of one source folder or the marks of a managed store. */
function listFolder(context: BackfillContext, folder: string): Result<Listing> {
  const managed = context.managed === true;
  const relative = archivePath(NAMES.marksDir);
  if (managed) {
    const guard = guardPath(context.p, relative, 'read');
    if (!guard.ok) return guard;
  }
  const { root: sourceRoot } = context;
  const folderPath = managed ? storePath(context.p, relative) : join(sourceRoot, folder);
  const names = (managed ? listPrivateDir : listSourceDir)(folderPath, MAX_FOLDER_ENTRIES);
  if (!names.ok) return names;
  const candidates: Candidate[] = [];
  let skipped = 0;
  for (const name of names.value) {
    if (!managed && !name.endsWith(NAMES.jsonlSuffix)) continue;
    const id = parseSessionId(managed ? name : name.slice(0, -NAMES.jsonlSuffix.length));
    if (!id.ok) continue;
    const path = join(folderPath, name);
    const stat = statPath(path);
    if (!stat.ok || stat.value === undefined || !stat.value.isFile()) {
      skipped += 1;
      continue;
    }
    candidates.push({ sessionId: id.value, folder, path, mtimeMs: Number(stat.value.mtimeMs), size: Number(stat.value.size) });
  }
  // Oldest first. Two files with the same mtime come in id order, so the cursor is a total order.
  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.sessionId < b.sessionId ? -1 : Number(a.sessionId > b.sessionId)));
  return ok({ candidates, skipped });
}

function isAfter(candidate: Candidate, after: BackfillFolderProgress['after']): boolean {
  if (after === null) return true;
  return candidate.mtimeMs > after.mtime_ms || (candidate.mtimeMs === after.mtime_ms && candidate.sessionId > after.session_id);
}

/**
 * One bounded run of the backfill scan. It goes through the folders in order, oldest file first, and stops at the file
 * or byte bound. It returns the new progress per folder. The caller stores the progress after the run, so a restart
 * goes on from there. Managed mode takes candidates from the marks folder. Stand-alone mode takes only transcripts of this project.
 */
export async function runBackfill(
  context: BackfillContext, start: BackfillProgress, limits: BackfillLimits = BACKFILL_LIMITS,
): Promise<Result<BackfillStep>> {
  const managed = context.managed === true;
  // Encoded source folders start with a hyphen. This cursor has its own name.
  const folders = managed ? [NAMES.marksDir] : context.folders;
  if (!Number.isSafeInteger(limits.files) || limits.files < 1 || !Number.isSafeInteger(limits.bytes) || limits.bytes < 1) {
    return err('BAD_INPUT');
  }
  const progress: Record<string, BackfillFolderProgress> = { ...start };
  const cache: RootCache = context.cache ?? new Map();
  let files = 0;
  let bytes = 0;
  let captured = 0;
  let skipped = 0;
  let tombstoned = 0;
  const counts = (): BackfillCounts => ({ captured, skipped, tombstoned });

  for (const folder of folders) {
    if (progress[folder]?.complete === true) continue;
    const listing = listFolder(context, folder);
    if (!listing.ok) {
      // A folder that is absent has nothing to scan. A link or a foreign owner is counted and left alone.
      if (listing.error.code === 'NOT_FOUND' || listing.error.code === 'UNTRUSTED_FILE') {
        skipped += listing.error.code === 'UNTRUSTED_FILE' ? 1 : 0;
        progress[folder] = { after: null, complete: true };
        continue;
      }
      return listing;
    }
    skipped += listing.value.skipped;
    let after = progress[folder]?.after ?? null;
    let exhausted = true;
    for (const candidate of listing.value.candidates) {
      if (!isAfter(candidate, after)) continue;
      if (files >= limits.files || (files > 0 && bytes + candidate.size > limits.bytes)) {
        exhausted = false;
        break;
      }
      files += 1;
      if (context.tombstoned.has(candidate.sessionId)) {
        tombstoned += 1;
      } else {
        const owned = managed ? ok('this-project') : sourceOwner(context.p, candidate.path, cache);
        // A skipped file is never read again, so a file with no answer from Git stops the run before it.
        if (!owned.ok && owned.error.code === 'GIT_FAILED') return owned;
        if (!owned.ok || owned.value !== 'this-project') {
          skipped += 1;
        } else {
          bytes += candidate.size;
          const verdict = await context.capture(candidate);
          if (!verdict.ok) return verdict;
          if (verdict.value === 'captured') captured += 1;
          else skipped += 1;
        }
      }
      after = { mtime_ms: candidate.mtimeMs, session_id: candidate.sessionId };
    }
    progress[folder] = { after, complete: exhausted };
    if (!exhausted) return ok({ progress, complete: false, counts: counts() });
  }
  return ok({ progress, complete: folders.every(folder => progress[folder]?.complete === true), counts: counts() });
}
