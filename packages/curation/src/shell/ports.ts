import type {
  ArchiveEvent, CursorOptions, FeedbackInput, ProjectRef, ReadEventsOptions, RecentSessionOptions,
  Result, SessionHeader, Tombstone,
} from '@internal/contract';

// Bind the archive public exports by direct import when they land.
// This module implements no guard, archive, adapter or registry.
// Forget and retention never lower the monotonic `published` cursor.
// Status-only header changes keep their `capture_seq` and do not appear in `listSessions` as new captures.
export interface ArchivePort {
  checkActiveProject(root: string): Result<ProjectRef>;
  checkClaudeDir(root: string): Result<void>;
  guardPath(p: ProjectRef, relPath: string, mode: 'read' | 'write'): Result<void>;
  listSessions(p: ProjectRef, opts: CursorOptions): Result<{
    readonly sessions: readonly SessionHeader[];
    readonly cursor: number;
  }>;
  listRecentSessions(p: ProjectRef, opts: RecentSessionOptions): Result<{
    readonly sessions: readonly SessionHeader[];
    readonly upperCursor: number;
  }>;
  readEvents(p: ProjectRef, sessionId: string, opts: ReadEventsOptions): Result<{
    readonly events: readonly ArchiveEvent[];
    readonly lastSeq: number;
  }>;
  listDeletions(p: ProjectRef, opts: CursorOptions): Result<{
    readonly deletions: readonly Tombstone[];
    readonly cursor: number;
  }>;
  resolveCitation(p: ProjectRef, citation: string): Result<ArchiveEvent | { readonly deleted: true }>;
  appendFeedback(p: ProjectRef, e: FeedbackInput): Promise<Result<{ readonly id: string }>>;
  scanSecrets(text: string): Result<{
    readonly hits: readonly { readonly ruleId: string; readonly start: number; readonly end: number }[];
  }>;
  writeAnchorSibling(p: ProjectRef, name: string, bytes: Uint8Array): Result<void>;
  readAnchorSibling(p: ProjectRef, name: string): Result<Uint8Array>;
  removeAnchorSibling(p: ProjectRef, name: string): Result<void>;
}
