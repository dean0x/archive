import * as archive from '@internal/archive';
import { NAMES, ok } from '@internal/contract';
import type {
  ArchiveEvent, Doctor, EventKind, FeedbackInput, ForgetParticipant, HookHandler, Install,
  ProjectRef, PurgeParticipant, Result, SessionHeader, Uninstall,
} from '@internal/contract';

type CursorOptions = { afterCursor?: number; limit?: number };

export const archiveApi: {
  resolveProject(cwd: string): Result<ProjectRef>;
  checkActiveProject(root: string): Result<ProjectRef>;
  guardPath(p: ProjectRef, relPath: string, mode: 'read' | 'write'): Result<void>;
  checkClaudeDir(root: string): Result<void>;
  writeAnchorSibling(p: ProjectRef, name: string, bytes: Uint8Array): Result<void>;
  readAnchorSibling(p: ProjectRef, name: string): Result<Uint8Array>;
  removeAnchorSibling(p: ProjectRef, name: string): Result<void>;
  currentCursor(p: ProjectRef): Result<number>;
  listSessions(p: ProjectRef, opts: CursorOptions): Result<{ sessions: SessionHeader[]; cursor: number }>;
  listRecentSessions(p: ProjectRef, opts: { limit?: number }): Result<{ sessions: SessionHeader[]; upperCursor: number }>;
  readEvents(p: ProjectRef, id: string, opts: { afterSeq?: number; limit?: number; kinds?: EventKind[] }):
    Result<{ events: ArchiveEvent[]; lastSeq: number }>;
  resolveCitation(p: ProjectRef, citation: string): Result<ArchiveEvent | { deleted: true }>;
  appendFeedback(p: ProjectRef, input: FeedbackInput): Promise<Result<{ id: string }>>;
  listDeletions(p: ProjectRef, opts: CursorOptions):
    Result<{ deletions: { session_id: string; deleted_at: string; reason: 'forget' | 'retention' }[]; cursor: number }>;
  loadSecretScan(): Promise<Result<(text: string) => Result<{ hits: { ruleId: string; start: number; end: number }[] }>>>;
} = archive;

const handlers: HookHandler[] = [() => ok({ additionalContext: 'fixture' })];
const install: Install = () => ok(undefined);
const uninstall: Uninstall = () => ok(undefined);
const doctor: Doctor = () => ok({ healthy: true });
const forget: ForgetParticipant = {
  prepare: () => ok({ token: 'fixture' }),
  complete: () => ok(undefined),
  match: () => ok({ hits: [], complete: true }),
};
const purge: PurgeParticipant = { purge: () => ok(undefined) };

export const registration = { name: NAMES.curationDir, handlers, install, uninstall, doctor, forget, purge } as const;
