export const ERROR_CODES = Object.freeze([
  'NOT_A_PROJECT', 'ROOT_REFUSED', 'NOT_ACTIVE', 'UNTRUSTED_FILE', 'TRACKED_FILES',
  'NOT_IGNORED', 'SETTINGS_UNTRUSTED', 'SETTINGS_UNPARSABLE', 'FTS5_MISSING', 'NO_ANCHOR',
  'LOCK_BUSY', 'BAD_INPUT', 'UNSUPPORTED_PROJECT_RECORD', 'LIMIT_TOO_LARGE', 'INPUT_TOO_LARGE', 'AMBIGUOUS_PREFIX',
  'NOT_FOUND', 'IO_ERROR', 'CONCURRENT_CHANGE', 'INTERNAL', 'GIT_FAILED', 'UPGRADE_MANAGED', 'SHARED_FOLDER',
] as const);

export type ErrorCode = (typeof ERROR_CODES)[number];

export const ERROR_MESSAGES = Object.freeze({
  NOT_A_PROJECT: 'This folder does not identify a supported project.',
  ROOT_REFUSED: 'This folder cannot be a project root.',
  NOT_ACTIVE: 'The project is not active.',
  UNTRUSTED_FILE: 'A project file or folder did not pass its checks.',
  TRACKED_FILES: 'Git tracks files in the data folder.',
  NOT_IGNORED: 'Git does not ignore the data folder.',
  SETTINGS_UNTRUSTED: 'The local settings did not pass their checks.',
  SETTINGS_UNPARSABLE: 'The local settings are not a valid JSON object.',
  FTS5_MISSING: 'SQLite FTS5 is not available.',
  NO_ANCHOR: 'The project has no Git anchor.',
  LOCK_BUSY: 'The project lock is busy. Try again.',
  BAD_INPUT: 'The input is not valid.',
  UNSUPPORTED_PROJECT_RECORD: 'The archive project record has an unsupported form.',
  LIMIT_TOO_LARGE: 'The requested limit is too large.',
  INPUT_TOO_LARGE: 'The input is too large.',
  AMBIGUOUS_PREFIX: 'The prefix matches more than one session.',
  NOT_FOUND: 'The requested record does not exist.',
  IO_ERROR: 'The operation could not read or write its data.',
  CONCURRENT_CHANGE: 'The project changed during the operation. Try again.',
  INTERNAL: 'The operation could not finish.',
  GIT_FAILED: 'Git is not installed, did not run or did not answer in time. Check that Git works in this folder, then try again.',
  UPGRADE_MANAGED: 'This archive belongs to DevFlow. Run this command as devflow archive …, or run archive init --stand-alone to end managed mode.',
  SHARED_FOLDER: 'Other accounts of this computer can change this folder or a folder above it, so the archive does not run here.',
} as const satisfies Record<ErrorCode, string>);

export type ArchiveError = {
  [Code in ErrorCode]: { readonly code: Code; readonly message: (typeof ERROR_MESSAGES)[Code] } &
    (Code extends 'UNSUPPORTED_PROJECT_RECORD' ? { readonly schema?: number } : object);
}[ErrorCode];
