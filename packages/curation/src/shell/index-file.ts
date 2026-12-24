import { ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import type { ShellResult } from '../core/errors.js';
import { INDEX_FILE, encodeIndexFile } from '../core/hook-files.js';
import { renderContext } from '../core/render.js';
import { parseItemFields } from '../core/schema.js';
import { containsSecret } from '../core/text.js';
import { withTx } from './db.js';
import type { ReadTx, Store, StoreDeadline } from './db.js';
import { removeGuarded, writeGuarded } from './guarded-file.js';
import type { FileDeps, FileGuard } from './guarded-file.js';
import type { ArchivePort } from './ports.js';
import { removeMarker, writeMarker } from './spawn-hint.js';
import { hasPendingPurge, readActiveItems, readIdentity } from './store.js';
import type { StoreIdentity } from './store.js';

// The writer of `.archive/curation/index.json` (amendment R-3). The loader on the hook path reads only this file and
// opens no store. This module reads the store, so it is never on the hook path.

export interface IndexFileDeps extends FileDeps {
  readonly archive: Pick<ArchivePort, 'guardPath' | 'scanSecrets'>;
  /** A managed worker checks its current grant before it changes a file. */
  readonly canWrite?: () => boolean;
}

/** What the refresh did to the index file. */
export type IndexOutcome = 'written' | 'removed' | 'skipped';

/**
 * Remove the index file before an operation reports success: a forget `prepare`, `uninstall` and a purge. An absent
 * file is ok. A file that cannot be removed, such as a link or a file of another owner, is an error, and the
 * caller must fail.
 */
export function removeIndexFile(p: ProjectRef, guard: FileGuard): ShellResult<void> {
  const removed = removeGuarded(p, INDEX_FILE, guard);
  return removed.ok ? ok(undefined) : removed;
}

function removeIndex(p: ProjectRef, deps: IndexFileDeps): ShellResult<IndexOutcome> {
  const removed = removeIndexFile(p, deps.archive);
  return removed.ok ? ok('removed') : removed;
}

function renderIndex(tx: ReadTx, p: ProjectRef, identity: StoreIdentity, deps: IndexFileDeps): ShellResult<IndexOutcome> {
  const items = readActiveItems(tx);
  if (!items.ok) return items;
  const checked = items.value.flatMap(item => {
    const { type, title, line, body, why } = item;
    const fields = parseItemFields({ type, title, line, body, why });
    return !fields.ok || containsSecret(deps.archive.scanSecrets, `${title}\n${body}\n${why}`)
      ? [] : [{ ...item, ...fields.value }];
  });
  const rendered = renderContext(checked, deps.archive.scanSecrets);
  if (rendered.text === null) return deps.canWrite?.() === false ? ok('skipped') : removeIndex(p, deps);
  const byId = new Map(checked.map(item => [item.id, item]));
  const details = rendered.shown.flatMap(id => byId.get(id) ?? []);
  const bytes = encodeIndexFile({
    project: identity.project, generation: identity.generation, revision: identity.revision, text: rendered.text, items: details,
  });
  if (!bytes.ok) return bytes;
  if (deps.canWrite?.() === false) return ok('skipped');
  const put = writeGuarded(p, INDEX_FILE, bytes.value, deps);
  return put.ok ? ok('written') : put;
}

/**
 * Bring the files of the hook path in line with the store: the index file and the forget marker. The whole step runs
 * in one deferred read transaction, and the file is written before that transaction ends. A commit that would change
 * the store waits for this read, so a stale index can never replace a newer one, and a forget that commits later
 * removes the file that this call wrote.
 *
 * - A disabled identity, a pending forget or an index with nothing to show leave no index file.
 * - Otherwise the file holds the framed index of the active items, rendered with the same checks as the write path,
 *   with the project, the generation and the revision of the store.
 * - A pending forget leaves the marker, and no pending forget removes it.
 *
 * A failed refresh removes the old file if the writer still has consent.
 */
export function refreshIndexFile(store: Store, deps: IndexFileDeps, deadline: StoreDeadline): ShellResult<IndexOutcome> {
  const p = store.project;
  const refreshed = withTx(store, { mode: 'read', deadline }, (tx): ShellResult<IndexOutcome> => {
    const identity = readIdentity(tx, store);
    if (!identity.ok) return identity;
    const pending = hasPendingPurge(tx);
    if (deps.canWrite?.() === false) return ok('skipped');
    // The marker only shortens the window of a hook, so a failed marker never blocks the index.
    if (pending) writeMarker(p, deps);
    else removeMarker(p, deps.archive);
    return !identity.value.enabled || pending ? removeIndex(p, deps) : renderIndex(tx, p, identity.value, deps);
  });
  if (!refreshed.ok && deps.canWrite?.() !== false) removeIndexFile(p, deps.archive);
  return refreshed;
}
