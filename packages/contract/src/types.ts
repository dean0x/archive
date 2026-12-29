import type { AgentId, Checkout, ProjectId, SessionId } from './ids.js';

// Only archive project checks confer this type. A parsed project file does not.
declare const checkedProject: unique symbol;
export interface ProjectRef {
  readonly root: string;
  readonly storeDir: string;
  readonly projectId: ProjectId;
  readonly [checkedProject]: true;
}

export interface ProjectFile {
  readonly schema: 1;
  readonly project_id: ProjectId;
  readonly created_at: string;
  readonly remote: string | null;
  readonly managed?: true;
  readonly consent_file?: string;
}

export interface SessionHeader {
  readonly v: 1;
  readonly type: 'session';
  readonly session_id: SessionId;
  readonly project_id: ProjectId;
  readonly cwd_rel: string;
  readonly git_branch: string | null;
  readonly head_start: string | null;
  readonly head_end: string | null;
  readonly started_at: string;
  readonly ended_at: string | null;
  readonly last_event_at: string;
  readonly title: string;
  readonly event_count: number;
  readonly capture_seq: number;
  readonly cc_version: string | null;
  readonly redaction: { readonly rules: string; readonly version: number };
  readonly redaction_floor: number;
  readonly status: 'open' | 'ended';
  readonly forked_from: SessionId | null;
}

export const EVENT_KINDS = Object.freeze(['user', 'assistant', 'tool_use', 'tool_result', 'summary', 'system'] as const);
export type EventKind = (typeof EVENT_KINDS)[number];

export interface ArchiveEvent {
  readonly seq: number;
  readonly ts: string;
  readonly kind: EventKind;
  readonly agent: 'main' | `sub:${AgentId}`;
  readonly tool: string | null;
  readonly tool_use_id: string | null;
  readonly head: string | null;
  readonly text: string;
  readonly truncated: boolean;
  readonly redactions: number;
  readonly source_uid: string;
}

export interface Tombstone {
  readonly n: number;
  readonly session_id: SessionId;
  readonly deleted_at: string;
  readonly reason: 'forget' | 'retention';
}

export const FEEDBACK_KINDS = Object.freeze(['item_loaded', 'item_applied', 'item_contradicted'] as const);
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

export interface FeedbackInput {
  readonly kind: FeedbackKind;
  readonly item_id: string;
  readonly session_id: string | null;
  readonly citation: string | null;
  readonly note: string;
}

export interface FeedbackEvent extends FeedbackInput {
  readonly id: string;
  readonly ts: string;
}

export interface BackfillFolderProgress {
  readonly after: { readonly mtime_ms: number; readonly session_id: SessionId } | null;
  readonly complete: boolean;
}

export type BackfillProgress = Readonly<Record<string, BackfillFolderProgress>>;

export interface OverflowProgress {
  readonly after_session_id: SessionId | null;
  readonly catchup_complete: boolean;
  readonly backfill: BackfillProgress;
}

export interface ArchiveState {
  readonly published: number;
  readonly index_gen: number;
  readonly gen_record: number;
  readonly gen_feedback: number;
  readonly strings_redaction_floor: number;
  readonly hmac_key: string;
  readonly last_expiry_at: string | null;
  readonly backfill: BackfillProgress;
  readonly overflow: OverflowProgress | null;
}

export interface SourceFileOffset {
  readonly offset: number;
  readonly size: number;
  readonly mtime_ms: number;
  // Not null while a rescan of the source is not at its end. The next batch then skips every stored event.
  readonly fingerprint: string | null;
  readonly head_fingerprint: string;
  readonly tail_fingerprint: string;
  readonly last_seq: number;
  // Each entry names a tool use with no result yet, or, after `task:`, a background task. A true entry needs rule 7 on
  // its result or on its later output.
  readonly open_tool_pairs: Readonly<Record<string, boolean>>;
}

export interface SourceOffsets {
  readonly files: Readonly<Record<string, SourceFileOffset>>;
  // Entries that give no event, and tool results whose tool use is not known.
  readonly unknown_entries: number;
  readonly oversize_entries: number;
}

export interface ArchiveConfig {
  readonly retention_days?: number;
}

export const HOOK_EVENTS = Object.freeze([
  'SessionStart', 'Stop', 'StopFailure', 'SubagentStop', 'PostCompact', 'SessionEnd',
] as const);
export type HookEvent = (typeof HOOK_EVENTS)[number];

/** The values of the `source` of a `SessionStart` payload. */
export const HOOK_SOURCES = Object.freeze(['startup', 'resume', 'clear', 'compact'] as const);
export type HookSource = (typeof HOOK_SOURCES)[number];

/** A hook entry that `init` wrote: its event and its exact command string. */
export interface InstallHook {
  readonly event: HookEvent;
  readonly command: string;
}

/** The most hook entries that the install record holds. */
export const INSTALL_HOOKS_MAX = 96;

// In an older record, a missing memory key means the old value was absent.
// `hooks` lists the entries that `init` wrote, so that `uninstall` removes exactly those.
export interface InstallState {
  readonly nativeMemoryUntouched?: true;
  readonly autoMemoryEnabled?: unknown;
  readonly autoDreamEnabled?: unknown;
  readonly hooks?: readonly InstallHook[];
}

export interface QueueItem {
  readonly v: 1;
  readonly event: HookEvent;
  readonly session_id: SessionId;
  readonly agent_id: AgentId | null;
  readonly checkout: Checkout;
  readonly at: string;
}

export interface WorkerPid {
  readonly pid: number;
  readonly started_at: string;
}

export interface HookPayload {
  readonly hook_event_name: HookEvent;
  readonly session_id: SessionId;
  readonly agent_id: AgentId | null;
  readonly cwd?: string;
  readonly transcript_path?: string;
  /** Present only on a `SessionStart` payload that names one of the four sources. */
  readonly source?: HookSource;
}

export interface CursorOptions {
  readonly afterCursor: number;
  readonly limit: number;
}

export interface RecentSessionOptions {
  readonly limit: number;
}

export interface ReadEventsOptions {
  readonly afterSeq: number;
  readonly limit: number;
  readonly kinds?: readonly EventKind[];
}

export interface SearchParams {
  readonly query: string;
  readonly limit: number;
  readonly since?: string;
  readonly until?: string;
  readonly kinds?: readonly EventKind[];
}

export interface ShowParams {
  readonly citation: string;
  readonly context?: number;
}
