import { countSkippedStart, currentCursor, guardPath, readAnchorSibling } from '@internal/archive';
import type { HookArchive } from './hooks.js';

/**
 * The archive calls that the hook path makes. This file names only these four, and `ports.ts` stays off the hook path,
 * because `ports.ts` binds the whole archive, and the bundle would then load the store and the redaction thread.
 */
export const hookArchive: HookArchive = Object.freeze({ countSkippedStart, currentCursor, guardPath, readAnchorSibling });
