import { resolveInstallCommand } from '@internal/archive';
import { err, ok } from '@internal/contract';
import type { HookPayload, HookSource, ProjectRef, Result } from '@internal/contract';
import { INDEX_FILE, INDEX_MAX_BYTES, INDEX_VERSION, parseIndexFile, parseIndexText } from '../core/hook-files.js';
import type { IndexFile } from '../core/hook-files.js';
import { renderLoadedContext } from '../core/render.js';
import { readGuarded } from './guarded-file.js';
import type { FileGuard } from './guarded-file.js';
import { legacyLedgerExists } from './legacy-ledger.js';

// The loader of the hook path (amendment R-3). It reads one guarded file and never opens the store: the worker and
// each user command that changes items write that file after their commit, and every command that makes it stale
// removes it before it reports success. This module loads no SQLite and no worker thread.

/** The session starts that inject the index. A resumed session already holds the text from its own start. */
export const LOAD_SOURCES: readonly HookSource[] = Object.freeze(['startup', 'clear', 'compact']);

/**
 * True when the payload of a session start names a source that loads the index. The parser of the contract keeps
 * `source` only on a session start, and only for one of its four values. An absent source loads nothing.
 */
export function isLoadSource(payload: HookPayload): boolean {
  const { source } = payload;
  return source !== undefined && LOAD_SOURCES.includes(source);
}

/**
 * The framed index text of the project, or undefined when no index file exists. The caller has passed the project
 * trust checks. The path passes the archive guard, the file is a private regular file read with a byte cap before
 * any parse, and the parse is strict. The file must name this project. The hook cannot read the generation of the
 * store, so a stale file is kept out by the writers that remove it, and a file with an unusable generation is refused.
 * A refusal is a code and never text of the file.
 */
function loadIndex<T extends { readonly project: ProjectRef['projectId'] }>(
  p: ProjectRef, guard: FileGuard, parse: (bytes: Uint8Array) => Result<T>,
): Result<T | undefined> {
  const read = readGuarded(p, INDEX_FILE, INDEX_MAX_BYTES, guard);
  if (!read.ok) return read;
  if (read.value === undefined) return ok(undefined);
  const parsed = parse(read.value.bytes);
  if (!parsed.ok) return parsed;
  return parsed.value.project === p.projectId ? parsed : err('UNTRUSTED_FILE');
}

export function loadIndexFile(p: ProjectRef, guard: FileGuard): Result<IndexFile | undefined> {
  return loadIndex(p, guard, parseIndexFile);
}

export function loadIndexText(p: ProjectRef, guard: FileGuard): Result<string | undefined> {
  const file = loadIndex(p, guard, parseIndexText);
  return file.ok ? ok(file.value?.text) : file;
}

function notesCommand(root: string, entry: string | undefined): string | undefined {
  const command = resolveInstallCommand(root, { entry });
  return command.ok ? `To search notes, run: ${command.value} notes` : undefined;
}

/** Load the start text. Check only the metadata of the old ledger. */
export function loadSessionContext(p: ProjectRef, guard: FileGuard, entry: string | undefined): Result<string | undefined> {
  const loaded = loadIndexText(p, guard);
  if (!loaded.ok) return loaded;
  const ledger = legacyLedgerExists(p.root);
  if (loaded.value === undefined && !ledger) return loaded;
  return ok(renderLoadedContext(loaded.value, ledger ? notesCommand(p.root, entry) : undefined));
}

/** Only a writer may replace a missing index or a valid index of the earlier format. */
export function needsIndexRefresh(p: ProjectRef, guard: FileGuard): boolean {
  const file = loadIndexFile(p, guard);
  return file.ok && file.value?.v !== INDEX_VERSION;
}
