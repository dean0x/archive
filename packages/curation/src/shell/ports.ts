import { err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import type { ShellResult } from '../core/errors.js';
import {
  agentSessionCounts, appendFeedback, checkActiveProject, checkClaudeDir, copyGroups, countSkippedStart, currentCursor,
  guardPath, listDeletions, listRecentSessions, listSessions, loadSecretScan, projectFolders, readAnchorSibling,
  readEvents, removeAnchorSibling, removeSkippedStarts, resolveCitation, sessionOrigins, writeAnchorSibling,
} from '@internal/archive';

/** The synchronous secret scan of the archive (contract 7.4), as `loadSecretScan` gives it. */
export type ArchiveSecretScan = Extract<Awaited<ReturnType<typeof loadSecretScan>>, { readonly ok: true }>['value'];

// Forget and retention never lower the published cursor.
// A change to header status keeps capture_seq and does not appear as a new capture.
export type ArchivePort = Readonly<{ scanSecrets: ArchiveSecretScan; checkActiveProject: (root: string) => ReturnType<typeof checkActiveProject> } & Pick<typeof import('@internal/archive'),
  | 'agentSessionCounts'
  | 'appendFeedback'
  | 'checkClaudeDir'
  | 'copyGroups'
  | 'countSkippedStart'
  | 'currentCursor'
  | 'guardPath'
  | 'listDeletions'
  | 'listRecentSessions'
  | 'listSessions'
  | 'projectFolders'
  | 'readAnchorSibling'
  | 'readEvents'
  | 'removeAnchorSibling'
  | 'removeSkippedStarts'
  | 'resolveCitation'
  | 'sessionOrigins'
  | 'writeAnchorSibling'
>>;

// The archive loads its secret scan through an async door, so that the redaction rules stay off the hook path. This
// module is never on the hook path, and every heavy entry loads it by dynamic import, so the load completes before
// any scan. A failed load leaves no scan: each call is then `INTERNAL`, which every caller treats as a hit.
const loadedScan = await loadSecretScan();
const scanSecrets: ArchiveSecretScan = text => (loadedScan.ok ? loadedScan.value(text) : err('INTERNAL'));

export const archive: ArchivePort = {
  agentSessionCounts, appendFeedback, checkActiveProject, checkClaudeDir, copyGroups, countSkippedStart, currentCursor,
  guardPath, listDeletions, listRecentSessions, listSessions, projectFolders, readAnchorSibling, readEvents,
  removeAnchorSibling, removeSkippedStarts, resolveCitation, scanSecrets, sessionOrigins, writeAnchorSibling,
};

/** A staged file is a private copy of text outside the database, such as a skill that is about to be published. */
export interface StageText {
  readonly itemId: string;
  readonly text: string;
}

/** The hook point for staged files. PR 1 has none: the default port reports an empty set. */
export interface StagePort {
  /** Remove every orphan stage file under the path guards. Ok only when no stage file remains. */
  cleanup(p: ProjectRef): ShellResult<void>;
  /** The text of each guarded stage file, with the item that it belongs to. */
  readText(p: ProjectRef): ShellResult<readonly StageText[]>;
}

export const noStages: StagePort = Object.freeze({
  cleanup: () => ok(undefined),
  readText: () => ok([]),
});
