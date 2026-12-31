import { utimesSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

// Usage: foreign-writer.ts <database> <hold|crash|crash-journal|churn>. Another program that writes a database of
// invented rows in a table `item(id, gen, body)`. `hold` adds a row and stays open until its input ends. `crash` adds a
// row and kills itself. `crash-journal` kills itself inside a large write. `churn` changes each row again and again
// until its input ends, then prints the number of its writes.

/** The text of a row, so that a reader can see a row that is partly old and partly new. Its length changes with `gen`. */
export const itemBody = (id: number, gen: number): string => `${id}:${gen};`.repeat(20 + (gen % 7) * 10);

/** Give a closed database an old time, so that a read does not take it for one that was written just now. */
export const settle = (path: string): void => utimesSync(path, new Date(), new Date('2020-01-01T00:00:00Z'));

/** The most writes of one `churn`. */
const MAX_WRITES = 100_000;

function add(db: DatabaseSync, id: number): void {
  db.prepare('INSERT INTO item (id, gen, body) VALUES (?, 0, ?)').run(id, itemBody(id, 0));
}

function die(): void {
  process.kill(process.pid, 'SIGKILL');
}

async function churn(db: DatabaseSync, ended: () => boolean): Promise<void> {
  const rows = Number(db.prepare('SELECT count(*) AS n FROM item').get()?.n);
  const update = db.prepare('UPDATE item SET gen = ?, body = ? WHERE id = ?');
  let writes = 0;
  while (!ended() && writes < MAX_WRITES) {
    writes += 1;
    db.exec('BEGIN IMMEDIATE');
    for (let id = 1; id <= rows; id += 1) update.run(writes, itemBody(id, writes), id);
    db.exec('COMMIT');
    // An empty log now and then, so that the reader also meets this state.
    if (writes % 50 === 0) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    // A rest now and then, so that a database with no log gets old enough for a read before the next write.
    await sleep(writes % 10 === 0 ? 60 : 2);
  }
  process.stdout.write(`writes ${writes}\n`);
}

async function write(path: string, step: string): Promise<void> {
  let ended = false;
  process.stdin.on('end', () => { ended = true; });
  process.stdin.resume();
  const db = new DatabaseSync(path);
  if (step === 'crash-journal') {
    db.exec('PRAGMA cache_size = 1; BEGIN');
    for (let id = 100; id < 400; id += 1) add(db, id);
    die();
    return;
  }
  if (step === 'churn') {
    process.stdout.write('ready\n');
    await churn(db, () => ended);
  } else {
    db.exec('PRAGMA wal_autocheckpoint = 0');
    add(db, 100);
    if (step === 'crash') die();
    process.stdout.write('ready\n');
    if (!ended) await new Promise(resolve => process.stdin.once('end', resolve));
  }
  db.close();
}

if (process.argv[1] === import.meta.filename) {
  const [, , path, step] = process.argv;
  if (path === undefined || step === undefined) process.exit(2);
  await write(path, step);
}
