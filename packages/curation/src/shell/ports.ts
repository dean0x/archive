import { ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import type { ShellResult } from '../core/errors.js';
import {
  appendFeedback, checkActiveProject, checkClaudeDir, currentCursor, guardPath, listDeletions,
  listRecentSessions, listSessions, readAnchorSibling, readEvents, removeAnchorSibling,
  resolveCitation, scanSecrets, writeAnchorSibling,
} from '@internal/archive';

// Forget and retention never lower the published cursor.
// A change to header status keeps capture_seq and does not appear as a new capture.
export type ArchivePort = Readonly<Pick<typeof import('@internal/archive'),
  | 'appendFeedback'
  | 'checkActiveProject'
  | 'checkClaudeDir'
  | 'currentCursor'
  | 'guardPath'
  | 'listDeletions'
  | 'listRecentSessions'
  | 'listSessions'
  | 'readAnchorSibling'
  | 'readEvents'
  | 'removeAnchorSibling'
  | 'resolveCitation'
  | 'scanSecrets'
  | 'writeAnchorSibling'
>>;

export const archive: ArchivePort = {
  appendFeedback, checkActiveProject, checkClaudeDir, currentCursor, guardPath, listDeletions,
  listRecentSessions, listSessions, readAnchorSibling, readEvents, removeAnchorSibling,
  resolveCitation, scanSecrets, writeAnchorSibling,
};

/**
 * The archive reads of the hook path: the published cursor, the path guard and the anchor sibling. They are the same
 * functions as in `archive`, bound again here so that the light entry names no more of the archive than the hook uses.
 */
export const hookArchive: Pick<ArchivePort, 'currentCursor' | 'guardPath' | 'readAnchorSibling'> = Object.freeze({
  currentCursor, guardPath, readAnchorSibling,
});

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
