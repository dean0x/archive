import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

// A preload for a child that runs the capture worker (`node --import worker-meter.ts <bin> capture-worker`). At exit it
// writes the peak resident set size and the hold time of each exclusive lock transaction to the file that
// `WORKER_METER_FILE` names. The worker code is not changed: the meter wraps the shared SQLite prototype.
const file = process.env['WORKER_METER_FILE'];
if (file === undefined) throw new Error('WORKER_METER_FILE is not set');

export interface WorkerMeter {
  /** The peak resident set size of the whole process, in kilobytes. */
  readonly maxRssKb: number;
  /** One entry per lock hold, in milliseconds, from the start of the transaction to the end of its rollback. */
  readonly holdsMs: readonly number[];
}

const begun = new WeakMap<object, number>();
const holdsMs: number[] = [];
const exec = DatabaseSync.prototype.exec;

DatabaseSync.prototype.exec = function meteredExec(this: DatabaseSync, sql: string): void {
  exec.call(this, sql);
  if (sql === 'BEGIN EXCLUSIVE') {
    begun.set(this, performance.now());
  } else if (sql === 'ROLLBACK') {
    const start = begun.get(this);
    if (start !== undefined) holdsMs.push(performance.now() - start);
    begun.delete(this);
  }
};

process.on('exit', () => {
  const meter: WorkerMeter = { maxRssKb: process.resourceUsage().maxRSS, holdsMs };
  writeFileSync(file, JSON.stringify(meter));
});
