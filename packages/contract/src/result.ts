import { ERROR_MESSAGES } from './errors.js';
import type { ArchiveError, ErrorCode } from './errors.js';

export type Result<T> = { readonly ok: true; readonly value: T } | Failure;
type Failure = { readonly ok: false; readonly error: ArchiveError };

export function ok<T>(value: T): { readonly ok: true; readonly value: T } {
  return { ok: true, value };
}

export function err(code: ErrorCode): Failure {
  // The lookup pairs each code with its fixed message.
  return { ok: false, error: { code, message: ERROR_MESSAGES[code] } as ArchiveError };
}
