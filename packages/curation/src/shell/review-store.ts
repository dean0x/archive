import { ok } from '@internal/contract';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { MAX_ACTIVE } from '../core/rules.js';
import { parseItemId } from '../core/schema.js';
import type { ItemId } from '../core/schema.js';
import { withTx } from './db.js';
import type { Store, StoreDeadline, WriteTx } from './db.js';
import { damaged } from './rows.js';
import { deleteAttempt, guardedWrite } from './store.js';
import type { BudgetPatch, GuardedWriteOptions } from './store.js';

export const REVIEW_PART_CURSOR = 'review-part';
const QUEUED = 1;
const IN_PART = 2;

export const reviewAttemptKey = (part: number): string => `review-${part}`;

export function queuedReviewIds(store: Store, deadline: StoreDeadline, part: number): ShellResult<readonly ItemId[]> {
  return withTx(store, { mode: 'read', deadline }, tx => {
    const rows = tx.all(`SELECT id FROM items WHERE review_member = ? AND state = 'active' AND pinned = 0
      ORDER BY id LIMIT ?`, part === 0 ? QUEUED : IN_PART, MAX_ACTIVE + 1);
    if (rows.length > MAX_ACTIVE) return curationErr('CURATION_LIMIT');
    const ids: ItemId[] = [];
    for (const { id } of rows) {
      const parsed = parseItemId(id);
      if (!parsed.ok) return damaged();
      ids.push(parsed.value);
    }
    return ok(ids);
  });
}

function setPart(tx: WriteTx, part: number): void {
  tx.run('INSERT OR REPLACE INTO cursors (name, position) VALUES (?, ?)', REVIEW_PART_CURSOR, part);
}

/** Freeze the round members and the next part before any model call. */
export function reserveReviewPart(
  store: Store, options: GuardedWriteOptions, start: boolean, ids: ReadonlySet<string>,
): ShellResult<number> {
  if (ids.size === 0 || ids.size > MAX_ACTIVE) return curationErr('CURATION_SCHEMA');
  return guardedWrite(store, options, (tx, identity) => {
    if (start) {
      tx.run('UPDATE items SET review_member = ? WHERE state = ? AND pinned = 0', QUEUED, 'active');
    }
    for (const id of ids) {
      const updated = tx.run('UPDATE items SET review_member = ? WHERE id = ? AND review_member = ?', IN_PART, id, QUEUED);
      if (updated.changes !== 1) return damaged();
    }
    const part = identity.revision + 1;
    if (!Number.isSafeInteger(part) || part <= 0) return damaged();
    setPart(tx, part);
    return ok(part);
  });
}

/** Drop the sent members. Members that did not fit go back in the round. */
export function finishReviewPart(
  tx: WriteTx, part: number, ids: ReadonlySet<string>, nowMs: number,
): ShellResult<BudgetPatch> {
  if (part > 0) {
    const cleared = deleteAttempt(tx, 'review', reviewAttemptKey(part));
    if (!cleared.ok) return cleared;
  }
  for (const id of ids) tx.run('UPDATE items SET review_member = 0 WHERE id = ? AND review_member = ?', id, IN_PART);
  tx.run('UPDATE items SET review_member = ? WHERE review_member = ?', QUEUED, IN_PART);
  if (tx.get('SELECT 1 AS queued FROM items WHERE review_member = ? LIMIT 1', QUEUED) !== undefined) {
    setPart(tx, 0);
    return ok({});
  }
  tx.run('DELETE FROM cursors WHERE name = ?', REVIEW_PART_CURSOR);
  return ok({ lastReviewMs: nowMs, reviewDue: false, reviewNew: 0 });
}
