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
