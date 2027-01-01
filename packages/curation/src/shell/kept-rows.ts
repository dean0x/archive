import { createHash } from 'node:crypto';
import type { WriteTx } from './db.js';

/** Operation rows keep a stable reference instead of the words in a note ID. */
export function purgedReference(itemId: string): string {
  return `purged-${createHash('sha256').update(itemId).digest('hex').slice(0, 16)}`;
}

/** Clear work keys for this note or session. Keep the back-off time and count. */
export function clearWorkKeys(tx: WriteTx, id: string): void {
  const prefix = `${id}#`;
  tx.run('DELETE FROM attempts WHERE key = ? OR instr(key, ?) = 1', id, prefix);
  tx.run('UPDATE budgets SET failure_key = NULL WHERE id = 1 AND (failure_key = ? OR instr(failure_key, ?) = 1)', id, prefix);
}

/** Clear the kept rows of a note when the store has no copy of it. */
export function clearKeptRows(tx: WriteTx, itemId: string, nowMs: number): void {
  if (tx.get(`SELECT 1 AS held WHERE EXISTS (SELECT 1 FROM items WHERE id = ?)
    OR EXISTS (SELECT 1 FROM history WHERE item_id = ?) OR EXISTS (SELECT 1 FROM graveyard WHERE item_id = ?)`,
  itemId, itemId, itemId) !== undefined) return;
  clearWorkKeys(tx, itemId);
  tx.run(`UPDATE items SET replaces = NULL, look = CASE WHEN state = 'candidate' THEN 'wait' ELSE look END,
    revision = revision + 1, updated_ms = ? WHERE replaces = ?`, nowMs, itemId);
  tx.run('UPDATE graveyard SET replaces = NULL WHERE replaces = ?', itemId);
  tx.run('UPDATE ops SET item_id = ? WHERE item_id = ?', purgedReference(itemId), itemId);
  for (const table of ['outbox', 'signal_keys', 'promotion_intents']) {
    tx.run(`DELETE FROM ${table} WHERE item_id = ?`, itemId);
  }
}
