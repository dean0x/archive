import { DatabaseSync } from 'node:sqlite';
import { vi } from 'vitest';

/** One watched statement and the busy timeout (milliseconds) that its connection held at that moment. */
export type BusyCall = readonly [sql: string, timeout: unknown];

// The statements at which a connection takes a lock or ends a transaction, and the first statement after the open.
const WATCHED: ReadonlySet<string> = new Set([
  'PRAGMA trusted_schema = OFF', 'BEGIN EXCLUSIVE', 'BEGIN IMMEDIATE', 'BEGIN', 'COMMIT', 'ROLLBACK',
]);

/**
 * Record the busy timeout at each watched statement, in call order. The spy sits on the shared
 * `DatabaseSync.prototype.exec`, because a spy on the constructor never fires for `node:sqlite`.
 * `PRAGMA trusted_schema = OFF` runs at once after the constructor, so it shows the timeout of the open phase.
 * The caller restores the spy with `vi.restoreAllMocks()`.
 */
export function recordBusyTimeouts(): BusyCall[] {
  const calls: BusyCall[] = [];
  const exec = DatabaseSync.prototype.exec;
  vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
    if (WATCHED.has(sql)) calls.push([sql, this.prepare('PRAGMA busy_timeout').get()?.timeout]);
    return exec.call(this, sql);
  });
  return calls;
}

/**
 * A clock that never moves. A call budget on this clock never runs out because a runner is slow, so only a
 * real lock wait makes the call busy. Tests of the budget itself pass their own deadline instead.
 */
export const stoppedClock = (): number => 0;
