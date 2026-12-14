import type { Result } from '@internal/contract';

export const CURATION_ERROR_CODES = Object.freeze([
  'CURATION_TEXT', 'CURATION_SCHEMA', 'CURATION_LIMIT', 'CURATION_EVIDENCE',
  'CURATION_TRANSITION', 'CURATION_PINNED',
] as const);

export type CurationErrorCode = (typeof CURATION_ERROR_CODES)[number];

const MESSAGES = {
  CURATION_TEXT: 'The text does not pass its checks.',
  CURATION_SCHEMA: 'The input does not match the curation schema.',
  CURATION_LIMIT: 'The input or operation exceeds a curation limit.',
  CURATION_EVIDENCE: 'The evidence does not meet the requirements.',
  CURATION_TRANSITION: 'The item state does not permit this operation.',
  CURATION_PINNED: 'The item is pinned.',
} as const satisfies Record<CurationErrorCode, string>;

type CurationFailure = {
  readonly ok: false;
  readonly error: { readonly code: CurationErrorCode; readonly message: string };
};

export type CurationResult<T> = Extract<Result<T>, { readonly ok: true }> | CurationFailure;

export function curationErr(code: CurationErrorCode): CurationFailure {
  return { ok: false, error: { code, message: MESSAGES[code] } };
}
