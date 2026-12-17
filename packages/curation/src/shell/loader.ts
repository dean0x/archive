import { err, ok } from '@internal/contract';
import type { HookPayload, ProjectRef, Result } from '@internal/contract';
import { INDEX_FILE, INDEX_MAX_BYTES, parseIndexFile } from '../core/hook-files.js';
import { readGuarded } from './guarded-file.js';
import type { FileGuard } from './guarded-file.js';

// The loader of the hook path (amendment R-3). It reads one guarded file and never opens the store: the worker and
// each user command that changes items write that file after their commit, and every command that makes it stale
// removes it before it reports success. This module loads no SQLite and no worker thread.

/** The session starts that inject the index. A resumed session already holds the text from its own start. */
export const LOAD_SOURCES: readonly string[] = Object.freeze(['startup', 'clear', 'compact']);

/**
 * True when the payload of a session start names a source that loads the index. The payload type has no `source`
 * field, so the value is read only when it is an own property with a string value. An absent or foreign value
 * loads nothing.
 */
export function isLoadSource(payload: HookPayload): boolean {
  const source: unknown = Object.hasOwn(payload, 'source') ? (payload as { readonly source?: unknown }).source : undefined;
  return typeof source === 'string' && LOAD_SOURCES.includes(source);
}

/**
 * The framed index text of the project, or undefined when no index file exists. The caller has passed the project
 * trust checks. The path passes the archive guard, the file is a private regular file read with a byte cap before
 * any parse, and the parse is strict. The file must name this project. The hook cannot read the generation of the
 * store, so a stale file is kept out by the writers that remove it, and a file with an unusable generation is refused.
 * A refusal is a code and never text of the file.
 */
export function loadIndexText(p: ProjectRef, guard: FileGuard): Result<string | undefined> {
  const read = readGuarded(p, INDEX_FILE, INDEX_MAX_BYTES, guard);
  if (!read.ok) return read;
  if (read.value === undefined) return ok(undefined);
  const parsed = parseIndexFile(read.value.bytes);
  if (!parsed.ok) return parsed;
  return parsed.value.project === p.projectId ? ok(parsed.value.text) : err('UNTRUSTED_FILE');
}
