import { err } from '@internal/contract';
import type { ErrorCode, Result } from '@internal/contract';
import { refusal } from './refusal.js';
import type { Check, RefusalField, Refusals } from './refusal.js';

export const CURATION_ERROR_CODES = Object.freeze([
  'CURATION_TEXT', 'CURATION_SCHEMA', 'CURATION_LIMIT', 'CURATION_CANDIDATE_FULL', 'CURATION_EVIDENCE',
  'CURATION_TRANSITION', 'CURATION_PINNED', 'CURATION_STORE_FOREIGN', 'CURATION_STORE_EXISTS',
  'CURATION_STORE_JOURNAL', 'CURATION_PURGE_PENDING', 'CURATION_STALE', 'CURATION_CURSOR',
  'CURATION_OUTBOX_FULL', 'CURATION_CLAIM_HELD', 'CURATION_SLOT_LIMIT', 'CURATION_PURGE_INCOMPLETE',
  'CURATION_SIGNED_OUT', 'CURATION_USAGE_LIMIT', 'CURATION_REFUSED', 'CURATION_MAX_TURNS',
  'CURATION_TIMEOUT', 'CURATION_VERSION', 'CURATION_DAILY_LIMIT', 'CURATION_DAILY_UNAVAILABLE',
] as const);

export type CurationErrorCode = (typeof CURATION_ERROR_CODES)[number];

const MESSAGES = {
  CURATION_TEXT: 'The text does not pass its checks.',
  CURATION_SCHEMA: 'The input does not match the curation schema.',
  CURATION_LIMIT: 'The input or operation exceeds a curation limit.',
  CURATION_CANDIDATE_FULL: 'There is no place for a new candidate.',
  CURATION_EVIDENCE: 'The evidence does not meet the requirements.',
  CURATION_TRANSITION: 'The item state does not permit this operation.',
  CURATION_PINNED: 'The item is pinned.',
  CURATION_STORE_FOREIGN: 'The curation store is not a store of this project and version.',
  CURATION_STORE_EXISTS: 'A curation store file already exists.',
  CURATION_STORE_JOURNAL: 'The curation store has a rollback journal that needs recovery.',
  CURATION_PURGE_PENDING: 'A purge is pending for this store.',
  CURATION_STALE: 'The store changed after the work began.',
  CURATION_CURSOR: 'A cursor cannot move back.',
  CURATION_OUTBOX_FULL: 'The feedback outbox is full.',
  CURATION_CLAIM_HELD: 'Another worker holds a live claim.',
  CURATION_SLOT_LIMIT: 'The model run limit is reached.',
  CURATION_PURGE_INCOMPLETE: 'The purge removed the data, but its cleanup is not finished.',
  CURATION_SIGNED_OUT: 'The model command is not signed in.',
  CURATION_USAGE_LIMIT: 'The model usage limit is reached.',
  CURATION_REFUSED: 'The model refused the input.',
  CURATION_MAX_TURNS: 'The model did not answer within its turn limit.',
  CURATION_TIMEOUT: 'The model run took too long.',
  CURATION_VERSION: 'The model command or its version is not supported.',
  CURATION_DAILY_LIMIT: 'The curator daily limit is reached.',
  CURATION_DAILY_UNAVAILABLE: 'The curator cannot read today’s usage.',
} as const satisfies Record<CurationErrorCode, string>;

type CurationFailure = {
  readonly ok: false;
  readonly error: {
    readonly code: CurationErrorCode;
    readonly message: string;
    /** Set when a check of the curator answer refused it. It holds fixed names only. */
    readonly refusals?: Refusals;
  };
};

export type CurationResult<T> = Extract<Result<T>, { readonly ok: true }> | CurationFailure;

/** A shell operation can fail with an archive code or a curation code. */
export type ShellResult<T> = Result<T> | CurationResult<T>;

export function curationErr(code: CurationErrorCode, refusals?: Refusals): CurationFailure {
  return { ok: false, error: { code, message: MESSAGES[code], ...(refusals === undefined ? {} : { refusals }) } };
}

/** The names of the checks that refused, when the failure has them. */
export const refusalsIn = (result: ShellResult<unknown>): Refusals | undefined =>
  !result.ok && 'refusals' in result.error ? result.error.refusals : undefined;

/** A failure of one named check. */
export function refused(code: CurationErrorCode, check: Check, field?: RefusalField): CurationFailure {
  return curationErr(code, { leftOut: 0, reasons: [refusal(check, field)] });
}

// A participant crosses the contract, which names archive codes only. Each curation code maps to the
// archive code that tells the caller what to do: retry (LOCK_BUSY, CONCURRENT_CHANGE), refuse, or report.
const CONTRACT_CODES = {
  CURATION_TEXT: 'BAD_INPUT',
  CURATION_SCHEMA: 'INTERNAL',
  CURATION_LIMIT: 'LIMIT_TOO_LARGE',
  CURATION_CANDIDATE_FULL: 'LIMIT_TOO_LARGE',
  CURATION_EVIDENCE: 'BAD_INPUT',
  CURATION_TRANSITION: 'BAD_INPUT',
  CURATION_PINNED: 'BAD_INPUT',
  CURATION_STORE_FOREIGN: 'UNTRUSTED_FILE',
  CURATION_STORE_EXISTS: 'CONCURRENT_CHANGE',
  CURATION_STORE_JOURNAL: 'IO_ERROR',
  CURATION_PURGE_PENDING: 'CONCURRENT_CHANGE',
  CURATION_STALE: 'CONCURRENT_CHANGE',
  CURATION_CURSOR: 'INTERNAL',
  CURATION_OUTBOX_FULL: 'LIMIT_TOO_LARGE',
  CURATION_CLAIM_HELD: 'LOCK_BUSY',
  CURATION_SLOT_LIMIT: 'LIMIT_TOO_LARGE',
  CURATION_PURGE_INCOMPLETE: 'IO_ERROR',
  CURATION_SIGNED_OUT: 'IO_ERROR',
  CURATION_USAGE_LIMIT: 'LIMIT_TOO_LARGE',
  CURATION_REFUSED: 'BAD_INPUT',
  CURATION_MAX_TURNS: 'IO_ERROR',
  CURATION_TIMEOUT: 'IO_ERROR',
  CURATION_VERSION: 'BAD_INPUT',
  CURATION_DAILY_LIMIT: 'LIMIT_TOO_LARGE',
  CURATION_DAILY_UNAVAILABLE: 'IO_ERROR',
} as const satisfies Record<CurationErrorCode, ErrorCode>;

function isCurationCode(code: ErrorCode | CurationErrorCode): code is CurationErrorCode {
  return Object.hasOwn(CONTRACT_CODES, code);
}

/** Replace a curation failure with the archive code that the contract allows. A success stays as it is. */
export function toContractResult<T>(result: ShellResult<T>): Result<T> {
  if (result.ok) return result;
  const { code } = result.error;
  return err(isCurationCode(code) ? CONTRACT_CODES[code] : code);
}
