import type { Result } from './result.js';
import type { HookEvent, HookPayload, ProjectRef } from './types.js';

// A handler that waits on the disk answers with a Promise, so the budget timer of the hook can end it.
export type HookHandler = (
  event: HookEvent,
  payload: HookPayload,
  p: ProjectRef,
  timeBudgetMs: number,
  policy?: 'read-only',
) => Result<{ additionalContext?: string }> | Promise<Result<{ additionalContext?: string }>>;

export type Install = (p: ProjectRef, env?: Readonly<Record<string, string | undefined>>) => Result<void>;
export type Uninstall = (p: ProjectRef) => Result<void>;
// A doctor may probe the lock, so it may load its code at the first call and answer with a Promise.
export type Doctor<Report = unknown> = (p: ProjectRef) => Result<Report> | Promise<Result<Report>>;

export interface ForgetParticipant {
  prepare(p: ProjectRef, sessionIds: readonly string[]): Result<{ token: string }>;
  complete(p: ProjectRef, token: string, outcome: { ok: boolean }): Result<void>;
  match(p: ProjectRef, regex: RegExp, deadlineMs: number): Result<{ hits: { itemId: string }[]; complete: boolean }>;
}

export interface PurgeParticipant {
  purge(p: ProjectRef): Result<void>;
}
